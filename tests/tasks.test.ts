import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAccess } from "../src/identity/access.ts";
import type { RunModel } from "../src/model/model-output.ts";

process.env.OBSERVE_DB_PATH = ":memory:";
process.env.EVOLUTION_DB_PATH = ":memory:";
process.env.PI_SESSION_DIR = mkdtempSync(join(tmpdir(), "pi-tasks-"));
// Recreate a pre-task database in memory before the application migrations run.
const { observations } = await import("../src/storage/observations.ts");
observations.db.exec(`
  CREATE TABLE runs (
    run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, parent_run_id TEXT, question TEXT NOT NULL,
    history_json TEXT NOT NULL, model TEXT NOT NULL, workflow_version TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running', started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    finished_at TEXT, result_json TEXT
  );
  INSERT INTO runs (run_id, conversation_id, question, history_json, model, workflow_version, status, result_json)
    VALUES ('legacy', 'prior', '历史问题', '[]', 'test', 'old', 'verified', '{"reply":"历史答案","citations":[]}');
`);
const { createApplication } = await import("../src/application.ts");
const { inspectRun, loadConversation } = await import("../src/feedback/observation-store.ts");
const token = (name: string) => name.padEnd(40, "-");
const grants = ["alice", "bob", "review", "external"].map(subject => ({
  subject, project: subject === "external" ? "two" : "one",
  role: ["review", "external"].includes(subject) ? "reviewer" : "member",
  sha256: createHash("sha256").update(token(subject)).digest("hex"),
}));

const search = async () => ({
  indexed: true, catalog: [], evidence: [{ id: "a", title: "指南", text: "材料", source: "指南.md",
    score: 1, headings: [], department: "academic" as const, pageStart: null, pageEnd: null }],
});

