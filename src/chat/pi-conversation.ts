import type { ExecutionControl } from "../execution/control.ts";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import { estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import { projectPath, projectRoot } from "../config/project-paths.ts";
import { compactPiConversation } from "../model/pi-runtime.ts";
import type { ChatMessage } from "../workflow/workflow-types.ts";

function appendMessage(session: SessionManager, message: ChatMessage, model: string) {
  const timestamp = Date.now();
  if (message.role === "user") {
    session.appendMessage({ role: "user", content: message.text, timestamp });
  } else {
    session.appendMessage({
      role: "assistant", content: [{ type: "text", text: message.text }], timestamp,
      provider: "deepseek", api: "openai-completions", model, stopReason: "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  }
}

function restoreSession(conversationId: string, history: ChatMessage[], model: string) {
  const directory = process.env.PI_SESSION_DIR || projectPath(".local", "pi-sessions");
  try {
    mkdirSync(directory, { recursive: true });
    const fileName = createHash("sha256").update(conversationId).digest("hex") + ".jsonl";
    const session = SessionManager.open(join(directory, fileName), directory, projectRoot);
    const saved = session.getBranch().flatMap(entry =>
      entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant")
        ? [{ role: entry.message.role, text: contentText(entry.message.content, "") }]
        : []);
    // SQLite records finished runs first. Replay older conversations or a turn missed during a partial write.
    if (saved.length > history.length || saved.some((message, index) =>
      message.role !== history[index].role || message.text !== history[index].text)) {
      throw new Error("Pi 会话与已完成的问答记录不一致。");
    }
    for (const message of history.slice(saved.length)) appendMessage(session, message, model);
    return session;
  } catch {
    console.warn("Pi 会话文件暂不可用，从数据库在内存中恢复对话。");
    const session = SessionManager.inMemory(projectRoot);
    for (const message of history) appendMessage(session, message, model);
    return session;
  }
}

export async function prepareConversation(conversationId: string, history: ChatMessage[], model: string, control?: ExecutionControl) {
  const session = restoreSession(conversationId, history, model);
  const configuredLimit = Number(process.env.PI_HISTORY_COMPACT_TOKENS);
  const limit = Number.isSafeInteger(configuredLimit) && configuredLimit > 1 ? configuredLimit : 6000;
  let messages = session.buildSessionContext().messages;
  const keepRecentTokens = Math.floor(limit / 2);
  const branch = session.getBranch();
  const lastCompaction = branch.findLastIndex(entry => entry.type === "compaction");
  const tokensSinceCompaction = lastCompaction < 0 ? limit : branch.slice(lastCompaction + 1)
    .reduce((total, entry) => entry.type === "message" ? total + estimateTokens(entry.message) : total, 0);
  if (messages.length > 2 && tokensSinceCompaction >= keepRecentTokens
      && messages.reduce((total, message) => total + estimateTokens(message), 0) > limit) {
    try {
      await compactPiConversation(session, keepRecentTokens, control);
      messages = session.buildSessionContext().messages;
    } catch {
      control?.signal.throwIfAborted();
      console.warn("Pi 暂时无法压缩会话，使用已恢复的上下文继续问答。");
    }
  }
  const context = messages.flatMap<ChatMessage>(message => {
    if (message.role === "user" || message.role === "assistant") {
      return [{ role: message.role, text: contentText(message.content, "") }];
    }
    if (message.role === "compactionSummary") {
      return [{ role: "assistant", text: "此前会话的 Pi 摘要：\n" + message.summary }];
    }
    return [];
  });

  function remember(question: string, reply: string) {
    try {
      appendMessage(session, { role: "user", text: question }, model);
      appendMessage(session, { role: "assistant", text: reply }, model);
    } catch {
      console.warn("Pi 会话暂时无法写入，下一轮会从数据库补齐历史。");
    }
  }

  return { context, remember };
}
