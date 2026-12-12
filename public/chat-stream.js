export async function readChatStream(response, onProgress) {
  if (!response.body) throw new Error("服务器未返回问答进度。");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let separator = buffer.indexOf("\n\n");
      while (separator !== -1) {
        const frame = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        if (frame.startsWith("data: ")) {
          const packet = JSON.parse(frame.slice("data: ".length));
          if (packet.type === "result") return packet.data;
          if (packet.type === "error") throw new Error(packet.data.error);
          onProgress(packet);
        }
        separator = buffer.indexOf("\n\n");
      }
    }
    throw new Error("连接提前结束，未收到最终回答。");
  } finally {
    reader.releaseLock();
  }
}
