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
  const consoleLog = createConsoleLogger("Server");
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
    consoleLog.info("서버 종료 중");
    releaseRuntime();
    if (process.env.LCT_SHUTDOWN_PIPE === "1") process.stdin.destroy();
    // 진행 중인 HTTP 응답에 유예 시간을 주고 남은 연결을 정리한다.
    forceCloseTimer = setTimeout(() => {
      consoleLog.warn("HTTP 연결 종료 유예 시간 초과 · 남은 연결 정리");
      server.closeAllConnections();
    }, 2000);
    forceCloseTimer.unref();
    // 연결된 모든 학생 WebSocket에 커스텀 종료 코드(4001, SERVER_SHUTDOWN)를 전송하고
    // 정상 종료(Graceful Shutdown) 처리 후 HTTP 서버를 닫는다.
    Promise.resolve(
      server.closeEventStreams({
        studentCloseCode: 4001,
        studentCloseReason: "SERVER_SHUTDOWN",
      }),
    ).finally(() => {
      if (server.listening) server.close();
      server.closeIdleConnections?.();
    });
  }
  server.on("listening", () => {
    if (stopping) return;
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
  server.once("close", () => {
    if (server.shutdownFailed) process.exitCode = 1;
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
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (process.env.LCT_SHUTDOWN_PIPE === "1") {
    process.stdin.once("end", shutdown);
    process.stdin.resume();
  }
  if (process.env.LCT_MANAGED_RUNTIME !== "1")
    createConsoleLogger("Server").info(`강의: ${options.lectureName}`);
  server.listen(port, host);
}
