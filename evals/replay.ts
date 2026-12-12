import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { runHarness } from "../src/workflow/run-harness.ts";
import type { TraceStep } from "../src/workflow/workflow-types.ts";
import { modelStatus, runPi } from "../src/model/pi-runtime.ts";
import { loadSkillWorkflow } from "../src/skills/skill-loader.ts";
import { validateSkillWorkflow } from "../src/skills/skill-schema.ts";

const [input, target, skillVersion, jobs, skillFile] = process.argv.slice(2);
if (modelStatus.reason) throw new Error(modelStatus.reason);
const skill = skillFile ? validateSkillWorkflow(JSON.parse(readFileSync(skillFile, "utf8"))) : loadSkillWorkflow(skillVersion);
const samples: { id: string; user_input: string }[] = JSON.parse(readFileSync(input, "utf8"));
writeFileSync(target, "", { flag: "wx" });

async function replay(sample: typeof samples[number]) {
  const trace: TraceStep[] = [];
  const result = {
    id: sample.id,
    model: modelStatus.model,
    skill: skill.version,
    trace,
  };
  try {
    const output = await runHarness(sample.user_input, [], runPi, {
      skill,
      onStep: step => trace.push(step),
    });
    return {
      ...result,
      run_status: "ok",
      response: output.reply,
      citations: output.citations,
      diagnosis: output.diagnosis ?? null,
    };
  } catch (error) {
    return { ...result, run_status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

let next = 0;
await Promise.all(Array.from({ length: Number(jobs) }, async () => {
  while (next < samples.length) {
    const sample = samples[next++];
    const record = await replay(sample);
    appendFileSync(target, JSON.stringify(record) + "\n", "utf8");
    console.log(sample.id, record.run_status);
  }
}));
