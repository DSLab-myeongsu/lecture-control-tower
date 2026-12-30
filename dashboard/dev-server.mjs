import { createServer } from "vite";

let server;
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  process.stdin.destroy();
  await server?.close();
}

// Vite의 API를 통해 HTTP, HMR 및 파일 감시 리소스를 명시적으로 종료한다.
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => void shutdown());
if (process.env.LCT_SHUTDOWN_PIPE === "1") {
  process.stdin.once("end", () => void shutdown());
  process.stdin.resume();
}
try {
  server = await createServer();
  if (stopping) await server.close();
  else {
    await server.listen();
    if (stopping) await server.close();
    else server.printUrls();
  }
} catch (error) {
  if (!stopping) {
    console.error(error);
    process.exitCode = 1;
  }
  await shutdown();
}
