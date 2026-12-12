import { waitWithSignal } from "../execution/control.ts";
import { execFile } from "node:child_process";
import { projectPath, projectRoot } from "../config/project-paths.ts";
import type { Department, Retrieval } from "./retrieval-types.ts";

export class KnowledgeError extends Error {}

const python = process.env.RAG_PYTHON || projectPath(".venv",
  process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

let previousSearch: Promise<unknown> = Promise.resolve();

function search(query: string, department: Department, topK: number, signal?: AbortSignal) {
  return new Promise<Retrieval>((resolve, reject) => {
    const child = execFile(python, ["-m", "rag.service", "search", "--department", department, "--limit", String(topK)], {
      cwd: projectRoot,
      signal,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
          /^(RAG_|HF_|PATH$|SYSTEMROOT$|TEMP$|TMP$|USERPROFILE$|HOME$|LOCALAPPDATA$|APPDATA$)/i.test(name))),
        PYTHONUTF8: "1",
      },
      windowsHide: true,
      timeout: 90_000,
      maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      if (error) {
        return reject(new KnowledgeError("RAG 检索失败，请检查 Python 环境、索引和向量库配置。"));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new KnowledgeError("RAG 返回了无效的检索结果。"));
      }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify({ query }));
  });
}

export async function retrievePolicies(query: string, department: Department, topK = 4, signal?: AbortSignal) {
  // Milvus Lite permits one process to open the local index at a time.
  const currentSearch = previousSearch.then(() => {
    signal?.throwIfAborted();
    return search(query, department, topK, signal);
  });
  previousSearch = currentSearch.catch(() => {});
  const result = await waitWithSignal(currentSearch, signal);
  if (!result || !Array.isArray(result.evidence) || !Array.isArray(result.catalog) ||
      result.evidence.length > topK || result.evidence.some(item => !item || typeof item.id !== "string" ||
        !item.id || typeof item.text !== "string" || typeof item.title !== "string" || typeof item.source !== "string")) {
    throw new KnowledgeError("RAG 证据格式错误。");
  }
  if (!result.indexed) throw new KnowledgeError("知识库尚未入库，请先运行 RAG 入库命令。");
  return result;
}
