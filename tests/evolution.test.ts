import assert from "node:assert/strict";
import { runHarness } from "../src/workflow/run-harness.ts";
import type { RunModel } from "../src/model/model-output.ts";
import { hash } from "../src/evolution/content-hash.ts";
import { loadSkillWorkflow } from "../src/skills/skill-loader.ts";

process.env.OBSERVE_DB_PATH = ":memory:";
process.env.EVOLUTION_DB_PATH = ":memory:";
process.env.PI_SKILL_VERSION = "v2";

const { finishRun, recordFeedback, inspectRun, recordStep, startRun } = await import("../src/feedback/observation-store.ts");
const { activeSkill, deploy, listCandidates, saveGate } = await import("../src/evolution/release-store.ts");
const { reflectFeedback } = await import("../src/evolution/reflect.ts");
const { checkHistory } = await import("../src/evolution/adapt.ts");
const { monitor } = await import("../src/evolution/monitor.ts");
const { baselineDirectory, benchmarkReasons, compareEvaluation, readEvaluation } = await import("../src/evolution/quality-gate.ts");

const model = "deepseek-flash";
const original = loadSkillWorkflow("v2");
const target = "辅修学费如何缴纳？";
const queryTarget = "借书逾期怎么办？";
const answerTarget = "延期申请有哪些条件？";
const gapTarget = "虚拟馆收费标准";
const retrieve = async (query: string, department: string) => ({
  indexed: true, indexRevision: "fixture-index", catalog: [],
  evidence: [{ id: "doc-1", title: "fixture", department: "academic" as const, source: "fixture.md",
    text: "测试资料", score: 1, pageStart: null, pageEnd: null, headings: [] }],
});
const runner: RunModel = async (prompt, raw, options) => {
  await options?.search?.();
  const input = raw as { question: string; intent?: { department: string }; answer?: { text: string } };
  if (prompt.startsWith("识别用户意图")) return JSON.stringify({ kind: "policy", department: "academic", reason: "fixture" });
  if (prompt.startsWith("结合上下文")) return JSON.stringify({ query: input.question });
  if (prompt.startsWith("回答用户原问题")) return JSON.stringify({ text: input.question === answerTarget && prompt.includes("保留适用人群") ? "保留条件" : "测试答案", citationIds: ["doc-1"] });
  if (prompt.startsWith("复核候选答案")) {
    const passed = input.question !== target || input.intent?.department === "finance";
    return JSON.stringify({ passed, reason: passed ? "测试通过" : "部门错误" });
  }
  if (prompt.startsWith("判断本次问答")) return JSON.stringify({ category: "knowledge_gap", reason: "fixture" });
  throw new Error("Unknown model instruction");
};

const source: RunModel = async (_prompt, raw) => {
  const { question } = raw as { question: string };
  const proposal = {
    [target]: { category: "intent", proposal: { kind: "hook", from: "academic", department: "finance", matchAll: ["辅修", "学费"] } },
    [queryTarget]: { category: "retrieval", proposal: { kind: "skill", department: "academic", matchAny: ["借书逾期"], addTerms: ["图书借阅管理"] } },
    [answerTarget]: { category: "generation", proposal: { kind: "rule", department: "academic", matchAll: ["延期申请"], mode: "preserve_conditions" } },
    [gapTarget]: { category: "knowledge-gap", proposal: null },
  }[question] ?? { category: null, proposal: null };
  return JSON.stringify({ ...proposal, reason: "依据 fixture 的反馈", evidence: "fixture Trace" });
};

async function record(question: string, settings: { conversationId?: string; parentRunId?: string; status?: "error" } = {}) {
  const { skill } = activeSkill();
  const id = startRun({ question, history: [], model, skill, workflowVersion: "fixture-workflow",
    conversationId: settings.conversationId || "fixture", parentRunId: settings.parentRunId });
  const result = await runHarness(question, [], runner, { skill, retrieve, onStep: step => recordStep(id, step) });
  finishRun(id, settings.status === "error" ? { error: "fixture downstream error" } : result);
  return id;
}

const ids = await Promise.all([target, queryTarget, answerTarget, gapTarget].map(question => record(question)));
recordFeedback(ids[0], { type: "dislike" });
for (let i = 1; i < ids.length; i++) recordFeedback(ids[i], { type: "correction", text: "fixture correction" });
const control1 = await record("正常对照 1");
const control2 = await record("正常对照 2");
recordFeedback(control1, { type: "like" });
recordFeedback(control1, { type: "copy", source: "button" });
await record("正常追问", { parentRunId: control1 });

const reflected = await reflectFeedback(source, 10);
assert.equal(reflected.inspected, 5);
assert.equal((await reflectFeedback(source, 10)).inspected, 0);
assert.deepEqual(new Set(inspectRun(control1)!.events.map(e => e.type)), new Set(["verifier", "like", "copy", "followup"]));
const candidates = listCandidates();
assert.deepEqual(new Set(candidates.map(c => c.proposal.kind)), new Set(["skill", "hook", "rule"]));
const hook = candidates.find(c => c.proposal.kind === "hook")!;
const skill = candidates.find(c => c.proposal.kind === "skill")!;
const rule = candidates.find(c => c.proposal.kind === "rule")!;
assert.throws(() => deploy(hook.id), /回放与评测门槛/);
const history = await checkHistory(hook, runner, model, retrieve);
assert.deepEqual(history.reasons, []);
assert.equal(history.records.length, 3);
assert.equal(history.records[0].parent.passed, false);
assert.equal(history.records[0].first.passed, true);
assert.equal(history.records[0].second.passed, true);

const expanded = await runHarness(queryTarget, [], runner, { skill: skill.skill, retrieve });
assert.match(JSON.stringify(expanded.trace.find(step => step.name === "Rewrite")?.output), /图书借阅管理/);
const constrained = await runHarness(answerTarget, [], runner, { skill: rule.skill, retrieve });
assert.equal(constrained.reply, "保留条件");

const frozen = readEvaluation(baselineDirectory);
const comparison = compareEvaluation(frozen, frozen);
assert.equal(comparison.comparable, true);
assert.equal(comparison.metrics.context_recall.pairedDelta, 0);
assert.match(benchmarkReasons(frozen, frozen, frozen).join(), /没有配对指标提升/);
const improved = structuredClone(frozen);
for (const row of improved.scores.values()) row.scores.context_precision = 1;
improved.summary.metrics.context_precision.mean = 1;
assert.deepEqual(benchmarkReasons(frozen, improved, frozen), []);

for (let i = 0; i < 21; i++) await record("发布前对照 " + i);
await new Promise(resolve => setTimeout(resolve, 15));
saveGate(hook, { passed: true, parentHash: hash(hook.parent), candidateHash: hash(hook.skill), reasons: [] });
deploy(hook.id);
assert.equal(activeSkill().skill.version, hook.id);
assert.equal(monitor(model, true).state, "collecting");
for (let i = 0; i < 20; i++) await record("发布后对照 " + i, { status: "error" });
const monitored = monitor(model, true);
assert.equal(monitored.state, "regression");
assert.ok("rolledBack" in monitored);
assert.equal(activeSkill().skill.version, original.version);
assert.throws(() => deploy(hook.id), /已发布/);
console.log("Offline workflow verified: six event types, proposal dispatch, history replay, gate, deployment and monitored rollback.");
