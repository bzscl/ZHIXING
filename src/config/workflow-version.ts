import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { projectPath } from "./project-paths.ts";

// Online traces and offline evaluations must identify the same executable workflow.
function fingerprintWorkflow() {
  const digest = createHash("sha256");
  for (const directory of ["execution", "model", "retrieval", "skills", "workflow"]) {
    const root = projectPath("src", directory);
    const files = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith(".ts"))
      .map(entry => entry.name).sort();
    for (const file of files) {
      digest.update(directory + "/" + file + "\0");
      digest.update(readFileSync(projectPath("src", directory, file)));
      digest.update("\0");
    }
  }
  return digest.digest("hex");
}

export const workflowVersion = fingerprintWorkflow();
