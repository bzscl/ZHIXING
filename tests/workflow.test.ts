import assert from "node:assert/strict";
import test from "node:test";
import type { RunModel } from "../src/model/model-output.ts";
import { loadSkillWorkflow } from "../src/skills/skill-loader.ts";
import { runHarness } from "../src/workflow/run-harness.ts";

const firstAttempt = ["Intent", "Rewrite", "Retrieval", "Answer", "Verify", "Diagnose"];
const restarts = {
  intent: ["Intent", "Rewrite", "Retrieval", "Answer", "Verify"],
  retrieval: ["Rewrite", "Retrieval", "Answer", "Verify"],
  generation: ["Answer", "Verify"],
  knowledge_gap: [],
};

async function runCase(category: keyof typeof restarts, alwaysFail = false) {
  let checks = 0;
  const model: RunModel = async instructions => {
    if (instructions.startsWith("识别用户意图")) return JSON.stringify({ kind: "chat", department: "all", reason: "test" });
    if (instructions.startsWith("结合上下文")) return JSON.stringify({ query: "你好" });
    if (instructions.startsWith("回答用户原问题")) return JSON.stringify({ text: "你好！", citationIds: [] });
    if (instructions.startsWith("复核候选答案")) return JSON.stringify({ passed: ++checks > 1 && !alwaysFail, reason: "test" });
    if (instructions.startsWith("判断本次问答")) return JSON.stringify({ category, reason: "test" });
    throw new Error("Unexpected node");
  };
  return runHarness("你好", [], model, { skill: loadSkillWorkflow("v2") });
}

for (const category of Object.keys(restarts) as (keyof typeof restarts)[]) {
  test("Verify failure routes " + category, async () => {
    const { trace } = await runCase(category);
    assert.deepEqual(trace.map(step => step.name), [...firstAttempt, ...restarts[category]]);
    assert.deepEqual(trace.slice(firstAttempt.length).map(step => step.attempt), restarts[category].map(() => 2));
  });
}

test("Verify stops after three retries", async () => {
  const { trace, diagnosis } = await runCase("generation", true);
  assert.equal(diagnosis?.restartFrom, null);
  assert.deepEqual(trace.filter(step => step.name === "Verify").map(step => step.attempt), [1, 2, 3, 4]);
});
