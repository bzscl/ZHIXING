import type { RunModel } from "../model/model-output.ts";
import type { RetrievePolicies } from "../retrieval/retrieval-types.ts";
import { retrieveWithPi } from "../retrieval/pi-retrieval.ts";
import { loadSkillWorkflow } from "../skills/skill-loader.ts";
import type { SkillWorkflow } from "../skills/skill-schema.ts";
import { createWorkflowNodes } from "./workflow-nodes.ts";
import type { ChatMessage, Citation, Correction, TraceStep, WorkflowProgress } from "./workflow-types.ts";

const MAX_RETRIES = 3;

type HarnessOptions = {
  skill?: SkillWorkflow;
  retrieve?: RetrievePolicies;
  onStep?: (step: TraceStep) => void;
  onProgress?: (event: WorkflowProgress) => void;
};

export async function runHarness(question: string, history: ChatMessage[], runModel: RunModel, options: HarnessOptions = {}) {
  //创建参数
  const { skill = loadSkillWorkflow(), retrieve: search = retrieveWithPi, onStep, onProgress } = options;
  //记录回答轨迹
  const trace: TraceStep[] = [];
  let retries = 0;
  const retrieve: RetrievePolicies = (query, department, topK) => search(query, department, topK,
    onProgress && (event => onProgress({ type: "tool", attempt: retries + 1, ...event })));
  //
  async function step<T>(name: string, execute: () => T | Promise<T>) {
    onProgress?.({ type: "node", name, attempt: retries + 1 });
    const started = performance.now();
    const output = await execute();
    const entry = { name, attempt: retries + 1, durationMs: Math.round(performance.now() - started), output };
    trace.push(entry);
    onStep?.(entry);
    return output;
  }
  //调用 createWorkflowNodes(...)，拿到 identify、`rewriteQuery` 等函数。
  const { identify, rewriteQuery, retrieveEvidence, generate, verifyAnswer, diagnose } =
    createWorkflowNodes({ question, history, runModel, retrieve, skill, step });
  //开始真正跑问答
  let intent = await identify();
  let rewrite = await rewriteQuery(intent);
  let retrieval = await retrieveEvidence(intent, rewrite);
  let answer = await generate(intent, retrieval);
  let verify = await verifyAnswer(intent, retrieval, answer);

  while (!verify.passed) {
    const diagnosis = await diagnose({
      question, intent, rewrite, answer, verify,
      evidence: retrieval.evidence, catalog: retrieval.catalog,
    }, retries < MAX_RETRIES);

    if (!diagnosis.restartFrom) {
      return {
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
      retrieval = await retrieveEvidence(intent, rewrite);
    }
    answer = await generate(intent, retrieval, correction);
    verify = await verifyAnswer(intent, retrieval, answer);
  }

  const citations: Citation[] = retrieval.evidence
    .filter(doc => answer.citationIds.includes(doc.id))
    .map(({ id, title, source, pageStart }) => ({ id, title, source, pageStart }));
  return { reply: answer.text, citations, trace };
}
