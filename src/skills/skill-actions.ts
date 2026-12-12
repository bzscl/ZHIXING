import type { Department } from "../retrieval/retrieval-types.ts";
import { matchesTerms, normalizeText, type SkillWorkflow } from "./skill-schema.ts";

export function expandQuery(
  skill: SkillWorkflow, question: string, query: string, department: Department,
) {
  const input = normalizeText(question + "\n" + query);
  const normalizedQuery = normalizeText(query);
  const addedTerms = new Set<string>();
  const appliedRules: string[] = [];

  for (const rule of skill.rewrite.expansions) {
    if (rule.department !== "all" && rule.department !== department) continue;
    if (!rule.matchAny.some(term => input.includes(normalizeText(term)))) continue;

    const additions = rule.addTerms.filter(term => !normalizedQuery.includes(normalizeText(term)));
    if (!additions.length) continue;
    appliedRules.push(rule.id);
    for (const term of additions) addedTerms.add(term);
  }

  return { originalQuery: query, query: [query, ...addedTerms].join(" "), appliedRules, addedTerms: [...addedTerms] };
}

export function routeWithHook(skill: SkillWorkflow, question: string, kind: "policy" | "chat", department: Department) {
  return skill.hooks?.findLast(hook => hook.from === (kind === "chat" ? "chat" : department)
    && matchesTerms(question, hook.matchAll));
}

export function matchAnswerRules(skill: SkillWorkflow, question: string, department: Department) {
  return (skill.answer.rules ?? []).filter(rule =>
    (rule.department === "all" || rule.department === department) && matchesTerms(question, rule.matchAll));
}
