import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { runPiTool } from "../model/pi-runtime.ts";
import { retrievePolicies } from "./rag-client.ts";
import type { Retrieval, RetrievePolicies } from "./retrieval-types.ts";

export function createPiRetriever(retrieve: RetrievePolicies): RetrievePolicies {
  return async (query, department, topK, onProgress) => {
    let search: Promise<Retrieval> | undefined;
    let searchFailure: { error: unknown } | undefined;
    const tool = defineTool({
      name: "search_campus_policy",
      label: "检索校园制度",
      description: "使用当前问答流程已经准备好的查询和部门，检索校园制度原文。",
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute() {
        search ??= Promise.resolve().then(() => retrieve(query, department, topK));
        try {
          const result = await search;
          return {
            details: result,
            content: [{ type: "text", text: "校园制度检索完成。" }],
            terminate: true,
          };
        } catch (error) {
          searchFailure = { error };
          throw error;
        }
      },
    });
    try {
      return await runPiTool(tool, onProgress);
    } catch (error) {
      throw searchFailure ? searchFailure.error : error;
    }
  };
}

export const retrieveWithPi = createPiRetriever(retrievePolicies);
