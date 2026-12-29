import { fileURLToPath, pathToFileURL } from "node:url";
import { createLectureServer } from "./app.js";
import { loadServerConfig } from "./config.js";
import { createConsoleLogger } from "../../shared/console-logger.mjs";
import { createConsoleLogSink } from "./logging/runtimeLogger.js";
import { writeLocalServerRuntime } from "../../extension/vscode-extension/src/network/developmentWorkspace.js";
import { readProcessTable } from "../../extension/vscode-extension/src/network/processIdentity.js";

export { createLectureServer } from "./app.js";

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { host, port, ...options } = loadServerConfig();
  const developmentMode = process.env.NODE_ENV === "development";
  const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
  const server = createLectureServer({
    developmentLaunch: developmentMode
      ? async (identity) => {
          const { openDevelopmentWorkspace } =
            await import("../../scripts/dev-workspace.mjs");
          await openDevelopmentWorkspace({
            projectRoot,
            connectionIdentity: identity,
          });
        }
      : null,
    developmentMode,
    dashboardDevelopmentUrl: developmentMode
      ? "http://localhost:5173/dashboard/"
      : null,
    ...options,
    logger: createConsoleLogSink({ level: options.logLevel }),
    localCallArchive: true,
    surveyEnabled: true,
  });
  let cleanupRuntime;
  let forceCloseTimer;
  let stopping = false;
  function releaseRuntime() {
    cleanupRuntime?.();
    cleanupRuntime = undefined;
  }
  function shutdown() {
    if (stopping) return;
    stopping = true;
    releaseRuntime();
    server.closeEventStreams();
    server.close();
    server.closeIdleConnections?.();
    // WebSocket 종료 프레임이 프록시와 클라이언트에 전달될 짧은 유예 후 남은 연결을 정리한다.
    forceCloseTimer = setTimeout(() => {
      server.closeAllConnections();
    }, 300);
    forceCloseTimer.unref();
  }
  server.on("listening", () => {
    try {
      const processTable = readProcessTable({ fresh: true });
      cleanupRuntime = writeLocalServerRuntime(
        {
          projectRoot,
          runId: server.runId,
          developmentMode,
        },
        undefined,
        { processTable },
      );
      if (!processTable.has(process.pid))
        createConsoleLogger("Server").warn(
          "서버 프로세스 정보를 확인하지 못했습니다. VS Code 실행 창 판별이 제한됩니다.",
        );
    } catch {
      /* 홈 디렉터리 권한 제한 시에도 서버 실행은 유지한다. */
    }
  });
  server.on("close", () => {
    clearTimeout(forceCloseTimer);
    forceCloseTimer = undefined;
    releaseRuntime();
  });
  server.on("error", () => {
    // 서버 오류 이벤트는 app.js에서 동일한 로거로 기록한다.
    process.exitCode = 1;
    shutdown();
  });
  process.once("exit", releaseRuntime);
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  if (process.env.LCT_MANAGED_RUNTIME !== "1")
    createConsoleLogger("Server").info(`강의: ${options.lectureName}`);
  server.listen(port, host);
}
