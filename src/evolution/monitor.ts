import { completedPolicyRuns } from "../feedback/observation-store.ts";
import { activeSkill, loadRelease, recordMonitor, rollback } from "./release-store.ts";

type Observation = ReturnType<typeof completedPolicyRuns>[number];

function summarize(rows: Observation[]) {
  const duration = rows.map(row => row.durationMs).filter(Number.isFinite).sort((a, b) => a - b);
  return {
    count: rows.length,
    verifyRate: rows.filter(row => row.verified).length / rows.length || 0,
    negativeRate: rows.filter(row => row.negative).length / rows.length || 0,
    executionErrorRate: rows.filter(row => row.error).length / rows.length || 0,
    p95Ms: duration[Math.ceil(0.95 * duration.length) - 1] ?? null,
  };
}

export function monitor(model: string, autoRollback: boolean) {
  const current = activeSkill();
  if (current.release === null) return { state: "baseline", version: current.skill.version };
  const release = loadRelease(current.release);
  const recent = completedPolicyRuns(release.skill.version, model).filter(row => row.time >= release.at);
  const latest = recent.find(row => row.revision);
  if (!latest) return { state: "collecting", version: release.skill.version, candidateRuns: recent.length };
  const comparable = (row: Observation) =>
    row.workflow === latest.workflow && (row.revision === latest.revision || row.error && row.revision === null);
  const parent = summarize(completedPolicyRuns(release.parent.version, model)
    .filter(row => row.time < release.at && comparable(row)).slice(0, 50));
  const candidate = summarize(recent.filter(comparable).slice(0, 50));
  const evidence = { model, indexRevision: latest.revision, workflow: latest.workflow, parent, candidate };
  if (parent.count < 20 || candidate.count < 20) {
    return { state: "collecting", version: release.skill.version, ...evidence };
  }
  const regressions: string[] = [];
  if (parent.verifyRate - candidate.verifyRate >= 0.10) regressions.push("Verify 通过率下降至少 10 个百分点。");
  if (candidate.negativeRate - parent.negativeRate >= 0.15) regressions.push("点踩或纠错率上升至少 15 个百分点。");
  if (candidate.executionErrorRate - parent.executionErrorRate >= 0.10) regressions.push("执行错误率上升至少 10 个百分点。");
  if (parent.p95Ms !== null && candidate.p95Ms !== null
      && candidate.p95Ms > parent.p95Ms * 1.5 && candidate.p95Ms - parent.p95Ms >= 1000) {
    regressions.push("P95 耗时增长超过 50% 且增加至少 1 秒。");
  }
  const result = { state: regressions.length ? "regression" : "stable", version: release.skill.version, ...evidence, regressions };
  recordMonitor(current.release, result);
  if (autoRollback && regressions.length) return { ...result, rolledBack: rollback(current.release, result) };
  return result;
}
