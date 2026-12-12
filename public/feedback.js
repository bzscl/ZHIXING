import { api } from "./workbench.js";
async function submitFeedback(runId, feedback) {
  const response = await api("/api/feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ runId, ...feedback }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "反馈提交失败。");
  return data;
}

export function appendFeedback(article, result) {
  if (!result.runId) return;
  const runId = result.runId;
  article.dataset.runId = runId;
  const actions = document.createElement("div");
  actions.className = "feedback-actions";
  const status = document.createElement("p");
  status.className = "feedback-status";
  status.setAttribute("role", "status");

  function button(label) {
    const element = document.createElement("button");
    element.type = "button";
    element.textContent = label;
    actions.append(element);
    return element;
  }

  const like = button("点赞");
  const dislike = button("点踩");
  const copy = button("复制");
  const correct = button("纠错");
  correct.setAttribute("aria-expanded", "false");

  function showRating(rating) {
    like.setAttribute("aria-pressed", String(rating === "like"));
    dislike.setAttribute("aria-pressed", String(rating === "dislike"));
  }

  async function rate(type) {
    like.disabled = dislike.disabled = true;
    try {
      const receipt = await submitFeedback(runId, { type });
      showRating(receipt.rating);
      status.textContent = "反馈已记录";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      like.disabled = dislike.disabled = false;
    }
  }

  showRating(result.rating);
  like.addEventListener("click", () => void rate("like"));
  dislike.addEventListener("click", () => void rate("dislike"));
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(article.querySelector(".message-text").textContent);
    } catch {
      status.textContent = "复制失败，可以手动选中答案复制。";
      return;
    }
    try {
      await submitFeedback(runId, { type: "copy", source: "button" });
      status.textContent = "已复制";
    } catch {
      status.textContent = "已复制，反馈暂未保存。";
    }
  });

  const correction = document.createElement("form");
  correction.className = "feedback-correction";
  correction.hidden = true;
  const input = document.createElement("textarea");
  input.rows = 2;
  input.maxLength = 2000;
  input.required = true;
  input.placeholder = "指出哪里错了，可附上正确说法和依据";
  input.setAttribute("aria-label", "纠错内容");
  const submit = document.createElement("button");
  submit.textContent = "提交纠错";
  correction.append(input, submit);
  correct.addEventListener("click", () => {
    correction.hidden = !correction.hidden;
    correct.setAttribute("aria-expanded", String(!correction.hidden));
    if (!correction.hidden) input.focus();
  });
  correction.addEventListener("submit", async event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    submit.disabled = true;
    try {
      await submitFeedback(runId, { type: "correction", text });
      input.value = "";
      correction.hidden = true;
      correct.setAttribute("aria-expanded", "false");
      status.textContent = "纠错已记录";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });

  article.append(actions, correction, status);
}

document.addEventListener("copy", () => {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed) return;
  const anchor = selection.anchorNode;
  const start = anchor?.nodeType === Node.ELEMENT_NODE ? anchor : anchor?.parentElement;
  const answer = start?.closest(".message.assistant .message-text");
  if (!answer?.contains(selection.focusNode)) return;
  const runId = answer.closest("article").dataset.runId;
  if (runId) {
    submitFeedback(runId, { type: "copy", source: "selection" }).catch(() => {
      answer.closest("article").querySelector(".feedback-status").textContent = "复制反馈暂未保存。";
    });
  }
});
