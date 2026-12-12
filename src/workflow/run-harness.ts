import type { RunModel } from "../model/model-output.ts";
import type { RetrievePolicies } from "../retrieval/retrieval-types.ts";
import { retrievePolicies } from "../retrieval/rag-client.ts";
import type { ExecutionControl } from "../execution/control.ts";
import { loadSkillWorkflow } from "../skills/skill-loader.ts";
import type { SkillWorkflow } from "../skills/skill-schema.ts";
import { createWorkflowNodes } from "./workflow-nodes.ts";
import type { ChatMessage, Citation, Correction, TraceStep, WorkflowProgress } from "./workflow-types.ts";

const MAX_RETRIES = 3;

type HarnessOptions = {
  control?: ExecutionControl;
  reviewedQuery?: string;
  skill?: SkillWorkflow;
  retrieve?: RetrievePolicies;
  onStep?: (step: TraceStep) => void;
  onProgress?: (event: WorkflowProgress) => void;
};

export async function runHarness(question: string, history: ChatMessage[], runModel: RunModel, options: HarnessOptions = {}) {
  const { skill = loadSkillWorkflow(), retrieve = retrievePolicies, onStep, onProgress, control } = options;
  const trace: TraceStep[] = [];
  let retries = 0;
  function begin(name: string) {
    control?.signal.throwIfAborted();
    const attempt = retries + 1;
    onProgress?.({ type: "node", name, attempt });
    const started = performance.now();
    return <T>(output: T) => {
      control?.signal.throwIfAborted();
      const entry = { name, attempt, durationMs: Math.round(performance.now() - started), output };
      trace.push(entry);
      onStep?.(entry);
      return output;
    };
  }
  async function step<T>(name: string, execute: () => T | Promise<T>) {
    const end = begin(name);
    return end(await execute());
  }
  const { identify, rewriteQuery, draft, verifyAnswer, diagnose } = createWorkflowNodes({
    question, history, runModel, retrieve, skill, step, begin,
    reviewedQuery: options.reviewedQuery,
    modelOptions: { control, onTool: event => onProgress?.({ type: "tool", attempt: retries + 1, ...event }) },
  });
  let intent = await identify();
  let rewrite = await rewriteQuery(intent);
  let { retrieval, answer } = await draft(intent, rewrite);
  let verify = await verifyAnswer(intent, retrieval, answer);

  while (!verify.passed) {
    const diagnosis = await diagnose({
      question, intent, rewrite, answer, verify,
      evidence: retrieval.evidence, catalog: retrieval.catalog,
    }, retries < MAX_RETRIES);

    if (!diagnosis.restartFrom) {
      return {
        kind: intent.kind,
        reply: intent.kind === "policy"
          ? "目前未能从已收录的制度中核实这个问题。可以补充具体的事项名称或所属部门。"
          : "这次回复未通过复核，可以换一种说法再问一次。",
        citations: [],
        trace,
        diagnosis,
      };
    }

    const correction: Correction = {
      diagnosis: { category: diagnosis.category, reason: diagnosis.reason },
      verifierReason: verify.reason,
      previousIntent: intent,
      previousQuery: rewrite.query,
      previousAnswer: answer.text,
    };
    retries += 1;

    if (diagnosis.restartFrom === "Intent") intent = await identify(correction);
    if (diagnosis.restartFrom !== "Answer") {
      rewrite = await rewriteQuery(intent, correction);
    }
    ({ retrieval, answer } = await draft(intent, rewrite, correction, diagnosis.restartFrom === "Answer" ? retrieval : undefined));
    verify = await verifyAnswer(intent, retrieval, answer);
  }

  const citations: Citation[] = retrieval.evidence
    .filter(doc => answer.citationIds.includes(doc.id))
    .map(({ id, title, source, pageStart }) => ({ id, title, source, pageStart }));
  return { kind: intent.kind, reply: answer.text, citations, trace };
}
