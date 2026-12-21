import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
const testMode = process.argv.includes("--capture-test");
const serverPort = testMode ? 3100 : 3000;
const dashboardPort = testMode ? 5175 : 5174;
const children = [];
const local = "http://127.0.0.1:";
async function healthy(port) {
  try {
    const response = await fetch(local + port + "/api/health", {
      signal: AbortSignal.timeout(1500),
      redirect: "error",
    });
    const data = await response.json();
    if (data.service !== "lecture-control-tower" || !data.ok) throw Error();
    return true;
  } catch (error) {
    if (error.cause?.code === "ECONNREFUSED") return false;
    throw Error(port + "번에서 Lecture Control Tower를 확인하지 못했어요.");
  }
}
function stop() {
  for (const child of children)
    if (child.exitCode === null && !child.killed) child.kill();
}
async function ensure(port, cwd, args, env = process.env) {
  if (await healthy(port)) return;
  const child = spawn(process.execPath, args, {
    cwd: new URL("./" + cwd + "/", import.meta.url),
    stdio: "inherit",
    env,
  });
  children.push(child);
  for (let i = 0; i < 40 && child.exitCode === null; i++) {
    await delay(250);
    if (await healthy(port)) return;
  }
  throw Error(cwd + " 실행 실패. 의존성과 server/.env를 확인해 주세요.");
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  if (testMode) {
    const folder = new URL("./server/data/capture-test/", import.meta.url);
    mkdirSync(folder, { recursive: true });
    const path = (name) => fileURLToPath(new URL(name, folder));
    await ensure(
      serverPort,
      "server",
      ["--use-system-ca", "src/index.js", "--capture-test"],
      {
        ...process.env,
        PORT: String(serverPort),
        HOST: "127.0.0.1",
        TUNNEL_PORT: "0",
        DASHBOARD_TUNNEL_PORT: "0",
        TLS_CERT_FILE: "",
        TLS_KEY_FILE: "",
        ANALYSIS_SETTINGS_FILE: path("analysis-settings.json"),
        LAYOUT_FILE: path("seat-layout.json"),
        HISTORY_FILE: path("help-requests.json"),
        ACTIVITY_LOG_FILE: path("activity-logs.json"),
        TELEMETRY_ROOT: path("student-telemetry"),
      },
    );
  } else {
    await ensure(serverPort, "server", [
      "--env-file-if-exists=.env",
      "src/index.js",
    ]);
  }
  await ensure(
    dashboardPort,
    "dashboard",
    [
      "node_modules/vite/bin/vite.js",
      ...(testMode ? ["preview"] : []),
      "--host",
      "127.0.0.1",
      "--port",
      String(dashboardPort),
      "--strictPort",
    ],
    testMode
      ? { ...process.env, LCT_SERVER_URL: local + serverPort }
      : process.env,
  );
  console.log("조교·강사 대시보드  " + local + dashboardPort + "/");
  if (children.length)
    console.log("이 창에서 시작한 프로세스는 Ctrl+C로 종료해요.");
} catch (error) {
  stop();
  console.error(error.message);
  process.exitCode = 1;
}
