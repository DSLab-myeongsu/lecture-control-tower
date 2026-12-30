import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { projectRoot } from "./project-paths.mjs";
import { loadServerConfig } from "../server/src/config.js";
import { waitForServiceReady } from "./service-readiness.mjs";
import { startReports } from "./reports.mjs";
import { watchBuild } from "./watch-build.mjs";
import {
  refreshProcessTable,
  processIdentity,
} from "../extension/vscode-extension/src/network/processIdentity.js";
import { clearLocalServerRuntimeForLauncher } from "../extension/vscode-extension/src/network/developmentWorkspace.js";

const validatedConfigs = new WeakMap();

export function validateServerEnvironment() {
  const envPath = resolve(projectRoot, "server/.env");
  if (!existsSync(envPath))
    throw new Error("Run npm run setup first (server/.env missing).");
  const env = parseEnv(readFileSync(envPath, "utf8"));
  try {
    const config = loadServerConfig({ ...env, ...process.env });
    validatedConfigs.set(env, config);
  } catch (error) {
    throw new Error(
      `${error.message}\nEdit server/.env before starting the server.`,
    );
  }
  return env;
}

export function getLectureName(env) {
  return (
    validatedConfigs.get(env)?.lectureName ??
    loadServerConfig({ ...env, ...process.env }).lectureName
  );
}

export function checkPort(port) {
  return new Promise((resolveCheck, rejectCheck) => {
    const probe = createServer();
    probe.once("error", () =>
      rejectCheck(
        new Error(`Port ${port} unavailable; stop the existing process.`),
      ),
    );
    probe.listen(port, "127.0.0.1", () => probe.close(resolveCheck));
  });
}

export const backendArguments = () => [
  "--use-system-ca",
  "--env-file-if-exists=.env",
  "src/index.js",
];

export async function startBackend(
  processes,
  { development = false, skipPortCheck = false } = {},
) {
  if (!skipPortCheck) await checkPort(3000);
  const launcherIdentity = processIdentity(
    (await refreshProcessTable({ fresh: true })).get(process.pid),
  );
  processes.onStop(() => clearLocalServerRuntimeForLauncher(launcherIdentity));
  const startServer = () =>
    processes.startService(backendArguments(), "server", {
      label: "Server",
      shutdownPipe: true,
      restartable: development,
      env: {
        ...process.env,
        LCT_MANAGED_RUNTIME: "1",
        NODE_ENV: development ? "development" : "production",
      },
    });
  let backend = startServer();
  const runId = await waitForServiceReady("http://127.0.0.1:3000", {
    isStopping: processes.isStopping,
  });
  if (processes.isStopping()) throw new Error("Startup cancelled");
  const stopReports = startReports(
    processes.spawnManaged,
    processes.isStopping,
    {
      logFile: development
        ? null
        : resolve(projectRoot, "report/data/report-runtime.jsonl"),
    },
  );
  if (stopReports) processes.onStop(stopReports);
  if (development) {
    // 직접 관리하는 서버를 재시작해야 Windows에서도 기존 실행의 정리를 기다릴 수 있다.
    watchBuild({
      directory: "server",
      label: "Server",
      successMessage: "서버 재시작 완료 · 변경 감시",
      paths: [
        { path: "src", recursive: true },
        { path: "../shared", recursive: true },
        { path: "../extension/vscode-extension/src/network", recursive: true },
        {
          path: "../scripts",
          files: ["dev-workspace.mjs", "project-paths.mjs"],
        },
        { path: ".", files: [".env"] },
      ],
      processes,
      build: async () => {
        await backend.stopForRestart();
        if (processes.isStopping()) return;
        backend = startServer();
        await waitForServiceReady("http://127.0.0.1:3000", {
          isStopping: processes.isStopping,
        });
      },
    });
  }
  return runId;
}
