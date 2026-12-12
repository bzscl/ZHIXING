import { randomUUID } from "node:crypto";
import { localUser, type Principal } from "../identity/access.ts";
import type { SkillWorkflow } from "../skills/skill-schema.ts";
import { observations } from "../storage/observations.ts";
import type { ChatMessage, TraceStep, Citation } from "../workflow/workflow-types.ts";
import type { Feedback } from "./feedback-event.ts";

type Rating = "like" | "dislike" | null;
type RunResult = { reply: string; citations: Citation[]; diagnosis?: unknown };
type RunRow = {
  project_id: string; owner_id: string; model_calls: number; reviewer: string | null; review_note: string | null;
  run_id: string; conversation_id: string; parent_run_id: string | null;
  question: string; history_json: string; model: string; workflow_version: string;
  skill_json: string | null; status: string; started_at: string; finished_at: string | null; result_json: string | null;
};
type SavedMessage = ChatMessage & {
  runId?: string; trace?: TraceStep[]; citations?: Citation[]; rating?: Rating;
  skill?: Pick<SkillWorkflow, "id" | "version">;
};

const { db, transaction } = observations;
db.exec(`
  CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    parent_run_id TEXT REFERENCES runs(run_id),
    question TEXT NOT NULL,
    history_json TEXT NOT NULL,
    model TEXT NOT NULL,
    workflow_version TEXT NOT NULL,
    skill_json TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    finished_at TEXT,
    result_json TEXT
  );
  CREATE INDEX IF NOT EXISTS runs_conversation ON runs(conversation_id, started_at);

  CREATE TABLE IF NOT EXISTS run_steps (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(run_id),
    step_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS steps_run ON run_steps(run_id, id);

  CREATE TABLE IF NOT EXISTS feedback_events (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(run_id),
    type TEXT NOT NULL CHECK (type IN ('like', 'dislike', 'correction', 'followup', 'copy', 'verifier')),
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  CREATE INDEX IF NOT EXISTS feedback_run ON feedback_events(run_id, id);
`);

// Existing runs remain accessible only in the original single-user workspace.
transaction(() => {
  const columns = new Set(db.prepare("PRAGMA table_info(runs)").all().map(column => column.name));
  for (const [name, definition] of Object.entries({
    skill_json: "TEXT", project_id: "TEXT NOT NULL DEFAULT 'local'", owner_id: "TEXT NOT NULL DEFAULT 'local'",
    reviewer: "TEXT", review_note: "TEXT", reviewed_at: "TEXT", model_calls: "INTEGER NOT NULL DEFAULT 0",
    deadline: "INTEGER",
  })) {
    if (!columns.has(name)) db.exec("ALTER TABLE runs ADD COLUMN " + name + " " + definition);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS runs_owner ON runs(project_id, owner_id, conversation_id, started_at);
    CREATE INDEX IF NOT EXISTS review_queue ON runs(project_id, status, started_at);
  `);
});

function addEvent(runId: string, type: string, payload: unknown) {
  db.prepare("INSERT INTO feedback_events (run_id, type, payload_json) VALUES (?, ?, ?)")
    .run(runId, type, JSON.stringify(payload));
}

export class ConversationBusy extends Error {}

export function startRun(input: {
  actor?: Principal; deadline?: number;
  conversationId: string; parentRunId?: string; question: string;
  history: ChatMessage[]; model: string; workflowVersion: string; skill?: SkillWorkflow;
}) {
  const runId = randomUUID();
  const { project, subject } = input.actor ?? localUser;
  return transaction(() => {
    if (input.actor && db.prepare(`SELECT 1 FROM runs WHERE project_id = ? AND owner_id = ? AND conversation_id = ?
        AND status IN ('running', 'pending_review')`).get(project, subject, input.conversationId)) {
      throw new ConversationBusy();
    }
    db.prepare(`
      INSERT INTO runs (run_id, conversation_id, parent_run_id, question, history_json, model, workflow_version, skill_json, project_id, owner_id, deadline)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(runId, input.conversationId, input.parentRunId ?? null, input.question,
      JSON.stringify(input.history), input.model, input.workflowVersion, input.skill ? JSON.stringify(input.skill) : null,
      project, subject, input.deadline ?? null);
    if (input.parentRunId) {
      addEvent(input.parentRunId, "followup", { followupRunId: runId, question: input.question });
    }
    return runId;
  });
}

