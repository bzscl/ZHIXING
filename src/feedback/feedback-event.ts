export type Feedback =
  | { type: "like" | "dislike" }
  | { type: "correction"; text: string }
  | { type: "copy"; source: "button" | "selection" };

export function parseFeedback(value: unknown): Feedback | undefined {
  if (!value || typeof value !== "object") return;
  const input = value as { type?: unknown; text?: unknown; source?: unknown };
  if (input.type === "like" || input.type === "dislike") return { type: input.type };
  if (input.type === "correction" && typeof input.text === "string") {
    const text = input.text.trim();
    if (text && text.length <= 2000) return { type: "correction", text };
  }
  if (input.type === "copy" && (input.source === "button" || input.source === "selection")) {
    return { type: "copy", source: input.source };
  }
}
