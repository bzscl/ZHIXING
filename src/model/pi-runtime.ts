import { contentText, InMemoryCredentialStore, type AssistantMessage, type TSchema } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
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

async function createNodeSession<Params extends TSchema, Details>(
  instructions: string, tool?: ToolDefinition<Params, Details>,
  sessionManager = SessionManager.inMemory(projectRoot), keepRecentTokens?: number,
) {
  if (!model || !apiKey) throw new Error(reason ?? "模型未配置。");

  // Each workflow node gets its own session and uses only the resources supplied here.
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens },
    retry: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: projectRoot,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    noThemes: true,
    extensionFactories: [
      pi => {
        pi.on("before_agent_start", () => ({ systemPrompt: instructions }));
        if (tool) {
          pi.registerTool(tool);
          pi.on("before_provider_request", ({ payload }) => ({
            ...(payload as Record<string, unknown>),
            tool_choice: { type: "function", function: { name: tool.name } },
          }));
        }
      },
    ],
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd: projectRoot,
    agentDir,
    model,
    modelRuntime,
    thinkingLevel: "off",
    tools: tool ? [tool.name] : [],
    settingsManager,
    resourceLoader,
    sessionManager,
  });

  return session;
}

export async function runPi(instructions: string, input: unknown) {
  //创建一个对话
  const session = await createNodeSession(instructions);
  let reply: AssistantMessage | undefined;
  const unsubscribe = session.subscribe(event => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      reply = event.message;
    }
  });
  try {
    await session.prompt(JSON.stringify(input), { expandPromptTemplates: false });
    if (session.agent.state.errorMessage || !reply || reply.stopReason === "error" || reply.stopReason === "aborted") {
      throw new Error("Pi 节点没有返回有效回复。");
    }
    return contentText(reply.content, "");
  } finally {
    unsubscribe();
    session.dispose();
  }
}

export type ToolProgress = { name: string; status: "running" | "done" | "failed" };

export async function runPiTool<Params extends TSchema, Details>(
  tool: ToolDefinition<Params, Details>,
  onProgress?: (event: ToolProgress) => void,
) {
  // The caller supplies the already validated inputs through the tool's closure.
  const session = await createNodeSession("调用指定工具以完成当前步骤。", tool);
  let completed: { details: Details } | undefined;
  const unsubscribe = session.subscribe(event => {
    if (event.type === "tool_execution_start" && event.toolName === tool.name) {
      onProgress?.({ name: event.toolName, status: "running" });
    }
    if (event.type !== "tool_execution_end") return;
    if (event.toolName === tool.name) {
      onProgress?.({ name: event.toolName, status: event.isError ? "failed" : "done" });
    }
    if (event.isError) {
      session.agent.abort();
      return;
    }
    if (event.toolName === tool.name) completed = { details: event.result.details as Details };
  });
  try {
    await session.prompt(`执行 ${tool.name}。`, { expandPromptTemplates: false });
    if (!completed || session.agent.state.errorMessage) {
      throw new Error(`Pi 未能执行 ${tool.name} 工具。`);
    }
    return completed.details;
  } finally {
    unsubscribe();
    session.dispose();
  }
}

export async function compactPiConversation(sessionManager: SessionManager, keepRecentTokens: number) {
  const session = await createNodeSession("维护校园问答的会话上下文。", undefined, sessionManager, keepRecentTokens);
  try {
    await session.compact("用中文概括较早的对话。保留追问所需的事项、已知条件和未解决的问题。区分用户说法和助手曾给出的回答。");
  } finally {
    session.dispose();
  }
}
