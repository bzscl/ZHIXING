import { projectPath } from "../config/project-paths.ts";
import { loadSkillWorkflow } from "../skills/skill-loader.ts";
import { validateSkillWorkflow, type SkillWorkflow } from "../skills/skill-schema.ts";
import { openDatabase } from "../storage/sqlite.ts";
import { hash } from "./content-hash.ts";
import type { Proposal, Reflection } from "./reflect.ts";

type Release = { id: number; candidate: string; previous: number | null; parent: SkillWorkflow; skill: SkillWorkflow; at: string };
export type Gate = { passed: boolean; parentHash: string; candidateHash: string; reasons: string[]; [key: string]: unknown };
export type Candidate = {
  id: string; parent: SkillWorkflow; skill: SkillWorkflow; runId: string; proposal: Proposal;
  reflection: Reflection; report: Gate | null; deployed: boolean;
};

const { db, transaction } = openDatabase(process.env.EVOLUTION_DB_PATH || projectPath(".local", "evolution.sqlite"));
db.exec([
  "CREATE TABLE IF NOT EXISTS reflections (run_id TEXT NOT NULL, event_id INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run_id, event_id));",
  "CREATE TABLE IF NOT EXISTS candidates (id TEXT PRIMARY KEY, parent TEXT NOT NULL, skill TEXT NOT NULL, run_id TEXT NOT NULL, proposal TEXT NOT NULL, reflection TEXT NOT NULL, report TEXT);",
  "CREATE TABLE IF NOT EXISTS releases (id INTEGER PRIMARY KEY, candidate TEXT NOT NULL UNIQUE, previous INTEGER, parent TEXT NOT NULL, skill TEXT NOT NULL, at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS active_skill (id INTEGER PRIMARY KEY CHECK (id=1), release INTEGER, skill TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS release_events (id INTEGER PRIMARY KEY, action TEXT NOT NULL, release INTEGER NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL);",
].join("\n"));

export function activeSkill() {
  const row = db.prepare("SELECT release, skill FROM active_skill WHERE id=1").get();
  return {
    release: (row?.release ?? null) as number | null,
    skill: row ? validateSkillWorkflow(JSON.parse(String(row.skill))) : loadSkillWorkflow(),
  };
}

function setActive(release: number | null, skill: SkillWorkflow) {
  db.prepare("INSERT INTO active_skill VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET release=excluded.release, skill=excluded.skill")
    .run(release, JSON.stringify(skill));
}

export function loadRelease(id: number) {
  const row = db.prepare("SELECT * FROM releases WHERE id=?").get(id);
  if (!row) throw new Error("找不到发布版本。");
  return {
    id, candidate: String(row.candidate), previous: row.previous, at: String(row.at),
    parent: JSON.parse(String(row.parent)), skill: JSON.parse(String(row.skill)),
  } as Release;
}

export function reflectedEvent(runId: string) {
  return Number(db.prepare("SELECT MAX(event_id) AS last FROM reflections WHERE run_id=?").get(runId)?.last ?? 0);
}

export function saveReflection(runId: string, eventId: number, analysis: Reflection, candidate?: Omit<Candidate, "report" | "deployed">) {
  return transaction(() => {
    const result = db.prepare("INSERT OR IGNORE INTO reflections VALUES (?, ?, ?)").run(runId, eventId, JSON.stringify(analysis));
    if (!result.changes) return false;
    if (candidate) {
      db.prepare("INSERT INTO candidates (id,parent,skill,run_id,proposal,reflection) VALUES (?,?,?,?,?,?)")
        .run(candidate.id, JSON.stringify(candidate.parent), JSON.stringify(candidate.skill),
          candidate.runId, JSON.stringify(candidate.proposal), JSON.stringify(candidate.reflection));
    }
    return true;
  });
}

export function loadCandidate(id: string): Candidate {
  const row = db.prepare("SELECT *, EXISTS(SELECT 1 FROM releases WHERE candidate=candidates.id) AS deployed FROM candidates WHERE id=?").get(id);
  if (!row) throw new Error("找不到候选。");
  return {
    id, parent: JSON.parse(String(row.parent)), skill: JSON.parse(String(row.skill)),
    runId: String(row.run_id), proposal: JSON.parse(String(row.proposal)), reflection: JSON.parse(String(row.reflection)),
    report: row.report ? JSON.parse(String(row.report)) : null, deployed: Boolean(row.deployed),
  };
}

export function saveGate(candidate: Candidate, report: Gate) {
  db.prepare("UPDATE candidates SET report=? WHERE id=?").run(JSON.stringify(report), candidate.id);
}

export function listCandidates() {
  return db.prepare("SELECT id FROM candidates ORDER BY rowid DESC").all().map(row => loadCandidate(String(row.id)));
}

export function feedbackStatus() {
  return {
    active: activeSkill(),
    reflections: db.prepare("SELECT run_id, event_id, data FROM reflections ORDER BY rowid DESC LIMIT 20").all()
      .map(row => ({ runId: row.run_id, eventId: row.event_id, analysis: JSON.parse(String(row.data)) })),
    candidates: listCandidates().map(({ id, report, deployed, parent, proposal, runId }) =>
      ({ id, runId, parent: parent.version, proposal, gate: report?.passed ?? null, deployed })),
    releases: db.prepare("SELECT action, release, at, data FROM release_events ORDER BY id DESC LIMIT 20").all()
      .map(row => ({ ...row, data: JSON.parse(String(row.data)) })),
  };
}

function logRelease(action: string, id: number, at: string, data: unknown) {
  db.prepare("INSERT INTO release_events (action, release, at, data) VALUES (?,?,?,?)")
    .run(action, id, at, JSON.stringify(data));
}

export function deploy(id: string) {
  return transaction(() => {
    const candidate = loadCandidate(id);
    const current = activeSkill();
    if (candidate.deployed || !candidate.report?.passed
        || candidate.report.parentHash !== hash(current.skill)
        || candidate.report.candidateHash !== hash(candidate.skill)) {
      throw new Error("候选尚未通过当前版本的回放与评测门槛，或已发布。");
    }
    const at = new Date().toISOString();
    const change = db.prepare("INSERT INTO releases (candidate,previous,parent,skill,at) VALUES (?,?,?,?,?)")
      .run(id, current.release, JSON.stringify(current.skill), JSON.stringify(candidate.skill), at);
    const release = Number(change.lastInsertRowid);
    setActive(release, candidate.skill);
    logRelease("deploy", release, at, candidate.report);
    return { release, version: candidate.skill.version, at };
  });
}

export function rollback(expected: number, reason: unknown) {
  return transaction(() => {
    if (activeSkill().release !== expected) throw new Error("生效版本已变更，请重新检查。");
    const release = loadRelease(expected);
    setActive(release.previous, release.parent);
    logRelease("rollback", expected, new Date().toISOString(), reason);
    return { release: release.previous, version: release.parent.version };
  });
}

export function recordMonitor(expected: number, data: unknown) {
  transaction(() => {
    if (activeSkill().release === expected) logRelease("monitor", expected, new Date().toISOString(), data);
  });
}
