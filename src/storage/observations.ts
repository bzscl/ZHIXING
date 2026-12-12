import { projectPath } from "../config/project-paths.ts";
import { openDatabase } from "./sqlite.ts";

export const observations = openDatabase(process.env.OBSERVE_DB_PATH || projectPath(".local", "observe.sqlite"));
