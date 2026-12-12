import type { Principal } from "../identity/access.ts";
import { inspectRun, visibleTrace } from "../feedback/observation-store.ts";
import { observations } from "../storage/observations.ts";
import type { ChatMessage } from "../workflow/workflow-types.ts";

const { db } = observations;

export function saveContext(runId: string, history: ChatMessage[]) {
  db.prepare("UPDATE runs SET history_json = ? WHERE run_id = ? AND status = 'running'")
    .run(JSON.stringify(history), runId);
}

export function expireTasks() {
  db.prepare(`UPDATE runs SET status = 'timed_out', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE status = 'running' AND deadline IS NOT NULL AND deadline + 5000 < ?`).run(Date.now());
}

export function listTasks(actor: Principal) {
  return db.prepare(`SELECT run_id, conversation_id, question, status, started_at, finished_at, model_calls, review_note
    FROM runs WHERE project_id = ? AND
    ((? = 'member' AND owner_id = ?) OR (? = 'reviewer' AND owner_id <> ? AND status = 'pending_review'))
    ORDER BY status = 'pending_review' DESC, started_at DESC, rowid DESC LIMIT 100`)
    .all(actor.project, actor.role, actor.subject, actor.role, actor.subject);
}

export function ownsTask(actor: Principal, id: string) {
  return actor.role === "member" && Boolean(db.prepare(
    "SELECT 1 FROM runs WHERE run_id = ? AND project_id = ? AND owner_id = ?",
  ).get(id, actor.project, actor.subject));
}

export function readTask(actor: Principal, id: string) {
  const run = inspectRun(id);
  if (!run || run.project_id !== actor.project) return;
  const { run_id, conversation_id, question, status, started_at, model_calls, review_note } = run;
  const summary = { run_id, conversation_id, question, status, started_at, model_calls, review_note };
  if (actor.role === "reviewer") {
    if (run.owner_id === actor.subject || status !== "pending_review") return;
    const retrieval = run.trace.findLast(step => step.name === "Retrieval")?.output;
    return { ...summary, result: run.result, retrieval };
  }
  if (run.owner_id !== actor.subject) return;
  if (actor.project === "local" && ["verified", "unverified"].includes(status)) return run;
  if (status === "verified") return { ...summary, result: run.result, trace: visibleTrace(actor, run.trace) };
  // Running steps and rejected candidates may contain unapproved draft text.
  return { ...summary, ...(status === "unverified" && { result: run.result }) };
}

export function reviewTask(actor: Principal, id: string, decision: "approve" | "reject", note: string) {
  if (actor.role !== "reviewer") return false;
  // Compare-and-set keeps each review immutable even if two reviewers act at once.
  return db.prepare(`UPDATE runs SET status = ?, reviewer = ?, review_note = ?,
    reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE run_id = ? AND project_id = ? AND owner_id <> ? AND status = 'pending_review'`)
    .run(decision === "approve" ? "verified" : "rejected", actor.subject, note, id, actor.project, actor.subject).changes === 1;
}

// Recall a reviewed retrieval hint, never a previous answer as current policy evidence.
export function reviewedQuery(actor: Principal, question: string) {
  const row = db.prepare(`SELECT json_extract(s.step_json, '$.output.query') AS query
    FROM runs r JOIN run_steps s ON s.run_id = r.run_id
    WHERE r.project_id = ? AND r.owner_id = ? AND r.question = ? AND r.status = 'verified'
    AND r.reviewer IS NOT NULL AND json_extract(s.step_json, '$.name') = 'Rewrite'
    ORDER BY r.reviewed_at DESC, s.id DESC LIMIT 1`).get(actor.project, actor.subject, question);
  return typeof row?.query === "string" ? row.query.slice(0, 512) : undefined;
}
