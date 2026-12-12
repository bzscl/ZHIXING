import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Pi applies each node's prompt hook and returns its subscribed assistant message", async t => {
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
  const { createPiRetriever } = await import("../src/retrieval/pi-retrieval.ts");
  const { KnowledgeError } = await import("../src/retrieval/rag-client.ts");

  const name = "search_campus_policy";
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const payload = JSON.parse(String(options?.body));
    const chunk = (delta: object, finishReason: string | null = null) => "data: " + JSON.stringify({
      id: "test-tool", object: "chat.completion.chunk", created: 1, model: payload.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }) + "\n\n";
    const toolCall = (index: number) => ({
      index, id: "policy-" + index, type: "function",
      function: { name, arguments: "{}" },
    });
    return new Response(
      chunk({ role: "assistant", tool_calls: [toolCall(0), toolCall(1)] })
        + chunk({}, "tool_calls") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });

  const evidence = { indexed: true, indexRevision: "test-index", evidence: [], catalog: [] };
  const search = t.mock.fn(async (query: string, _department: string, _topK: number) => {
    if (query === "测试索引不可用") throw new KnowledgeError("测试 RAG 失败");
    return evidence;
  });
  const retrieve = createPiRetriever(search);

  const toolStatus: string[] = [];
  assert.deepEqual(await retrieve("缓考证明", "academic", 4, event => toolStatus.push(event.status)), evidence);
  assert.deepEqual(toolStatus, ["running", "running", "done", "done"]);
  const failedStatus: string[] = [];
  await assert.rejects(retrieve("测试索引不可用", "finance", 2, event => failedStatus.push(event.status)), KnowledgeError);
  assert.ok(failedStatus.includes("failed"));

  // Duplicate tool calls within a turn reuse the same local Python search.
  assert.deepEqual(search.mock.calls.map(call => call.arguments), [
    ["缓考证明", "academic", 4],
    ["测试索引不可用", "finance", 2],
  ]);
  assert.equal(fetchMock.mock.callCount(), 2);
  for (const { arguments: [, options] } of fetchMock.mock.calls) {
    const payload = JSON.parse(String(options?.body));
    assert.deepEqual(payload.tools.map((tool: { function: { name: string } }) => tool.function.name), [name]);
    assert.deepEqual(payload.tool_choice, { type: "function", function: { name } });
    assert.equal(payload.thinking?.type, "disabled");
    assert.match(JSON.stringify(payload.messages), /执行 search_campus_policy/);
    assert.equal(JSON.stringify(payload.messages).includes("缓考证明"), false);
  }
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