export function recordStep(runId: string, step: TraceStep) {
  transaction(() => {
    db.prepare("INSERT INTO run_steps (run_id, step_json) VALUES (?, ?)")
      .run(runId, JSON.stringify(step));
    if (step.name === "Verify") {
      const { passed, reason, modelVerdict } = step.output as { passed: boolean; reason: string; modelVerdict?: unknown };
      addEvent(runId, "verifier", { attempt: step.attempt, passed, reason, modelVerdict, durationMs: step.durationMs });
    }
  });
}

export function finishRun(runId: string, outcome: RunResult | { error: string }, modelCalls = 0,
  override?: "pending_review" | "timed_out" | "cancelled" | "budget_exceeded") {
  const status = "error" in outcome ? "error" : outcome.diagnosis ? "unverified" : "verified";
  const result = db.prepare(`
    UPDATE runs SET status = ?, model_calls = ?, result_json = ?, finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE run_id = ? AND status = 'running'
  `).run(override ?? status, modelCalls, JSON.stringify(outcome), runId);
  if (!result.changes) throw new Error("任务状态已变更。");
}

function getTrace(runId: string): TraceStep[] {
  return db.prepare("SELECT step_json FROM run_steps WHERE run_id = ? ORDER BY id")
    .all(runId).map(row => JSON.parse(row.step_json as string));
}

function getRating(runId: string): Rating {
  const row = db.prepare(`
    SELECT type FROM feedback_events
    WHERE run_id = ? AND type IN ('like', 'dislike') ORDER BY id DESC LIMIT 1
  `).get(runId);
  return (row?.type as Rating | undefined) ?? null;
}

// In authenticated workspaces keep internal attempts and draft content in the audit store.
export function visibleTrace(actor: Principal, trace: TraceStep[]): TraceStep[] {
  if (actor.project === "local") return trace;
  return trace.map(({ name, attempt, durationMs }) => ({ name, attempt, durationMs, output: null }));
}

export function loadConversation(conversationId: string, includeDetails = true, actor: Principal = localUser): SavedMessage[] {
  const rows = db.prepare(`
    SELECT run_id, question, result_json, skill_json FROM runs
    WHERE conversation_id = ? AND project_id = ? AND owner_id = ? AND status IN ('verified', 'unverified')
    ORDER BY started_at, rowid
  `).all(conversationId, actor.project, actor.subject);
  return rows.flatMap(row => {
    const runId = row.run_id as string;
    const result: RunResult = JSON.parse(row.result_json as string);
    const skill: SkillWorkflow | null = row.skill_json ? JSON.parse(row.skill_json as string) : null;
    return [
      { role: "user", text: row.question as string },
      { role: "assistant", text: result.reply, runId, ...(includeDetails && {
        citations: result.citations, trace: visibleTrace(actor, getTrace(runId)), rating: getRating(runId),
        ...(skill && { skill: { id: skill.id, version: skill.version } }),
      }) },
    ];
  });
}

export function recordFeedback(runId: string, event: Feedback) {
  return transaction(() => {
    const run = db.prepare("SELECT status FROM runs WHERE run_id = ?").get(runId);
    if (run?.status !== "verified" && run?.status !== "unverified") return undefined;

    if (event.type !== "like" && event.type !== "dislike") {
      const { type, ...payload } = event;
      addEvent(runId, type, payload);
    } else if (getRating(runId) !== event.type) {
      addEvent(runId, event.type, {});
    }
    return { rating: getRating(runId) };
  });
}

