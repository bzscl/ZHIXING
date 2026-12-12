import { api, cancelTask, setupTasks, signIn } from "./workbench.js";
import { appendFeedback } from "./feedback.js";
import { appendHarnessDetails } from "./trace-view.js";
import { readChatStream } from "./chat-stream.js";

const byId = id => document.getElementById(id);
const form = byId("chat-form");
const prompt = byId("prompt");
const send = byId("send");
const welcome = byId("welcome");
const messages = byId("messages");
const scrollArea = byId("scroll-area");
const notice = byId("notice");
const newChat = byId("new-chat");
const suggestions = [...welcome.querySelectorAll("button")];
const storageKey = "pi-chat.conversation";

let conversationId = sessionStorage.getItem(storageKey);
let reviewPending = false;
let currentRun;
let busy = false;
let ready = false;

function showNotice(text = "") {
  notice.textContent = text;
  notice.hidden = !text;
}

function refreshControls() {
  prompt.disabled = !ready || reviewPending;
  byId("stop").hidden = !busy || !currentRun;
  send.hidden = busy && Boolean(currentRun);
  byId("task-button").disabled = busy;
  send.disabled = reviewPending || busy || !ready || !prompt.value.trim();
  newChat.disabled = busy || !ready;
  for (const button of suggestions) button.disabled = busy || !ready;
}

function renderPanel() {
  const hasMessages = messages.childElementCount > 0;
  welcome.hidden = hasMessages;
  messages.hidden = !hasMessages;
  scrollArea.scrollTop = scrollArea.scrollHeight;
}

function appendMessage(role, text, pending = false) {
  const article = document.createElement("article");
  article.className = `message ${role}`;
  article.classList.toggle("pending", pending);
  const label = document.createElement("p");
  label.className = "message-label";
  label.textContent = role === "user" ? "你" : "Pi";
  const content = document.createElement("p");
  content.className = "message-text";
  content.textContent = text;
  article.append(label, content);
  messages.append(article);
  renderPanel();
  return { article, content };
}

function reset() {
  reviewPending = false;
  conversationId = null;
  sessionStorage.removeItem(storageKey);
  messages.replaceChildren();
  prompt.value = "";
  showNotice();
  renderPanel();
  refreshControls();
}

async function getStatus() {
  try {
    const response = await api("/api/status");
    if (response.status === 401) return signIn(getStatus);
    if (!response.ok) throw new Error("后端连接失败。");
    const status = await response.json();
    byId("model").textContent = status.model;
    byId("connection").textContent = status.mode === "live" ? "Pi Runtime 在线"
      : "等待模型配置";
    setupTasks(status.actor, async id => {
      reset();
      conversationId = id;
      sessionStorage.setItem(storageKey, id);
      ready = false;
      refreshControls();
      await getStatus();
    });
    if (status.actor.role === "reviewer") {
      byId("connection").textContent = "审核工作台";
      welcome.querySelector("h2").textContent = "请在审核队列中核对制度依据";
      welcome.querySelector(".suggestions").hidden = true;
      byId("chat-form").hidden = true;
      newChat.hidden = true;
      return;
    }
    if (status.reason) showNotice(status.reason);

    if (conversationId) {
      const history = await api(`/api/conversation?id=${encodeURIComponent(conversationId)}`);
      if (history.ok) {
        for (const item of (await history.json()).messages) {
          const { article } = appendMessage(item.role, item.text);
          appendFeedback(article, item);
          appendHarnessDetails(article, item);
        }
      } else if (history.status === 404) {
        reset();
        showNotice("没找到上一段对话，可以开始新对话。");
      } else {
        showNotice("历史消息暂时无法加载。");
      }
    }
    ready = !status.reason;
  } catch {
    byId("connection").textContent = "后端连接失败";
    showNotice("无法连接后端。请确认服务已启动，然后刷新页面。");
  } finally {
    refreshControls();
  }
}

const nodeProgress = {
  Intent: "正在识别问题…",
  Rewrite: "正在整理查询词…",
  Retrieval: "正在查找制度…",
  Answer: "正在整理回答…",
  Verify: "正在复核回答…",
  Diagnose: "正在分析复核结果…",
};

function progressText(event) {
  const prefix = event.attempt > 1 ? `第 ${event.attempt - 1} 次重跑 · ` : "";
  if (event.type === "tool") {
    const status = { running: "正在检索校园制度…", done: "校园制度检索完成", failed: "校园制度检索失败" };
    return prefix + (status[event.status] ?? "正在处理工具调用…");
  }
  return prefix + (nodeProgress[event.name] ?? "正在处理…");
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  const message = prompt.value.trim();
  if (!ready || busy || reviewPending || !message) return;

  busy = true;
  prompt.value = "";
  showNotice();
  refreshControls();
  const user = appendMessage("user", message);
  const assistant = appendMessage("assistant", "正在等待回复…", true);
  try {
    const response = await api("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "text/event-stream" },
      body: JSON.stringify({ conversationId: conversationId ?? undefined, message }),
    });
    const isStream = response.headers.get("content-type")?.startsWith("text/event-stream");
    const data = isStream
      ? await readChatStream(response, progress => {
        if (progress.type === "task") {
          currentRun = progress.runId;
          refreshControls();
          return;
        }
        assistant.content.textContent = progressText(progress);
      })
      : await response.json();
    if (!response.ok) {
      if (response.status === 404) reset();
      throw new Error(data.error);
    }
    conversationId = data.conversationId;
    sessionStorage.setItem(storageKey, conversationId);
    if (data.status === "pending_review") {
      assistant.content.textContent = "已提交人工审核。请在「我的任务」查看进度，审核通过后可打开对话。";
      assistant.article.classList.remove("pending");
      reviewPending = true;
      return;
    }
    assistant.content.textContent = data.reply;
    assistant.article.classList.remove("pending");
    appendFeedback(assistant.article, data);
    appendHarnessDetails(assistant.article, data);
  } catch (error) {
    user.article.remove();
    assistant.article.remove();
    if (!prompt.value) prompt.value = message;
    showNotice(error instanceof Error ? error.message : "发送失败，请重试。");
  } finally {
    currentRun = undefined;
    busy = false;
    renderPanel();
    refreshControls();
  }
});

byId("stop").onclick = async () => {
  if (!currentRun) return;
  try { await cancelTask(currentRun); }
  catch (error) { showNotice(error.message); }
};

prompt.addEventListener("input", refreshControls);
prompt.addEventListener("keydown", event => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!send.disabled) form.requestSubmit();
});

newChat.addEventListener("click", () => {
  reset();
  prompt.focus();
});
for (const button of suggestions) {
  button.addEventListener("click", () => {
    prompt.value = button.textContent.trim();
    refreshControls();
    prompt.focus();
  });
}

refreshControls();
void getStatus();
