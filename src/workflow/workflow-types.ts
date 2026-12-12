import type { ToolProgress } from "../model/model-output.ts";
import type { Department } from "../retrieval/retrieval-types.ts";

export type FailureCategory = "intent" | "retrieval" | "generation" | "knowledge_gap";

export type Correction = {
  diagnosis: { category: FailureCategory; reason: string };
  verifierReason: string;
  previousIntent: { kind: "policy" | "chat"; department: Department; reason: string };
  previousQuery: string;
  previousAnswer: string;
};

export type ChatMessage = { role: "user" | "assistant"; text: string };
export type TraceStep = { name: string; attempt: number; durationMs: number; output: unknown };
export type Citation = { id: string; title: string; source: string; pageStart: number | null };

export type WorkflowProgress =
  | { type: "task"; runId: string; conversationId: string }
  | { type: "node"; name: string; attempt: number }
  | ({ type: "tool"; attempt: number } & ToolProgress);
