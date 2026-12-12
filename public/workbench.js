let token;
const byId = id => document.getElementById(id);

export function api(path, init = {}) {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", "Bearer " + token);
  return fetch(path, { ...init, headers, cache: "no-store" });
}

async function request(path, data) {
  const response = await api(path, data && {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

export function signIn(retry) {
  const dialog = byId("signin");
  if (token) byId("login-error").hidden = false;
  dialog.oncancel = event => event.preventDefault();
  if (!dialog.open) dialog.showModal();
  byId("login").onsubmit = event => {
    event.preventDefault();
    token = byId("token").value.trim();
    byId("token").value = "";
    dialog.close();
    void retry();
  };
}

const states = {
  running: "执行中", pending_review: "待审核", rejected: "已驳回", verified: "已交付", unverified: "未通过复核",
  error: "执行失败", timed_out: "超时", budget_exceeded: "超出预算", cancelled: "已取消",
};

export const cancelTask = id => request("/api/runs/" + id + "/cancel", {});

export function setupTasks(actor, openConversation) {
  const dialog = byId("tasks");
  const list = byId("task-list");
  const reviewer = actor.role === "reviewer";
  const trigger = byId("task-button");
  trigger.hidden = false;
  trigger.textContent = reviewer ? "审核队列" : "我的任务";
  byId("task-title").textContent = trigger.textContent + " · " + actor.project + " / " + actor.subject;
  function line(tag, text) {
    const element = document.createElement(tag);
    element.textContent = text;
    list.append(element);
    return element;
  }
  function action(label, callback) {
    const button = line("button", label);
    button.onclick = async () => {
      button.disabled = true;
      try { await callback(); }
      catch (error) { byId("task-error").textContent = error.message; }
      finally { button.disabled = false; }
    };
  }
  async function detail(task) {
    const path = "/api/runs/" + task.run_id;
    const run = await request(path);
    list.replaceChildren();
    action("返回列表", refresh);
    line("h3", run.question);
    line("small", states[run.status] + " · 模型调用 " + run.model_calls + " 次");
    if (run.review_note) line("p", "审核意见 · " + run.review_note);
    if (run.result?.reply) line("p", run.result.reply);
    if (run.status === "running") action("取消任务", async () => { await cancelTask(run.run_id); await refresh(); });
    if (!reviewer && ["verified", "unverified"].includes(run.status)) {
      action("打开对话", async () => { dialog.close(); await openConversation(run.conversation_id); });
    }
    if (!reviewer) return;
    const ids = new Set(run.result.citations.map(item => item.id));
    for (const item of run.retrieval.evidence.filter(item => ids.has(item.id))) {
      line("h4", item.title + " · " + item.id);
      line("p", item.text);
    }
    const note = line("textarea", "");
    note.placeholder = "填写审核理由（必填）";
    note.maxLength = 1000;
    note.setAttribute("aria-label", "审核理由");
    for (const [decision, label] of [["approve", "通过并交付"], ["reject", "驳回"]]) {
      action(label, async () => {
        await request(path + "/review", { decision, note: note.value });
        await refresh();
      });
    }
  }
  async function refresh() {
    list.replaceChildren();
    byId("task-error").textContent = "";
    const { tasks } = await request("/api/tasks");
    if (!tasks.length) line("p", reviewer ? "暂无待审核任务。" : "暂无任务。");
    for (const task of tasks) {
      line("small", states[task.status] + " · " + new Date(task.started_at).toLocaleString());
      action(task.question, () => detail(task));
    }
  }
  trigger.onclick = () => {
    dialog.showModal();
    refresh().catch(error => { byId("task-error").textContent = error.message; });
  };
  byId("close-tasks").onclick = () => dialog.close();
  if (reviewer) trigger.click();
}
