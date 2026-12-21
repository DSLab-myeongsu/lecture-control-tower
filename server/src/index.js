import { pathToFileURL } from "node:url";
import { createLectureServer } from "./app.js";
import { loadServerConfig } from "./config.js";
import { consoleLogSink } from "./logging/runtimeLogger.js";
import { createCaptureTestAnalyzer } from "./services/captureTestAnalyzer.js";

export { createLectureServer } from "./app.js";

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { host, port, tlsPort, tunnelPort, dashboardTunnelPort, ...options } =
    loadServerConfig();
  if (process.argv.includes("--capture-test")) {
    if (port !== 3100 || host !== "127.0.0.1")
      throw new Error("The capture test must run on 127.0.0.1:3100");
    options.errorAnalyzer = createCaptureTestAnalyzer();
  }
  if (process.argv.includes("--unified-local")) {
    if (port !== 3000 || host !== "127.0.0.1" || dashboardTunnelPort !== 0)
      throw new Error("Unified local mode requires 127.0.0.1:3000");
    options.localCallArchive = true;
    if (!process.env.OPENROUTER_API_KEY?.trim())
      options.errorAnalyzer = createCaptureTestAnalyzer();
  }
  const server = createLectureServer({ ...options, logger: consoleLogSink });
  const listeners = [
    server,
    server.studentTlsServer,
    server.studentTunnelServer,
    server.dashboardTunnelServer,
  ].filter(Boolean);
  let stopping = false;

  function shutdown() {
    if (stopping) return;
    stopping = true;
    server.closeEventStreams();
    for (const listener of listeners) {
      listener.close();
      listener.closeAllConnections();
    }
  }
  for (const listener of listeners) {
    listener.on("error", (error) => {
      console.error(`HTTP listener failed: ${error.code ?? error.message}`);
      process.exitCode = 1;
      shutdown();
    });
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  // 접속 코드는 실행 터미널에만 표시하고 런타임 저널에 기록하지 않는다.
  console.log(`Lecture: ${options.lectureName}`);
  console.log(`Student access code: ${options.studentAccessCode}`);
  if (options.dashboardTunnelEnabled) {
    console.log(`Dashboard access code: ${options.dashboardAccessCode}`);
  }
  server.listen(port, host);
  server.studentTlsServer?.listen(tlsPort, host);
  server.studentTunnelServer?.listen(tunnelPort, "127.0.0.1");
  server.dashboardTunnelServer?.listen(dashboardTunnelPort, "127.0.0.1");
}
