import { api } from "./workbench.js";
export function appendHarnessDetails(article, result) {
  if (!result.trace?.length) return;

  if (result.citations?.length) {
    const sources = document.createElement("p");
    sources.className = "message-sources";
    sources.textContent = "文档来源 · " + result.citations.map(item => item.pageStart ? item.title + "（第 " + item.pageStart + " 页）" : item.title).join("、");
    article.append(sources);
  }

  const details = document.createElement("details");
  details.className = "harness-details";
  const summary = document.createElement("summary");
  summary.textContent = "查看 Harness 执行轨迹" + (result.skill ? ` · ${result.skill.id} ${result.skill.version}` : "");
  details.append(summary);
  if (result.runId) {
    const button = document.createElement("button");
    const record = document.createElement("pre");
    record.hidden = true;
    button.textContent = "查看本轮记录";
    button.onclick = async () => {
      if (!record.hidden) {
        record.hidden = true;
        button.textContent = "查看本轮记录";
        return;
      }
      button.disabled = true;
      try {
        const response = await api("/api/runs/" + encodeURIComponent(result.runId));
        record.textContent = response.ok ? JSON.stringify(await response.json(), null, 2) : "记录不可用。";
      } catch {
        record.textContent = "暂时无法读取记录。";
      } finally {
        record.hidden = false;
        button.textContent = "收起本轮记录";
        button.disabled = false;
      }
    };
    details.append(button, record);
  }
  for (const step of result.trace) {
    const heading = document.createElement("p");
    heading.className = "harness-step";
    const attempt = step.attempt > 1 ? `重跑 ${step.attempt - 1}` : "初次执行";
    heading.textContent = `${attempt} · ${step.name} · ${step.durationMs} ms`;
    details.append(heading);
    if (step.output == null) continue;
    const output = document.createElement("pre");
    output.textContent = JSON.stringify(step.output, null, 2);
    details.append(output);
  }
  article.append(details);
}
