import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { projectPath } from "../config/project-paths.ts";
import { hash } from "./content-hash.ts";

export const baselineDirectory = projectPath("evals", "baselines", "2026-12-01-v2");
export const names = ["context_recall", "context_precision", "faithfulness"] as const;
type MetricName = typeof names[number];
type Metric = { mean: number | null; scored: number; judge_errors: number };
type Summary = {
  replayed: number; dataset_sha256: string; trace_sha256: string; judge: string; model: string[];
  index_revisions: string[]; execution_errors: number; accepted_policy_answers: number;
  metrics: Record<MetricName, Metric>;
};
type ScoreRow = { id: string; scores: Record<MetricName, number | null>; score_errors: Record<string, string> };
type Configuration = { corpus: Record<string, string>; skill_sha256: string; harness_sha256: string };
export const readJson = <T,>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const fileHash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

export function readEvaluation(directory: string) {
  const summary = readJson<Summary>(join(directory, "summary.json"));
  const configuration = readJson<Configuration>(join(directory, "configuration.json"));
  const rows = readFileSync(join(directory, "scores.jsonl"), "utf8").trim().split(/\r?\n/)
    .map(line => JSON.parse(line) as ScoreRow);
  const scores = new Map(rows.map(row => [row.id, row]));
  if (scores.size !== summary.replayed || rows.length !== scores.size
      || summary.trace_sha256 !== fileHash(join(directory, "trace.jsonl"))) {
    throw new Error("评测汇总和 Trace 不一致。");
  }
  return { summary, configuration, scores };
}

type Evaluation = ReturnType<typeof readEvaluation>;

export function compareEvaluation(a: Evaluation, b: Evaluation) {
  const first = a.summary;
  const second = b.summary;
  const sameIds = a.scores.size === b.scores.size && [...a.scores.keys()].every(id => b.scores.has(id));
  const comparable = sameIds
    && first.dataset_sha256 === second.dataset_sha256
    && first.judge === second.judge
    && hash(first.model) === hash(second.model)
    && Object.keys(a.configuration.corpus).every(key => a.configuration.corpus[key] === b.configuration.corpus[key])
    && Object.keys(a.configuration.corpus).length === Object.keys(b.configuration.corpus).length
    && first.index_revisions.length === 1 && hash(first.index_revisions) === hash(second.index_revisions);
  const metrics = Object.fromEntries(names.map(name => {
    let sum = 0;
    let paired = 0;
    for (const [id, row] of a.scores) {
      const left = row.scores[name];
      const right = b.scores.get(id)?.scores[name];
      if (typeof left !== "number" || typeof right !== "number") continue;
      sum += right - left;
      paired++;
    }
    const left = first.metrics[name];
    const right = second.metrics[name];
    return [name, {
      before: left.mean, after: right.mean, paired,
      pairedDelta: comparable && paired ? Number((sum / paired).toFixed(4)) : null,
      scored: [left.scored, right.scored],
    }];
  })) as Record<MetricName, { before: number | null; after: number | null; paired: number; pairedDelta: number | null; scored: number[] }>;
  return { comparable, metrics, accepted: [first.accepted_policy_answers, second.accepted_policy_answers] };
}

export function benchmarkReasons(a: Evaluation, b: Evaluation, frozen: Evaluation) {
  const comparables = compareEvaluation(a, b);
  const reasons: string[] = [];
  if (!comparables.comparable || a.configuration.harness_sha256 !== b.configuration.harness_sha256
      || a.summary.dataset_sha256 !== frozen.summary.dataset_sha256 || a.scores.size !== 100
      || ![...frozen.scores.keys()].every(id => a.scores.has(id))) {
    reasons.push("两次运行需要使用相同 Harness、模型、评审模型、索引和冻结的 100 条样本。");
  }
  if (a.summary.execution_errors || b.summary.execution_errors || [...a.scores.values(), ...b.scores.values()]
    .some(row => Object.keys(row.score_errors).length)) reasons.push("评测存在执行或评分异常。");
  if (b.summary.accepted_policy_answers < a.summary.accepted_policy_answers) reasons.push("Verify 通过数下降。");
  if (comparables.metrics.context_recall.paired !== 100 || comparables.metrics.context_precision.paired !== 100
      || comparables.metrics.faithfulness.paired < 80) {
    reasons.push("配对样本覆盖不足。检索指标需要 100 对，Faithfulness 至少需要 80 对。");
  }
  const metrics = names.map(name => comparables.metrics[name]);
  if (metrics.some(metric => metric.pairedDelta === null || metric.pairedDelta < -0.02)) reasons.push("某项配对指标下降超过 0.02 或不可比较。");
  if (!metrics.some(metric => (metric.pairedDelta ?? 0) >= 0.01)) reasons.push("没有配对指标提升至少 0.01。");
  return reasons;
}
