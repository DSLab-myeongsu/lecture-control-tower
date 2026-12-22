import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
const testMode = process.argv.includes("--capture-test");
const unifiedMode = process.argv.includes("--unified-local");
const previewMode = testMode || unifiedMode;
const serverPort = testMode ? 3100 : 3000;
const dashboardPort = previewMode ? 5175 : 5174;
const children = [];
const local = "http://127.0.0.1:";
async function health(port) {
  try {
    const response = await fetch(local + port + "/api/health", {
      signal: AbortSignal.timeout(1500),
      redirect: "error",
    });
    const data = await response.json();
    if (
      !response.ok ||
      data.service !== "lecture-control-tower" ||
      !data.ok ||
      typeof data.runId !== "string"
    )
      throw Error();
    return data;
  } catch (error) {
    if (error.cause?.code === "ECONNREFUSED") return null;
    throw Error(port + "번에서 Lecture Control Tower를 확인하지 못했어요.");
  }
}
function stop() {
  for (const child of children)
    if (child.exitCode === null && !child.killed) child.kill();
}
async function runChild(command, args, cwd) {
  const child = spawn(command, args, {
    cwd,
    stdio: "inherit",
    windowsHide: true,
  });
  children.push(child);
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(Error("빌드 실패: " + command)),
    );
  });
}

async function ensureSeminar() {
  const sites = [
    [8004, "admin"],
    [8100, "data-intelligence"],
    [8101, "ai-agents"],
    [8102, "chatgpt"],
  ];
  async function ready() {
    const statuses = await Promise.all(
      sites.map(async ([port, role]) => {
        try {
          const res = await fetch(local + port + "/capture-test-health", {
            redirect: "error",
            signal: AbortSignal.timeout(1500),
          });
          if (!res.ok || (await res.text()) !== "lct-capture-test/" + role)
            throw Error(port + "번을 다른 프로그램이 사용 중이에요.");
          return true;
        } catch (error) {
          if (error.cause?.code === "ECONNREFUSED") return false;
          throw error;
        }
      }),
    );
    return statuses.every(Boolean);
  }
  if (await ready()) return;
  const venv = new URL(
    "./floating-client/.venv/Scripts/python.exe",
    import.meta.url,
  );
  const python =
    process.env.LCT_PYTHON ||
    (existsSync(venv)
      ? fileURLToPath(venv)
      : process.platform === "win32"
        ? "python"
        : "python3");
  const legacyDatabase = new URL(
    "./ai_seminar/data/capture-test.sqlite3",
    import.meta.url,
  );
  const surveyArgs = ["-X", "utf8", "app.py", "--capture-test"];
  if (existsSync(legacyDatabase))
    surveyArgs.push("--db", fileURLToPath(legacyDatabase));
  const child = spawn(python, surveyArgs, {
    cwd: new URL("./lecture-survey/", import.meta.url),
    stdio: "inherit",
    windowsHide: true,
  });
  children.push(child);
  let failed;
  child.once("error", (error) => {
    failed = error;
  });
  for (let i = 0; i < 40 && child.exitCode === null && !failed; i++) {
    await delay(250);
    if (await ready()) return;
  }
  throw (
    failed ||
    Error(
      "설문 테스트 서버를 시작하지 못했어요. Python 3.10 이상을 확인해 주세요.",
    )
  );
}
async function ensure(port, cwd, args, env = process.env) {
  if (await health(port)) return;
  const child = spawn(process.execPath, args, {
    cwd: new URL("./" + cwd + "/", import.meta.url),
    stdio: "inherit",
    env,
  });
  children.push(child);
  for (let i = 0; i < 40 && child.exitCode === null; i++) {
    await delay(250);
    if (await health(port)) return;
  }
  throw Error(cwd + " 실행 실패. 의존성과 server/.env를 확인해 주세요.");
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  // The two preview modes share 5175. An existing dashboard may proxy a different API.
  const existingDashboard = await health(dashboardPort);
  if (existingDashboard) {
    const expected = await health(serverPort);
    if (existingDashboard.runId !== expected?.runId)
      throw Error(
        `${dashboardPort}번 대시보드가 다른 서버에 연결돼 있어요. 기존 대시보드를 종료한 뒤 ${serverPort}번 환경을 시작해 주세요.`,
      );
  }
  if (previewMode) {
    if (!existingDashboard) {
      const cwd = new URL("./dashboard/", import.meta.url);
      await runChild(
        process.execPath,
        ["node_modules/vite/bin/vite.js", "build"],
        cwd,
      );
    }
    await ensureSeminar();
  }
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
  } else if (unifiedMode) {
    await ensure(
      serverPort,
      "server",
      [
        "--use-system-ca",
        "--env-file-if-exists=.env",
        "src/index.js",
        "--unified-local",
      ],
      {
        ...process.env,
        PORT: String(serverPort),
        HOST: "127.0.0.1",
        TUNNEL_PORT: "0",
        DASHBOARD_TUNNEL_PORT: "0",
        TLS_CERT_FILE: "",
        TLS_KEY_FILE: "",
        RESET_SEAT_LAYOUT: "0",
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
      ...(previewMode ? ["preview"] : []),
      "--host",
      "127.0.0.1",
      "--port",
      String(dashboardPort),
      "--strictPort",
    ],
    previewMode
      ? { ...process.env, LCT_SERVER_URL: local + serverPort }
      : process.env,
  );
  console.log("조교·강사 대시보드  " + local + dashboardPort + "/");
  if (previewMode)
    console.log("설문·평가 관리  " + local + dashboardPort + "/#seminar-admin");
  if (children.length)
    console.log("이 창에서 시작한 프로세스는 Ctrl+C로 종료해요.");
} catch (error) {
  stop();
  console.error(error.message);
  process.exitCode = 1;
}
