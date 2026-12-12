import { createServer } from "node:http";
import { createChatService } from "./chat/chat-service.ts";
import { createRequestHandler } from "./http/request-handler.ts";
import { modelStatus, runPi } from "./model/pi-runtime.ts";

// 一个会话函数，之后输入会话id和问题即可调用对话，即读取这个会话的历史记录，调用skill，执行任务编排流程，保存结果并返回
const answerMessage = createChatService(modelStatus.model, runPi); 
// 启动一个http服务器,并且把会话函数的传给服务器，让其知道传给谁调用
const server = createServer(createRequestHandler(modelStatus, answerMessage));
const port = Number(process.env.PORT || 3000);

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address === "object") {
    console.log(`Pi Chat · http://127.0.0.1:${address.port} · ${modelStatus.model}`);
  }
});
