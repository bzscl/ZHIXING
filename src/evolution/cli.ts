import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { modelStatus, runPi } from "../model/pi-runtime.ts";
import { adapt } from "./adapt.ts";
import { monitor } from "./monitor.ts";
import { baselineDirectory, compareEvaluation, readEvaluation } from "./quality-gate.ts";
import { reflectFeedback } from "./reflect.ts";
import { activeSkill, deploy, feedbackStatus, listCandidates, loadCandidate, rollback } from "./release-store.ts";
import { hash } from "./content-hash.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    limit: { type: "string", default: "10" },
    jobs: { type: "string", default: "4" },
    rollback: { type: "boolean", default: false },
  },
});
const [command = "status", argument] = positionals;
const limit = Number(values.limit);
const jobs = Number(values.jobs);
const print = (result: unknown) => console.log(JSON.stringify(result, null, 2));
const requireModel = () => {
  if (modelStatus.reason) throw new Error(modelStatus.reason);
};

try {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(jobs) || jobs < 1 || jobs > 8) {
    throw new Error("--limit 使用 1 至 50，--jobs 使用 1 至 8。");
  }
  switch (command) {
    case "status":
      print({ baseline: join(baselineDirectory, "summary.json"), ...feedbackStatus() });
      break;
    case "reflect":
      requireModel();
      print(await reflectFeedback(runPi, limit));
      break;
    case "adapt":
      requireModel();
      print(await adapt(argument, runPi, jobs));
      break;
    case "deploy":
      print(deploy(argument));
      break;
    case "show":
      print(loadCandidate(argument));
      break;
    case "monitor":
      print(monitor(modelStatus.model, values.rollback));
      break;
    case "rollback": {
      const current = activeSkill();
      if (current.release === null) throw new Error("当前为基础版本。");
      print(rollback(current.release, { reason: argument || "手动回滚" }));
      break;
    }
    case "compare":
      if (!argument) throw new Error("compare 需要评测结果目录。");
      print(compareEvaluation(readEvaluation(baselineDirectory), readEvaluation(resolve(argument))));
      break;
    case "cycle": {
      requireModel();
      const health = monitor(modelStatus.model, true);
      print({ monitor: health });
      if ("rolledBack" in health) break;
      const reflections = await reflectFeedback(runPi, limit);
      print({ reflect: reflections });
      const { skill } = activeSkill();
      const candidate = listCandidates().find(item =>
        !item.deployed && item.report?.passed !== false && hash(item.parent) === hash(skill));
      if (!candidate) break;
      const gate = candidate.report ?? await adapt(candidate.id, runPi, jobs);
      print({ adapt: gate });
      if (gate.passed) print({ deploy: deploy(candidate.id) });
      break;
    }
    default:
      throw new Error("命令为 status、reflect、show、adapt、deploy、monitor、rollback、compare 或 cycle。");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
