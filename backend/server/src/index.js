import { fileURLToPath, pathToFileURL } from "node:url";
import { createLectureServer } from "./app.js";
import { loadServerConfig } from "./config.js";
import { consoleLogSink } from "./logging/runtimeLogger.js";

export { createLectureServer } from "./app.js";

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { host, port, ...options } = loadServerConfig();
  const launchToken = process.env.LCT_DEV_LAUNCH_TOKEN;
  const server = createLectureServer({
    developmentLaunch: launchToken
      ? async (identity) => {
          const { openDevelopmentWorkspace } =
            await import("../../../scripts/dev-workspace.mjs");
          await openDevelopmentWorkspace({
            projectRoot: fileURLToPath(new URL("../../../", import.meta.url)),
            connectionIdentity: identity,
          });
        }
      : null,
    developmentLaunchToken: launchToken,
    ...options,
    logger: consoleLogSink,
    localCallArchive: true,
    surveyEnabled: true,
  });
  let stopping = false;
  function shutdown() {
    if (stopping) return;
    stopping = true;
    server.closeEventStreams();
    server.close();
    server.closeAllConnections();
  }
  server.on("error", (error) => {
    console.error(`HTTP listener failed: ${error.code ?? error.message}`);
    process.exitCode = 1;
    shutdown();
  });
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  console.log(`Lecture: ${options.lectureName}`);
  server.listen(port, host);
}
