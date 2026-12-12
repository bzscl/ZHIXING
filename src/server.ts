import { createServer } from "node:http";
import { createApplication } from "./application.ts";

const application = await createApplication();
const server = createServer(application.handler);
server.requestTimeout = 30_000;
server.headersTimeout = 10_000;
server.listen(Number(process.env.PORT || 3000), "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address === "object") console.log("Pi Chat · http://127.0.0.1:" + address.port);
});

async function shutdown() {
  server.close();
  await application.close();
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
