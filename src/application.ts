import { Context } from "cordis";
import { createChatService } from "./chat/chat-service.ts";
import { readLimits } from "./execution/control.ts";
import { createRequestHandler } from "./http/request-handler.ts";
import { createAccess } from "./identity/access.ts";
import type { RunModel } from "./model/model-output.ts";
import { runPi, modelStatus } from "./model/pi-runtime.ts";
import { retrievePolicies } from "./retrieval/rag-client.ts";
import type { RetrievePolicies } from "./retrieval/retrieval-types.ts";
import { expireTasks } from "./tasks/task-store.ts";

type Capabilities = {
  model: RunModel;
  status: typeof modelStatus;
  search: RetrievePolicies;
};

declare module "cordis" {
  interface Context {
    piInference: Pick<Capabilities, "model" | "status">;
    campusSearch: { search: RetrievePolicies };
    campusTasks: ReturnType<typeof createChatService>;
  }
}

export async function createApplication(
  capabilities: Capabilities = { model: runPi, status: modelStatus, search: retrievePolicies },
  env = process.env,
) {
  const access = createAccess(env);
  const limits = readLimits(env);
  const app = new Context();
  app.plugin(function piInference(ctx) {
    ctx.set("piInference", { model: capabilities.model, status: capabilities.status });
  });
  app.plugin(function campusSearch(ctx) {
    ctx.set("campusSearch", { search: capabilities.search });
  });
  app.plugin({
    name: "campus-tasks",
    inject: ["piInference", "campusSearch", "timer"],
    apply(ctx) {
      const tasks = createChatService(ctx.piInference.status.model, ctx.piInference.model, ctx.campusSearch.search, limits);
      ctx.set("campusTasks", tasks);
      ctx.setInterval(expireTasks, 30_000);
      ctx.on("dispose", tasks.close);
    },
  });
  await app.start();
  if (!app.campusTasks) {
    await app.stop();
    throw new Error("任务服务未就绪，请检查模型与检索插件。");
  }
  return {
    handler: createRequestHandler(app.piInference.status, app.campusTasks, access),
    close: () => app.stop(),
  };
}
