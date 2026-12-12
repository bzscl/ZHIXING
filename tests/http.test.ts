import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readChatStream } from "../public/chat-stream.js";
import test from "node:test";
import type { AddressInfo } from "node:net";
import type { RunModel } from "../src/model/model-output.ts";

// Each test file runs in its own process. Import the stores after choosing the databases.
process.env.OBSERVE_DB_PATH = ":memory:";
process.env.EVOLUTION_DB_PATH = ":memory:";
process.env.PI_SKILL_VERSION = "v2";
process.env.PI_SESSION_DIR = mkdtempSync(join(tmpdir(), "pi-http-sessions-"));
const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { createChatService } = await import("../src/chat/chat-service.ts");
const { createRequestHandler } = await import("../src/http/request-handler.ts");

test("web chat persists the reply, trace, feedback and follow-up", async t => {
  const seen: unknown[] = [];
  const continueVerify = Promise.withResolvers<void>();
  const reply: RunModel = async (instructions, input) => {
    if (instructions.startsWith("识别用户意图")) {
      seen.push(input);
      return JSON.stringify({ kind: "chat", department: "all", reason: "问候" });
    }
    if (instructions.startsWith("结合上下文")) return JSON.stringify({ query: "你好" });
    if (instructions.startsWith("回答用户原问题")) return JSON.stringify({ text: "你好！", citationIds: [] });
    if (instructions.startsWith("复核候选答案")) {
      if ((input as { question: string }).question === "再问一句") await continueVerify.promise;
      return JSON.stringify({ passed: true, reason: "相关" });
    }
    throw new Error("Unexpected node");
  };
  const status = { mode: "live", model: "test-model", reason: null };
  const server = createServer(createRequestHandler(status, createChatService(status.model, reply)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const post = (path: string, data: unknown, stream = false) => fetch(origin + path, {
    method: "POST", headers: { "Content-Type": "application/json", ...(stream && { Accept: "text/event-stream" }) },
    body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
  });

  for (const path of ["/", "/style.css", "/workbench.js", "/chat.js", "/chat-stream.js", "/feedback.js", "/trace-view.js"]) {
    const asset = await fetch(origin + path);
    assert.equal(asset.status, 200, path);
    assert.ok((await asset.text()).length > 0);
  }
  assert.deepEqual(await (await fetch(origin + "/api/status")).json(), { ...status, actor: { project: "local", subject: "local", role: "member" } });
  assert.equal((await post("/api/chat", { message: "  " })).status, 400);
  const first = await post("/api/chat", { message: "你好" });
  assert.equal(first.status, 200);
  const answer = await first.json();
  assert.equal(answer.reply, "你好！");
  assert.deepEqual(answer.trace.map((step: { name: string }) => step.name), ["Intent", "Rewrite", "Retrieval", "Answer", "Verify"]);
  assert.equal(answer.trace[2].output.skipped, true);
  const rating = await post("/api/feedback", { runId: answer.runId, type: "like" });
  assert.deepEqual(await rating.json(), { rating: "like" });
  const second = await post("/api/chat", { message: "再问一句", conversationId: answer.conversationId }, true);
  assert.equal(second.status, 200);
  assert.match(second.headers.get("content-type") ?? "", /^text\/event-stream/);
  const progress: unknown[] = [];
  const streamed = await readChatStream(second, (event: { type: string; name?: string }) => {
    progress.push(event);
    if (event.type === "node" && event.name === "Verify") continueVerify.resolve();
  }).finally(() => continueVerify.resolve());
  assert.equal(streamed.reply, "你好！");
  assert.deepEqual(progress.shift(), { type: "task", runId: streamed.runId, conversationId: answer.conversationId });
  assert.deepEqual(progress, ["Intent", "Rewrite", "Retrieval", "Answer", "Verify"]
    .map(name => ({ type: "node", name, attempt: 1 })));
  assert.deepEqual(seen[1], { question: "再问一句", history: [
    { role: "user", text: "你好" }, { role: "assistant", text: "你好！" },
  ], correction: undefined });
  const [file] = readdirSync(process.env.PI_SESSION_DIR!);
  const saved = SessionManager.open(join(process.env.PI_SESSION_DIR!, file)).buildSessionContext().messages;
  assert.deepEqual(saved.map(message => message.role), ["user", "assistant", "user", "assistant"]);
  const history = await (await fetch(origin + "/api/conversation?id=" + answer.conversationId)).json();
  assert.equal(history.messages.length, 4);
  assert.equal(history.messages[1].rating, "like");
  const run = await (await fetch(origin + "/api/runs/" + answer.runId)).json();
  assert.deepEqual(run.events.map((event: { type: string }) => event.type), ["verifier", "like", "followup"]);
});
