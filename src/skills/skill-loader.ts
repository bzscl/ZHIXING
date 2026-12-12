import { readFileSync } from "node:fs";
import { projectPath } from "../config/project-paths.ts";
import { validateSkillWorkflow, type SkillWorkflow } from "./skill-schema.ts";

export function loadSkillWorkflow(version = process.env.PI_SKILL_VERSION || "v2"): SkillWorkflow {
  if (!/^v[1-9]\d*$/.test(version)) throw new Error("Skill 版本必须使用 v1、v2 等格式。");
  const file = projectPath("skills", "campus-policy", version + ".json");
  const skill = validateSkillWorkflow(JSON.parse(readFileSync(file, "utf8")));
  if (skill.version !== version) throw new Error("Skill 文件名和版本不一致。");
  return skill;
}
