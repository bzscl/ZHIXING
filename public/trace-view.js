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
    const link = document.createElement("a");
    link.href = "/api/runs/" + encodeURIComponent(result.runId);
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "查看本轮记录";
    details.append(link);
  }
  for (const step of result.trace) {
    const heading = document.createElement("p");
    heading.className = "harness-step";
    const attempt = step.attempt > 1 ? `重跑 ${step.attempt - 1}` : "初次执行";
    heading.textContent = `${attempt} · ${step.name} · ${step.durationMs} ms`;
    const output = document.createElement("pre");
    output.textContent = JSON.stringify(step.output, null, 2);
    details.append(heading, output);
  }
  article.append(details);
}
