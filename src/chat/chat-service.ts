import { workflowVersion } from "../config/workflow-version.ts";
import { activeSkill } from "../evolution/release-store.ts";
import { createControl, ExecutionStopped, readLimits, type ExecutionControl } from "../execution/control.ts";
import { ConversationBusy, finishRun, loadConversation, recordStep, startRun, visibleTrace } from "../feedback/observation-store.ts";
import type { Principal } from "../identity/access.ts";
import type { RunModel } from "../model/model-output.ts";
import { KnowledgeError } from "../retrieval/rag-client.ts";
import type { RetrievePolicies } from "../retrieval/retrieval-types.ts";
import { expireTasks, reviewedQuery, saveContext } from "../tasks/task-store.ts";
import { runHarness } from "../workflow/run-harness.ts";
import type { WorkflowProgress } from "../workflow/workflow-types.ts";
import { prepareConversation } from "./pi-conversation.ts";

type Request = {
  actor: Principal; conversationId: string; question: string;
  signal: AbortSignal; onProgress?: (event: WorkflowProgress) => void;
};

export function createChatService(model: string, runModel: RunModel, retrieve?: RetrievePolicies, limits = readLimits()) {
  const running = new Map<string, ExecutionControl>();
  expireTasks();
  async function answer({ actor, conversationId, question, signal, onProgress }: Request) {
    if (actor.role !== "member") return { status: 403, data: { error: "当前身份无权发起问答。" } };
    if (running.size >= limits.maxConcurrent) return { status: 429, data: { error: "执行队列已满，请稍后重试。" } };
    const { skill } = activeSkill();
    const history = loadConversation(conversationId, false, actor);
    let runId: string;
    try {
      runId = startRun({
        actor, conversationId, question, model, skill, workflowVersion, history: [],
        parentRunId: history.at(-1)?.runId, deadline: Date.now() + limits.timeoutMs,
      });
    } catch (error) {
      if (error instanceof ConversationBusy) return { status: 409, data: { error: "上一轮仍在执行或等待审核。" } };
      throw error;
    }
    const control = createControl(limits);
    running.set(runId, control);
    signal.addEventListener("abort", control.cancel, { once: true });
    try {
      if (signal.aborted) control.cancel();
      control.signal.throwIfAborted();
      onProgress?.({ type: "task", runId, conversationId });
      const sessionKey = actor.project === "local" ? conversationId : JSON.stringify([actor.project, actor.subject, conversationId]);
      const { context, remember } = await prepareConversation(sessionKey, history, model, control);
      control.signal.throwIfAborted();
      saveContext(runId, context);
      const { trace, kind, ...outcome } = await runHarness(question, context, runModel, {
        skill, retrieve, control, onProgress, reviewedQuery: reviewedQuery(actor, question),
        onStep: step => recordStep(runId, step),
      });
      control.signal.throwIfAborted();
      const delivered = actor.project !== "local" && outcome.diagnosis
        ? { reply: outcome.reply, citations: [], diagnosis: { category: outcome.diagnosis.category } }
        : outcome;
      const scope = { conversationId, runId, modelCalls: control.modelCalls };
      if (actor.project !== "local" && kind === "policy" && !outcome.diagnosis) {
        finishRun(runId, outcome, control.modelCalls, "pending_review");
        return { status: 202, data: { ...scope, status: "pending_review" } };
      }
      finishRun(runId, delivered, control.modelCalls);
      remember(question, outcome.reply);
      return {
        status: 200,
        data: { ...scope, rating: null, skill: { id: skill.id, version: skill.version },
          trace: visibleTrace(actor, trace), ...delivered },
      };
    } catch (error) {
      const stop = control.signal.reason;
      const stopped = stop instanceof ExecutionStopped;
      const unavailable = error instanceof KnowledgeError;
      const message = stopped ? stop.message : unavailable ? error.message : "问答节点执行失败，请重试。";
      finishRun(runId, { error: message }, control.modelCalls, stopped ? stop.status : undefined);
      const status = stopped ? (stop.status === "timed_out" ? 504 : 409) : unavailable ? 503 : 502;
      return { status, data: { error: message, runId } };
    } finally {
      signal.removeEventListener("abort", control.cancel);
      running.delete(runId);
      control.dispose();
    }
  }
  return {
    answer,
    cancel(runId: string) {
      const control = running.get(runId);
      if (!control || control.signal.aborted) return false;
      control.cancel();
      return true;
    },
    close() { for (const task of running.values()) task.cancel(); },
  };
}
