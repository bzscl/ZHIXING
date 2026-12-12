import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectRoot } from "../config/project-paths.ts";
import { runHarness } from "../workflow/run-harness.ts";
import type { TraceStep } from "../workflow/workflow-types.ts";
import type { RunModel } from "../model/model-output.ts";
import type { RetrievePolicies } from "../retrieval/retrieval-types.ts";
import { controlRunIds, inspectRun } from "../feedback/observation-store.ts";
import { modelStatus } from "../model/pi-runtime.ts";
import { type SkillWorkflow } from "../skills/skill-schema.ts";
import { activeSkill, loadCandidate, saveGate, type Candidate, type Gate } from "./release-store.ts";
import { baselineDirectory, benchmarkReasons, compareEvaluation, names, readEvaluation } from "./quality-gate.ts";
import { hash } from "./content-hash.ts";

const outputRoot = process.env.EVOLUTION_OUTPUT_DIR || join(projectRoot, ".local", "evolution");
const python = join(projectRoot, ".venv-eval", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

type Observed = NonNullable<ReturnType<typeof inspectRun>>;
function lastOutput<T>(trace: TraceStep[], name: string) {
  return trace.findLast(step => step.name === name)?.output as T | undefined;
}

function readRevision(trace: TraceStep[]) {
  return lastOutput<{ indexRevision?: string }>(trace, "Retrieval")?.indexRevision ?? null;
}

async function replay(run: Observed, skill: SkillWorkflow, model: RunModel, retrieve?: RetrievePolicies) {
  const started = performance.now();
  const steps: TraceStep[] = [];
  try {
    const result = await runHarness(run.question, run.history, model, { skill, retrieve, onStep: item => steps.push(item) });
    const intent = lastOutput<{ kind?: string }>(steps, "Intent");
    const passed = intent?.kind === "policy" && lastOutput<{ passed?: boolean }>(steps, "Verify")?.passed === true;
    return { passed, revision: readRevision(steps), durationMs: Math.round(performance.now() - started), trace: steps, result };
  } catch (error) {
    return { passed: false, revision: readRevision(steps), durationMs: Math.round(performance.now() - started),
      trace: steps, error: error instanceof Error ? error.message : String(error) };
  }
}

function candidateApplied(id: string, trace: TraceStep[]) {
  return trace.some(step => {
    const output = step.output as { appliedRules?: string[]; appliedHook?: string };
    return output.appliedHook === id || output.appliedRules?.includes(id);
  });
}

export async function checkHistory(candidate: Candidate, model: RunModel, modelId: string, retrieve?: RetrievePolicies) {
  const target = inspectRun(candidate.runId);
  if (!target || target.model !== modelId) return { reasons: ["缺少同模型的原始反馈 Trace。"], records: [] };
  const originalRevision = readRevision(target.trace);
  const control = controlRunIds(modelId, new Set([candidate.runId]), 20)
    .map(inspectRun).filter((run): run is Observed => Boolean(run))
    .filter(run => !run.events.some(event => event.type === "correction") &&
      run.events.findLast(event => event.type === "like" || event.type === "dislike")?.type !== "dislike" &&
      (!originalRevision || readRevision(run.trace) === originalRevision)).slice(0, 2);
  if (control.length < 2) return { reasons: ["至少需要两条同模型、同索引的历史通过 Trace 作对照。"], records: [] };

  const records = [];
  const reasons: string[] = [];
  const revisions = new Set<string>();
  let applied = false;
  for (const run of [target, ...control]) {
    const parent = await replay(run, candidate.parent, model, retrieve);
    const first = await replay(run, candidate.skill, model, retrieve);
    const second = await replay(run, candidate.skill, model, retrieve);
    for (const current of [parent, first, second]) {
      if (current.revision) revisions.add(current.revision);
      if (readRevision(run.trace) && current.revision && readRevision(run.trace) !== current.revision) {
        reasons.push("线上索引与历史 Trace 的版本不一致。");
      }
    }
    records.push({ runId: run.run_id, original: run.trace, parent, first, second });
    if (!first.passed || !second.passed || !first.revision || !second.revision) {
      reasons.push("候选在历史问答上未连续两次通过 Verify。");
    }
    if (run.run_id === target.run_id) applied = candidateApplied(candidate.id, first.trace) || candidateApplied(candidate.id, second.trace);
    if ("error" in parent || "error" in first || "error" in second) reasons.push("历史回放执行失败。");
  }
  if (revisions.size !== 1) reasons.push("历史回放使用了不同或无法确认的索引。");
  if (!applied) reasons.push("候选没有在触发反馈的历史问题上实际生效。");
  return { reasons: [...new Set(reasons)], records };
}

function execute(args: string[]) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(python, args, { cwd: projectRoot, env: { ...process.env, PYTHONUTF8: "1" }, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("close", (status, signal) => {
      if (status === 0) resolve();
      else reject(new Error("RAGAS 运行失败，退出状态 " + (status ?? signal)));
    });
  });
}

async function runEvaluation(skill: SkillWorkflow, directory: string, key: string, jobs: number) {
  const data = join(baselineDirectory, "dataset.jsonl");
  const snapshot = join(directory, key + "-skill.json");
  const output = join(directory, key);
  writeFileSync(snapshot, JSON.stringify(skill, null, 2), "utf8");
  await execute(["-m", "evals.run", "--dataset", data, "--skill-file", snapshot, "--output", output, "--jobs", String(jobs)]);
  let report = readEvaluation(output);
  if (names.some(metric => report.summary.metrics[metric].judge_errors > 0)) {
    await execute(["-m", "evals.evaluate", join(output, "trace.jsonl"), "--dataset", data, "--retry-errors", "--jobs", "2"]);
    report = readEvaluation(output);
  }
  return report;
}

export async function adapt(id: string, runModel: RunModel, jobs: number) {
  const candidate = loadCandidate(id);
  if (candidate.deployed || hash(activeSkill().skill) !== hash(candidate.parent)) {
    throw new Error("候选已发布，或它的父版本已切换。请对当前版本重新反思。");
  }
  const gate: Gate = { passed: false, parentHash: hash(candidate.parent), candidateHash: hash(candidate.skill), reasons: [] };
  const directory = join(outputRoot, candidate.id, randomUUID());
  mkdirSync(directory, { recursive: true });
  gate.directory = directory;
  try {
    const history = await checkHistory(candidate, runModel, modelStatus.model);
    gate.reasons.push(...history.reasons);
    writeFileSync(join(directory, "historical-replay.json"), JSON.stringify(history, null, 2), "utf8");
    if (!gate.reasons.length) {
      const original = readEvaluation(baselineDirectory);
      const parent = await runEvaluation(candidate.parent, directory, "parent", jobs);
      const proposed = await runEvaluation(candidate.skill, directory, "candidate", jobs);
      gate.parentComparison = compareEvaluation(parent, proposed);
      gate.frozenBaselineComparison = compareEvaluation(original, proposed);
      gate.reasons.push(...benchmarkReasons(parent, proposed, original));
    }
  } catch (error) {
    gate.reasons.push(error instanceof Error ? error.message : String(error));
  }
  gate.passed = gate.reasons.length === 0;
  writeFileSync(join(directory, "gate.json"), JSON.stringify(gate, null, 2), "utf8");
  saveGate(candidate, gate);
  return gate;
}
