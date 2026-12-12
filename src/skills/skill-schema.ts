import { departments, type Department } from "../retrieval/retrieval-types.ts";

type Expansion = { id: string; department: Department; matchAny: string[]; addTerms: string[] };
export type RoutingHook = { id: string; from: Department | "chat"; department: Department; matchAll: string[] };
export const answerInstructions = {
  evidence_only: "只回答用户问到的字段。对缺少证据的字段说明缺口，勿用其他条款推断。",
  preserve_conditions: "保留适用人群、时限、数值、单位和例外条件，逐项与引用条款对照。",
  cite_each_claim: "每项制度结论都要选用能直接支持该结论的证据。删去无直接证据的补充说法。",
} as const;
export type AnswerRule = {
  id: string; department: Department; matchAll: string[]; mode: keyof typeof answerInstructions;
};

export type SkillWorkflow = {
  id: "campus-policy";
  version: string;
  rewrite: { expansions: Expansion[] };
  retrieval: { topK: number };
  answer: { sections: string[]; rules?: AnswerRule[] };
  verify: { minimumCitations: number; criteria: string[] };
  hooks?: RoutingHook[];
};

export function isDepartment(value: unknown): value is Department {
  return value === "all" || departments.some(department => department === value);
}

export function normalizeText(text: string) {
  return text.normalize("NFKC").toLowerCase();
}

export function matchesTerms(text: string, terms: string[]) {
  const input = normalizeText(text);
  return terms.every(term => input.includes(normalizeText(term)));
}

export function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string" && item.trim());
}

export function isScopedTerms(value: unknown): value is string[] {
  return isTextList(value) && value.length >= 1 && value.length <= 5
    && value.every(term => term.trim().length >= 2 && term.length <= 60 && !/[\r\n]/.test(term));
}

export function validateSkillWorkflow(value: unknown): SkillWorkflow {
  const skill = value as SkillWorkflow;
  const topK = skill?.retrieval?.topK;
  const minimum = skill?.verify?.minimumCitations;
  if (skill?.id !== "campus-policy" || typeof skill.version !== "string"
      || !/^(v[1-9]\d*|e-[0-9a-f]{16})$/.test(skill.version)
      || !Number.isInteger(topK) || topK < 1 || topK > 12
      || !Number.isInteger(minimum) || minimum < 1 || minimum > topK
      || !isTextList(skill?.answer?.sections) || !isTextList(skill?.verify?.criteria)
      || !Array.isArray(skill?.rewrite?.expansions)
      || skill.rewrite.expansions.some(rule =>
        typeof rule?.id !== "string" || !rule.id.trim()
        || !isDepartment(rule.department)
        || !isTextList(rule.matchAny) || !rule.matchAny.length
        || !isTextList(rule.addTerms) || !rule.addTerms.length)
      || (skill.hooks !== undefined && (!Array.isArray(skill.hooks) || skill.hooks.some(hook =>
        typeof hook?.id !== "string" || !hook.id.trim() || !(hook.from === "chat" || isDepartment(hook.from))
        || !isDepartment(hook.department) || !isScopedTerms(hook.matchAll))))
      || (skill.answer.rules !== undefined && (!Array.isArray(skill.answer.rules) || skill.answer.rules.some(rule =>
        typeof rule?.id !== "string" || !rule.id.trim() || !isDepartment(rule.department)
        || !isScopedTerms(rule.matchAll) || !Object.hasOwn(answerInstructions, rule.mode))))) {
    throw new Error("Skill 配置不合法。");
  }
  return skill;
}
