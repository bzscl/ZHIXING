import { workflowVersion } from "../config/workflow-version.ts";
import { activeSkill } from "../evolution/release-store.ts";
import { finishRun, loadConversation, recordStep, startRun } from "../feedback/observation-store.ts";
import type { RunModel } from "../model/model-output.ts";
import { KnowledgeError } from "../retrieval/rag-client.ts";
import type { RetrievePolicies } from "../retrieval/retrieval-types.ts";
import { runHarness } from "../workflow/run-harness.ts";
import type { WorkflowProgress } from "../workflow/workflow-types.ts";
import { prepareConversation } from "./pi-conversation.ts";

export function createChatService(model: string, runModel: RunModel, retrieve?: RetrievePolicies) {
  const activeConversations = new Set<string>();

  return async function answerMessage(
    conversationId: string, question: string, onProgress?: (event: WorkflowProgress) => void,
  ) {
    if (activeConversations.has(conversationId)) return { kind: "busy" } as const;
    activeConversations.add(conversationId);
    try {
      //取出历史对话
      const history = loadConversation(conversationId, false);
      //由 Pi 恢复本轮使用的历史上下文，长对话可以先压缩
      const { context, remember } = await prepareConversation(conversationId, history, model);
      const { skill } = activeSkill();
      //得到本轮的回答记录,用于后续查找某一轮
      const runId = startRun({
        conversationId, parentRunId: history.at(-1)?.runId, question,
        history: context, model, workflowVersion, skill,
      });
      let result: Awaited<ReturnType<typeof runHarness>>;
      try {
        //开始跑编排任务
        result = await runHarness(question, context, runModel, {
          //额外的配置对象，用什么技能，怎么检索(rag)，记录每一步的结果
          skill, retrieve, onStep: step => recordStep(runId, step), onProgress,
        });
      } catch (error) {
        const unavailable = error instanceof KnowledgeError;
        const message = unavailable ? error.message : "问答节点执行失败，请重试。";
        finishRun(runId, { error: message });
        return { kind: "failed", unavailable, data: { error: message, runId } } as const;
      }

      const { trace, ...outcome } = result;
      //保存结果
      finishRun(runId, outcome);
      remember(question, outcome.reply);
      return {
        kind: "answered",
        data: { conversationId, runId, rating: null, skill: { id: skill.id, version: skill.version }, trace, ...outcome },
      } as const;
    } finally {
      activeConversations.delete(conversationId);  //移除忙碌标记
    }
  };
}
