import type { ToolProgress } from "../model/pi-runtime.ts";

export const departments = ["academic", "finance", "student", "graduate"] as const;
export type Department = typeof departments[number] | "all";

type CatalogItem = { title: string; department: Department; source: string };
type Evidence = CatalogItem & {
  id: string;
  text: string;
  score: number;
  pageStart: number | null;
  pageEnd: number | null;
  headings: string[];
};
export type Retrieval = { indexed: boolean; indexRevision?: string; evidence: Evidence[]; catalog: CatalogItem[] };

export type RetrievePolicies = (
  query: string, department: Department, topK: number, onProgress?: (event: ToolProgress) => void,
) => Promise<Retrieval>;
