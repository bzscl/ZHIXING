import type { ExecutionControl } from "../execution/control.ts";
import type { Retrieval } from "../retrieval/retrieval-types.ts";

export type ToolProgress = { name: string; status: "running" | "done" | "failed" };
export type ModelOptions = {
  control?: ExecutionControl;
  search?: () => Promise<Retrieval>;
  onTool?: (event: ToolProgress) => void;
};
export type RunModel = (instructions: string, input: unknown, options?: ModelOptions) => Promise<string>;


export function parseOutput(text: string): Record<string, unknown> {
  const value = JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ""));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Pi 节点必须返回 JSON 对象。");
  }
  return value;
}

export function requireText(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`缺少有效字段 ${field}。`);
  return value.trim();
}
