import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { createChatService } from "../chat/chat-service.ts";
import { projectPath } from "../config/project-paths.ts";
import { parseFeedback } from "../feedback/feedback-event.ts";
import { inspectRun, loadConversation, recordFeedback } from "../feedback/observation-store.ts";

const pages = new Map([
  ["/", ["index.html", "text/html"]],
  ["/style.css", ["style.css", "text/css"]],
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

async function readJson(request: IncomingMessage) {
  let body = "";
  request.setEncoding("utf8");
  for await (const chunk of request) body += chunk;
  return JSON.parse(body);
}

type ChatService = ReturnType<typeof createChatService>;
type ModelStatus = { mode: string; model: string; reason: string | null };

export function createRequestHandler(modelStatus: ModelStatus, answerMessage: ChatService) {
  async function chat(request: IncomingMessage, response: ServerResponse) {
    // json格式转换为javascript
    const { message, conversationId = randomUUID() } = (await readJson(request)) ?? {};
    //检查是否为空挥着有没有格式问题
    if (typeof message !== "string" || !message.trim() || typeof conversationId !== "string") {
      return sendJson(response, 400, { error: "请输入有效的消息。" });
    }
    if (modelStatus.reason) return sendJson(response, 503, { error: modelStatus.reason });
    const wantsEvents = request.headers.accept?.split(",")
      .some(value => value.split(";")[0].trim() === "text/event-stream");
    //把消息传送给会话函数得到结果 核心!!!!
    const result = await answerMessage(conversationId, message.trim(),
      wantsEvents ? progress => sendEvent(response, progress) : undefined);
    if (result.kind === "busy") return sendJson(response, 409, { error: "上一轮问答仍在执行。" });
    const status = result.kind === "answered" ? 200 : result.unavailable ? 503 : 502;
    if (!wantsEvents || (status !== 200 && !response.headersSent)) {
      return sendJson(response, status, result.data);
    }
    sendEvent(response, status === 200
      ? { type: "result", data: result.data }
      : { type: "error", status, data: result.data });
    if (!response.destroyed) response.end();
  }

  return async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    try {
       // 检查转发的地址是否正确，正确的话，看是post方法还是get方法，然后进行对应的转发。
      const url = new URL(request.url ?? "/", "http://localhost");
      //post 浏览器交给后端，用来提交数据，比如:发送问题。
      if (request.method === "POST" && (url.pathname === "/api/chat" || url.pathname === "/api/feedback")) {
        if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
          return sendJson(response, 415, { error: "请发送 JSON 消息。" });
        }
        //如果是聊天请求就送入
        if (url.pathname === "/api/chat") return await chat(request, response);
        //进入这里说明是反馈请求，
        const body = await readJson(request);
        const event = parseFeedback(body);//解析反馈
        if (!event || typeof body.runId !== "string") return sendJson(response, 400, { error: "反馈格式错误。" });
        const result = recordFeedback(body.runId, event); //查找对应的问答，然后再进行一次反馈
        if (!result) return sendJson(response, 404, { error: "找不到对应的回答。" });
        return sendJson(response, 200, result);
      }
      //get 浏览器交给后端，用来提交数据，比如:打开聊天页面。
      if (request.method === "GET") {
        if (url.pathname === "/api/status") return sendJson(response, 200, modelStatus);
        if (url.pathname === "/api/conversation") {
          const messages = loadConversation(url.searchParams.get("id") ?? "");
          if (!messages.length) return sendJson(response, 404, { error: "请开启新对话。" });
          return sendJson(response, 200, { messages });
        }
        if (url.pathname.startsWith("/api/runs/")) {
          const run = inspectRun(url.pathname.slice("/api/runs/".length));
          if (!run) return sendJson(response, 404, { error: "找不到对应的运行记录。" });
          return sendJson(response, 200, run);
        }
        const page = pages.get(url.pathname);
        if (page) {
          const [file, type] = page;
          const content = await readFile(projectPath("public", file));
          response.writeHead(200, { "Content-Type": `${type}; charset=utf-8` });
          return response.end(content);
        }
      }
      sendJson(response, 404, { error: "页面或接口不存在。" });
    } catch (error) {
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) {
        sendEvent(response, { type: "error", status: 500, data: { error: "处理消息失败，请重试。" } });
        return response.end();
      }
      if (error instanceof SyntaxError) return sendJson(response, 400, { error: "消息格式错误。" });
      sendJson(response, 500, { error: "处理消息失败，请重试。" });
    }
  };
}
