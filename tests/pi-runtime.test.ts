import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Pi applies each node's system prompt and returns its subscribed assistant message", async t => {
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const payload = JSON.parse(String(options?.body));
    const input = JSON.parse(payload.messages[1].content[0].text);
    if (input.node === "Error") {
      return Response.json({ error: { message: "Test provider rejection" } }, { status: 400 });
    }

    const chunk = (delta: object, finishReason: string | null = null) => "data: " + JSON.stringify({
      id: "test-completion", object: "chat.completion.chunk", created: 1, model: payload.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }) + "\n\n";

    return new Response(
      chunk({ role: "assistant", content: '{"node":"' })
        + chunk({ content: input.node + '"}' })
        + chunk({}, "stop")
        + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });

  process.env.DEEPSEEK_API_KEY = "pi-session-test-key";
  process.env.PI_MODEL = "deepseek-flash";
  const { runPi } = await import("../src/model/pi-runtime.ts");

  const results = await Promise.all([
    runPi("判断意图", { node: "Intent", expectedPrompt: "判断意图" }),
    runPi("改写查询", { node: "Rewrite", expectedPrompt: "改写查询" }),
  ]);

  assert.deepEqual(results.map(result => JSON.parse(result)), [
    { node: "Intent" }, { node: "Rewrite" },
  ]);
  await assert.rejects(runPi("检查错误", { node: "Error", expectedPrompt: "检查错误" }), /Pi 节点没有返回有效回复/);

  assert.equal(fetchMock.mock.callCount(), 3);
  for (const { arguments: [url, options] } of fetchMock.mock.calls) {
    assert.equal(String(url), "https://api.deepseek.com/chat/completions");
    assert.equal(new Headers(options?.headers).get("authorization"), "Bearer pi-session-test-key");
    const payload = JSON.parse(String(options?.body));
    const user = payload.messages[1];
    const input = JSON.parse(user.content[0].text);
    assert.equal(payload.model, "deepseek-flash");
    assert.deepEqual(payload.messages, [
      { role: "system", content: input.expectedPrompt },
      { role: "user", content: [{ type: "text", text: JSON.stringify(input) }] },
    ]);
    assert.equal(payload.tools?.length ?? 0, 0);
  }
});


test("campus policy retrieval uses Pi's tool loop and keeps the Harness search inputs", async t => {
  process.env.DEEPSEEK_API_KEY = "pi-session-test-key";
  process.env.PI_MODEL = "deepseek-flash";
  const { runPi } = await import("../src/model/pi-runtime.ts");
  const { KnowledgeError } = await import("../src/retrieval/rag-client.ts");

  const name = "search_campus_policy";
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const payload = JSON.parse(String(options?.body));
    const chunk = (delta: object, finishReason: string | null = null) => "data: " + JSON.stringify({
      id: "test-tool", object: "chat.completion.chunk", created: 1, model: payload.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }) + "\n\n";
    if (payload.messages.some((item: { role: string }) => item.role === "tool")) {
      return new Response(chunk({ role: "assistant", content: "已检索" }) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } });
    }
    const toolCall = (index: number) => ({
      index, id: "policy-" + index, type: "function",
      function: { name, arguments: "{}" },
    });
    return new Response(
      chunk({ role: "assistant", tool_calls: [toolCall(0)] })
        + chunk({}, "tool_calls") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });

  const evidence = { indexed: true, indexRevision: "test-index", evidence: [], catalog: [] };
  const search = t.mock.fn(async (query: string, _department: string, _topK: number) => {
    if (query === "测试索引不可用") throw new KnowledgeError("测试 RAG 失败");
    return evidence;
  });
  const { createControl } = await import("../src/execution/control.ts");
  const control = createControl({ timeoutMs: 5000, maxModelCalls: 2, maxConcurrent: 1 });
  t.after(control.dispose);
  const statuses: string[] = [];
  const result = await runPi("回答", { question: "缓考" }, {
    control, search: () => search("缓考证明", "academic", 4),
    onTool: event => statuses.push(event.status),
  });
  assert.equal(result, "已检索");
  assert.equal(control.modelCalls, 2);
  await assert.rejects(runPi("预算已耗尽", {}, { control }), /已达到模型调用上限/);
  assert.deepEqual(statuses, ["running", "done"]);
  const payloads = fetchMock.mock.calls.map(call => JSON.parse(String(call.arguments[1]?.body)));
  assert.equal(payloads.length, 2);
  const [first, second] = payloads;
  assert.deepEqual(first.tools.map((tool: { function: { name: string } }) => tool.function.name), [name]);
  assert.deepEqual(first.tool_choice, { type: "function", function: { name } });
  assert.equal(second.tool_choice, undefined);
  assert.equal(second.messages.at(-1).role, "tool");
  assert.match(second.messages.at(-1).content, /evidence/);
  await assert.rejects(runPi("回答", {}, {
    search: () => search("测试索引不可用", "finance", 2),
    onTool: event => statuses.push(event.status),
  }), KnowledgeError);
  assert.equal(statuses.at(-1), "failed");
  assert.equal(search.mock.callCount(), 2);
  assert.equal(fetchMock.mock.callCount(), 3);
});

