import { Agent } from "@earendil-works/pi-agent-core";
import { contentText, InMemoryCredentialStore, type AssistantMessage } from "@earendil-works/pi-ai";
import type { RunModel } from "./model-output.ts";
import type { ExecutionControl } from "../execution/control.ts";
import { policyTool } from "../retrieval/pi-retrieval.ts";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { projectPath, projectRoot } from "../config/project-paths.ts";

const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
const modelId = process.env.PI_MODEL || "deepseek-flash";
const modelRuntime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsPath: null,
});
if (apiKey) await modelRuntime.setRuntimeApiKey("deepseek", apiKey, { allowNetwork: false });

// Pi's bundled catalog still uses the earlier Flash ID.
const catalogId = modelId === "deepseek-flash" ? "deepseek-v4-flash" : modelId;
const catalogModel = modelRuntime.getModel("deepseek", catalogId);
const model = catalogModel && { ...catalogModel, id: modelId };
const reason = !apiKey ? "请在 .env 中配置 DEEPSEEK_API_KEY。"
  : !model ? "PI_MODEL 无效，请检查后端配置。" : null;

export const modelStatus = { mode: reason ? "unconfigured" : "live", model: modelId, reason };

const agentDir = projectPath(".local", "pi-agent");

// A fresh Pi transcript isolates planner, candidate generation and independent verification.
// Only the policy candidate receives a tool. Pi feeds the result back into the same loop.
export const runPi: RunModel = async (instructions, input, options = {}) => {
  if (!model || !apiKey) throw new Error(reason ?? "模型未配置。");
  const { control, search, onTool } = options;
  const signal = control?.signal;
  signal?.throwIfAborted();
  let reply: AssistantMessage | undefined;
  let failure: unknown;
  let requested = false;
  let turns = 0;
  const tool = search && policyTool(async () => {
    try {
      const result = await search();
      requested = true;
      return result;
    } catch (error) {
      failure = error;
      throw error;
    }
  });
  const agent = new Agent({
    initialState: { model, systemPrompt: instructions, tools: tool ? [tool] : [], thinkingLevel: "off" },
    streamFn: (target, context, settings) => {
      if (++turns > (tool ? 2 : 1)) throw new Error("意外的 Pi 推理轮次。");
      control?.beforeModel();
      return modelRuntime.streamSimple(target, context, { ...settings, maxTokens: 4096 });
    },
    onPayload: payload => tool && !requested
      ? { ...payload as object, tool_choice: { type: "function", function: { name: tool.name } } }
      : payload,
    prepareNextTurnWithContext: ({ context }) => requested
      ? { context: { ...context, tools: [] } } : undefined,
    toolExecution: "sequential",
    beforeToolCall: async ({ assistantMessage }) => {
      if (requested || assistantMessage.content.filter(part => part.type === "toolCall").length !== 1) {
        return { block: true, reason: "每次只允许一次授权检索。" };
      }
      return undefined;
    },
  });
  const abort = () => agent.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const unsubscribe = agent.subscribe(event => {
    if (event.type === "message_end" && event.message.role === "assistant") reply = event.message;
    if (event.type === "tool_execution_start") onTool?.({ name: event.toolName, status: "running" });
    if (event.type === "tool_execution_end") {
      onTool?.({ name: event.toolName, status: event.isError ? "failed" : "done" });
      if (event.isError) {
        failure ??= new Error("Pi 工具执行失败。");
        agent.abort();
      }
    }
  });
  try {
    await agent.prompt(JSON.stringify(input));
    if (agent.state.errorMessage || !reply || reply.stopReason !== "stop" || (tool && !requested)) {
      throw new Error("Pi 节点没有返回有效回复。");
    }
    return contentText(reply.content, "");
  } finally {
    unsubscribe();
    signal?.removeEventListener("abort", abort);
    signal?.throwIfAborted();
    if (failure) throw failure;
  }
};

export async function compactPiConversation(sessionManager: SessionManager, keepRecentTokens: number, control?: ExecutionControl) {
  if (!model || !apiKey) throw new Error(reason ?? "模型未配置。");
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens }, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: projectRoot, agentDir, settingsManager, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noContextFiles: true, noThemes: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: projectRoot, agentDir, model, modelRuntime, thinkingLevel: "off", tools: [],
    settingsManager, resourceLoader, sessionManager,
  });
  const abort = () => session.abortCompaction();
  try {
    control?.beforeModel();
    control?.signal.addEventListener("abort", abort, { once: true });
    await session.compact("用中文概括较早的对话。保留追问所需的事项、已知条件和未解决的问题。区分用户说法和助手曾给出的回答。");
  } finally {
    control?.signal.removeEventListener("abort", abort);
    session.dispose();
  }
}