async function fixture(t: TestContext, model: RunModel, config = {}) {
  const app = await createApplication({ model, search, status: { mode: "live", model: "test", reason: null } },
    { NODE_ENV: "production", PI_ACCESS_JSON: JSON.stringify(grants), ...config });
  const server = createServer(app.handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await app.close();
  });
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return async (user: string, path: string, data?: unknown) => {
    const response = await fetch(origin + "/api/" + path, {
      method: data === undefined ? "GET" : "POST", body: JSON.stringify(data),
      headers: { Authorization: "Bearer " + token(user), "Content-Type": "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, body: await response.json() };
  };
}

test("legacy SQLite records remain local and keep their original answer", () => {
  assert.equal(loadConversation("prior")[1].text, "历史答案");
  assert.equal(inspectRun("legacy")?.project_id, "local");
  assert.deepEqual(loadConversation("prior", true, { project: "one", subject: "alice", role: "member" }), []);
});

test("production denies missing authorization and incomplete grants", () => {
  assert.throws(() => createAccess({ NODE_ENV: "production" }));
  assert.throws(() => createAccess({ PI_ACCESS_JSON: JSON.stringify(grants.slice(0, 1)) }));
  assert.throws(() => createAccess({ PI_ACCESS_JSON: "[]" }));
});

test("policy delivery requires a separate same-project review, with isolated history and memory", async t => {
  const hints: unknown[] = [];
  const call = await fixture(t, async (prompt, input, options) => {
    options?.control?.beforeModel();
    if (prompt.startsWith("识别")) return JSON.stringify({ kind: "policy", department: "academic", reason: "测试" });
    if (prompt.startsWith("结合")) {
      hints.push((input as { reviewedQuery?: string }).reviewedQuery);
      return JSON.stringify({ query: "审核过的查询" });
    }
    if (prompt.startsWith("回答")) {
      await options?.search?.();
      return JSON.stringify({ text: "待审内容", citationIds: ["a"] });
    }
    return JSON.stringify({ passed: true, reason: "依据充分" });
  });
  const message = { message: "如何办理", conversationId: "same" };
  assert.equal((await call("unknown", "chat", message)).status, 401);
  assert.equal((await call("review", "chat", message)).status, 403);
  assert.equal((await call("alice", "chat", { message: "x".repeat(33000) })).status, 413);
  const first = await call("alice", "chat", message);
  assert.equal(first.status, 202);
  assert.equal(first.body.reply, undefined);
  const path = "runs/" + first.body.runId;
  const approve = { decision: "approve", note: "与原文一致" };
  assert.equal((await call("alice", "chat", message)).status, 409);
  assert.equal((await call("alice", path)).body.trace, undefined);
  assert.equal((await call("alice", path)).body.result, undefined);
  assert.equal((await call("alice", "conversation?id=same")).status, 404);
  assert.equal((await call("alice", path + "/review", approve)).status, 403);
  assert.equal((await call("bob", path)).status, 404);
  assert.equal((await call("bob", "feedback", { runId: first.body.runId, type: "like" })).status, 404);
  assert.equal((await call("external", path)).status, 404);
  assert.equal((await call("external", path + "/review", approve)).status, 404);
  assert.equal((await call("review", "tasks")).body.tasks.length, 1);
  assert.equal((await call("review", path)).body.result.reply, "待审内容");
  assert.equal((await call("review", path + "/review", approve)).status, 200);
  assert.equal((await call("review", path + "/review", approve)).status, 404);
  assert.equal((await call("alice", "conversation?id=same")).body.messages[1].text, "待审内容");
  assert.equal((await call("bob", "conversation?id=same")).status, 404);
  const second = await call("bob", "chat", message);
  const other = "runs/" + second.body.runId;
  assert.equal((await call("review", other + "/review", { decision: "reject", note: "证据不足" })).status, 200);
  assert.equal((await call("bob", other)).body.status, "rejected");
  assert.equal((await call("bob", other)).body.result, undefined);
  assert.equal((await call("bob", "conversation?id=same")).status, 404);
  await call("alice", "chat", { ...message, conversationId: "again" });
  assert.deepEqual(hints, [undefined, undefined, "审核过的查询"]);
});

test("cancel is owner-only and releases capacity, timeout and budget are terminal", async t => {
  const started = Promise.withResolvers<void>();
  const block: RunModel = async (_prompt, _input, options) => {
    const control = options!.control!;
    control.beforeModel();
    started.resolve();
    return new Promise((_resolve, reject) => control.signal.addEventListener("abort", () => reject(control.signal.reason)));
  };
  const call = await fixture(t, block, { PI_MAX_CONCURRENT: "1" });
  const data = { conversationId: "blocking", message: "取消测试" };
  const pending = call("alice", "chat", data);
  await started.promise;
  const tasks = (await call("alice", "tasks")).body.tasks;
  const id = tasks.find((task: { status: string }) => task.status === "running").run_id;
  assert.equal((await call("bob", "chat", data)).status, 429);
  assert.equal((await call("bob", "runs/" + id + "/cancel", {})).status, 404);
  assert.equal((await call("alice", "runs/" + id + "/cancel", {})).status, 202);
  assert.equal((await pending).status, 409);
  assert.equal(inspectRun(id)?.status, "cancelled");
  const timed = await fixture(t, block, { PI_TIMEOUT_MS: "40" });
  const timeout = await timed("alice", "chat", data);
  assert.equal(timeout.status, 504);
  assert.equal(inspectRun(timeout.body.runId)?.status, "timed_out");
  const limited = await fixture(t, async (_, __, options) => {
    options!.control!.beforeModel();
    options!.control!.beforeModel();
    return "";
  }, { PI_MAX_MODEL_CALLS: "1" });
  const stopped = await limited("alice", "chat", data);
  assert.equal(inspectRun(stopped.body.runId)?.status, "budget_exceeded");
  assert.equal(inspectRun(stopped.body.runId)?.model_calls, 1);
});

test("unknown citation IDs override a positive model verdict and cannot enter the review queue", async t => {
  const call = await fixture(t, async (prompt, _input, options) => {
    if (prompt.startsWith("识别")) return JSON.stringify({ kind: "policy", department: "academic", reason: "测试" });
    if (prompt.startsWith("结合")) return JSON.stringify({ query: "新问题" });
    if (prompt.startsWith("回答")) {
      await options?.search?.();
      return JSON.stringify({ text: "不可交付的草稿", citationIds: ["unknown"] });
    }
    if (prompt.startsWith("复核")) return JSON.stringify({ passed: true, reason: "模型误判" });
    return JSON.stringify({ category: "knowledge_gap", reason: "不可交付的草稿" });
  });
  const data = await call("alice", "chat", { conversationId: "invalid", message: "新问题" });
  const id = data.body.runId;
  assert.equal(inspectRun(id)?.status, "unverified");
  assert.equal((await call("review", "runs/" + id)).status, 404);
  const records = [data.body, (await call("alice", "runs/" + id)).body, (await call("alice", "conversation?id=invalid")).body];
  assert.doesNotMatch(JSON.stringify(records), /不可交付的草稿/);
});
