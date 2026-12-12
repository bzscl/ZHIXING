import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { createChatService } from "../chat/chat-service.ts";
import { projectPath } from "../config/project-paths.ts";
import { parseFeedback } from "../feedback/feedback-event.ts";
import { createAccess, type Principal } from "../identity/access.ts";
import { listTasks, ownsTask, readTask, reviewTask } from "../tasks/task-store.ts";
import { loadConversation, recordFeedback } from "../feedback/observation-store.ts";

const pages = new Map([
  ["/", ["index.html", "text/html"]],
  ["/style.css", ["style.css", "text/css"]],
  ["/workbench.js", ["workbench.js", "text/javascript"]],
  ["/chat.js", ["chat.js", "text/javascript"]],
  ["/chat-stream.js", ["chat-stream.js", "text/javascript"]],
  ["/feedback.js", ["feedback.js", "text/javascript"]],
  ["/trace-view.js", ["trace-view.js", "text/javascript"]],
]);

function sendJson(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(data));
}

function sendEvent(response: ServerResponse, event: object) {
  if (response.destroyed || response.writableEnded) return;
  if (!response.headersSent) {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
    });
  }
  response.write(`data: ${JSON.stringify(event)}\n\n`);
}

class BodyTooLarge extends Error {}

async function readJson(request: IncomingMessage) {
  let body = "";
  request.setEncoding("utf8");
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    body += chunk;
    if (Buffer.byteLength(body) > 32_768) {
      request.resume();
      throw new BodyTooLarge();
    }
  }
  return JSON.parse(body);
}

type ChatService = ReturnType<typeof createChatService>;
type ModelStatus = { mode: string; model: string; reason: string | null };

export function createRequestHandler(modelStatus: ModelStatus, service: ChatService, access = createAccess()) {
  async function chat(request: IncomingMessage, response: ServerResponse, actor: Principal) {
    const { message, conversationId = randomUUID() } = (await readJson(request)) ?? {};
    if (typeof message !== "string" || !message.trim() || message.length > 4000 ||
        typeof conversationId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(conversationId)) {
      return sendJson(response, 400, { error: "消息或会话编号无效。" });
    }
    if (modelStatus.reason) return sendJson(response, 503, { error: modelStatus.reason });
    const stream = request.headers.accept?.split(",").some(value => value.split(";")[0].trim() === "text/event-stream");
    const client = new AbortController();
    response.once("close", () => client.abort());
    if (response.destroyed) client.abort();
    const { status, data } = await service.answer({
      actor, conversationId, question: message.trim(), signal: client.signal,
      onProgress: stream ? progress => sendEvent(response, progress) : undefined,
    });
    if (response.destroyed) return;
    if (!response.headersSent) return sendJson(response, status, data);
    sendEvent(response, { type: status < 300 ? "result" : "error", status, data });
    response.end();
  }

  return async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    const missing = () => sendJson(response, 404, { error: "页面或记录不存在。" });
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      const route = url.pathname;
      const page = pages.get(route);
      if (request.method === "GET" && page) {
        const [file, type] = page;
        const content = await readFile(projectPath("public", file));
        response.writeHead(200, { "Content-Type": type + "; charset=utf-8",
          "Content-Security-Policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" });
        return response.end(content);
      }
      const actor = access.authenticate(request.headers.authorization);
      if (!actor) return sendJson(response, 401, { error: "访问令牌无效或缺失。" });
      const task = /^\/api\/runs\/([a-f0-9-]{36})(?:\/(review|cancel))?$/.exec(route);
      if (request.method === "GET") {
        if (route === "/api/status") return sendJson(response, 200, { ...modelStatus, actor });
        if (route === "/api/tasks") return sendJson(response, 200, { tasks: listTasks(actor) });
        if (route === "/api/conversation" && actor.role === "member") {
          const messages = loadConversation(url.searchParams.get("id") ?? "", true, actor);
          return messages.length ? sendJson(response, 200, { messages }) : missing();
        }
        if (task && !task[2]) {
          const run = readTask(actor, task[1]);
          return run ? sendJson(response, 200, run) : missing();
        }
      }
      if (request.method !== "POST") return missing();
      if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
        return sendJson(response, 415, { error: "请发送 JSON 消息。" });
      }
      if (route === "/api/chat") return await chat(request, response, actor);
      const body = await readJson(request);
      if (route === "/api/feedback") {
        const event = parseFeedback(body);
        if (!event || typeof body.runId !== "string") return sendJson(response, 400, { error: "反馈格式错误。" });
        if (!ownsTask(actor, body.runId)) return missing();
        const result = recordFeedback(body.runId, event);
        return result ? sendJson(response, 200, result) : missing();
      }
      if (task?.[2] === "cancel") {
        if (!ownsTask(actor, task[1])) return missing();
        return service.cancel(task[1]) ? sendJson(response, 202, { status: "cancelling" })
          : sendJson(response, 409, { error: "任务已结束。" });
      }
      if (task?.[2] === "review") {
        if (actor.role !== "reviewer") return sendJson(response, 403, { error: "需要审核权限。" });
        if (!["approve", "reject"].includes(body?.decision) || typeof body.note !== "string" ||
            !body.note.trim() || body.note.length > 1000) return sendJson(response, 400, { error: "请填写审核决定和理由。" });
        return reviewTask(actor, task[1], body.decision, body.note.trim())
          ? sendJson(response, 200, { decision: body.decision }) : missing();
      }
      return missing();
    } catch (error) {
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) {
        sendEvent(response, { type: "error", status: 500, data: { error: "处理消息失败，请重试。" } });
        return response.end();
      }
      if (error instanceof BodyTooLarge) return sendJson(response, 413, { error: "请求体超过 32 KiB。" });
      if (error instanceof SyntaxError) return sendJson(response, 400, { error: "消息格式错误。" });
      sendJson(response, 500, { error: "处理消息失败，请重试。" });
    }
  };
}