export function inspectRun(runId: string) {
  const row = db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as RunRow | undefined;
  if (!row) return;
  const { history_json, result_json, skill_json, ...run } = row;
  const events = db.prepare(`
    SELECT id, type, payload_json, created_at FROM feedback_events WHERE run_id = ? ORDER BY id
  `).all(runId).map(({ payload_json, ...event }) => ({
    id: Number(event.id), type: String(event.type), created_at: String(event.created_at), payload: JSON.parse(payload_json as string),
  }));
  return {
    ...run,
    history: JSON.parse(history_json),
    skill: skill_json ? JSON.parse(skill_json) : null,
    result: result_json ? JSON.parse(result_json) : null,
    trace: getTrace(runId),
    events,
  };
}


export function pendingReflectionRuns(afterRunEvent: (runId: string) => number, limit: number) {
  const rows = db.prepare(
    "SELECT run_id, MAX(id) as newest FROM feedback_events WHERE run_id IN (SELECT run_id FROM runs WHERE project_id = 'local') AND type IN ('dislike', 'correction', 'followup', 'verifier') GROUP BY run_id ORDER BY newest DESC",
  ).all();
  const runs = [];
  for (const row of rows) {
    if (runs.length >= limit) break;
    const runId = String(row.run_id);
    const after = afterRunEvent(runId);
    if (Number(row.newest) <= after) continue;
    const run = inspectRun(runId);
    if (!run || !["verified", "unverified"].includes(run.status)) continue;
    const rating = run.events.findLast(event => event.type === "like" || event.type === "dislike");
    const signals = run.events.filter(event => event.type === "correction" || event.type === "followup"
      || event.type === "verifier" && event.payload.passed === false || event.id === rating?.id && rating?.type === "dislike");
    const eventId = Number(signals.at(-1)?.id ?? 0);
    if (eventId > after) runs.push({ run, eventId });
  }
  return runs;
}

export function controlRunIds(model: string, excluded: Set<string>, count: number) {
  return db.prepare(
    "SELECT run_id FROM runs WHERE project_id = 'local' AND model = ? AND status = 'verified' AND EXISTS (SELECT 1 FROM run_steps WHERE run_steps.run_id = runs.run_id AND json_extract(step_json, '$.name') = 'Intent' AND json_extract(step_json, '$.output.kind') = 'policy') ORDER BY finished_at DESC, rowid DESC",
  ).all(model).map(row => String(row.run_id)).filter(id => !excluded.has(id)).slice(0, count);
}

export function completedPolicyRuns(version: string, model: string) {
  const rows = db.prepare(
    "SELECT run_id FROM runs WHERE project_id = 'local' AND model = ? AND json_extract(skill_json, '$.version') = ? AND status IN ('verified', 'unverified', 'error') ORDER BY finished_at DESC, rowid DESC LIMIT 200",
  ).all(model, version);
  return rows.flatMap(({ run_id }) => {
    const run = inspectRun(String(run_id));
    if (!run) return [];
    const intents = run.trace.filter(step => step.name === "Intent") as Array<{ output: { kind?: string } }>;
    if (run.status !== "error" && intents.at(-1)?.output.kind !== "policy") return [];
    const retrieval = run.trace.findLast(step => step.name === "Retrieval") as { output: { indexRevision?: string } } | undefined;
    const rating = run.events.findLast(event => event.type === "like" || event.type === "dislike");
    return [{
      workflow: run.workflow_version,
      revision: retrieval?.output.indexRevision ?? null,
      time: run.started_at,
      durationMs: Date.parse(run.finished_at!) - Date.parse(run.started_at),
      verified: run.status === "verified",
      error: run.status === "error",
      negative: rating?.type === "dislike" || run.events.some(event => event.type === "correction"),
    }];
  });
}