test("Pi imports an existing conversation and persists native compaction", async t => {
  process.env.DEEPSEEK_API_KEY = "pi-session-test-key";
  process.env.PI_MODEL = "deepseek-flash";
  process.env.PI_SESSION_DIR = mkdtempSync(join(tmpdir(), "pi-memory-test-"));
  process.env.PI_HISTORY_COMPACT_TOKENS = "80";
  const summary = "用户正在询问缓考申请，关心所需材料。";
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const payload = JSON.parse(String(options?.body));
    const chunk = "data: " + JSON.stringify({
      id: "compaction-test", object: "chat.completion.chunk", created: 1, model: payload.model,
      choices: [{ index: 0, delta: { role: "assistant", content: summary }, finish_reason: "stop" }],
    });
    return new Response(chunk + "\n\ndata: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });

  const { prepareConversation } = await import("../src/chat/pi-conversation.ts");
  const history = [
    { role: "user", text: "我想了解缓考流程。" + "早先内容。".repeat(80) },
    { role: "assistant", text: "这是一条较早的回答。" + "早先回答。".repeat(80) },
    { role: "user", text: "需要什么材料？" },
    { role: "assistant", text: "请准备诊断证明。" },
  ] as const;
  const first = await prepareConversation("old-sqlite-conversation", [...history], "deepseek-flash");
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.match(first.context[0].text, /Pi 摘要/);
  assert.match(first.context[0].text, /关心所需材料/);
  assert.deepEqual(first.context.slice(-2), history.slice(-2));
  assert.equal(readdirSync(process.env.PI_SESSION_DIR).length, 1);

  first.remember("从哪里提交？", "通过教务系统提交。");
  const second = await prepareConversation("old-sqlite-conversation", [
    ...history, { role: "user", text: "从哪里提交？" }, { role: "assistant", text: "通过教务系统提交。" },
  ], "deepseek-flash");
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(second.context.slice(-2), [
    { role: "user", text: "从哪里提交？" }, { role: "assistant", text: "通过教务系统提交。" },
  ]);

  const different = await prepareConversation("other-conversation", [], "deepseek-flash");
  assert.deepEqual(different.context, []);
});

test("cancelling a task aborts Pi's provider request", { timeout: 10000 }, async t => {
  const { runPi } = await import("../src/model/pi-runtime.ts");
  const { createControl } = await import("../src/execution/control.ts");
  const control = createControl({ timeoutMs: 5000, maxModelCalls: 2, maxConcurrent: 1 });
  t.after(control.dispose);
  let aborted = false;
  t.mock.method(globalThis, "fetch", async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const signal = init!.signal!;
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(signal.reason);
      }, { once: true });
      control.cancel();
    });
  });
  await assert.rejects(runPi("取消", {}, { control }), /任务已取消/);
  assert.equal(aborted, true);
});
