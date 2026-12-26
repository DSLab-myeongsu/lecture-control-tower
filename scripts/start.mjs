import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { loadServerConfig } from "../server/src/config.js";
import { projectRoot, resolveNpmCli } from "./project-paths.mjs";
import { installDevelopmentExtension } from "./dev-extension.mjs";
import { prepareDevelopmentExtension } from "./prepare-dev-extension.mjs";
import { chromeBuildEnvironment } from "./chrome-build.mjs";
import { startReports } from "./reports.mjs";

const require = createRequire(import.meta.url);
const crossSpawn = require("cross-spawn");

const isWindows = process.platform === "win32";
const isDevelopment = process.argv.includes("--dev");
const childProcesses = new Set();
const serverUrl = "http://localhost:3000";

let isStopping = false;

// 실행 중인 자식 프로세스 종료
function shutdown(exitCode = 0) {
  if (isStopping) return;

  isStopping = true;

  for (const childProcess of [...childProcesses].reverse()) {
    if (
      !childProcess.pid ||
      childProcess.exitCode !== null ||
      childProcess.signalCode !== null
    )
      continue;

    if (isWindows) {
      const result = spawnSync(
        "taskkill.exe",
        ["/pid", String(childProcess.pid), "/t", "/f"],
        { stdio: "ignore" },
      );
      // 종료 신호로 이미 사라진 프로세스는 정상 종료로 처리한다.
      if (!result.error && result.status === 128) {
        try {
          process.kill(childProcess.pid, 0);
        } catch (error) {
          if (error.code === "ESRCH") continue;
        }
      }
      if (result.error || result.status !== 0) {
        console.error(
          `Process ${childProcess.pid}: taskkill failed (${result.error?.message ?? result.status})`,
        );
        childProcess.kill();
      }
    } else {
      try {
        process.kill(-childProcess.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") console.error(error.message);
      }
    }
  }

  process.exitCode = exitCode;

  // 정상 종료에 응답하지 않는 프로세스 그룹도 제한 시간 후 정리한다.
  if (!isWindows && childProcesses.size > 0) {
    const shutdownTimer = setTimeout(() => {
      for (const childProcess of childProcesses) {
        if (!childProcess.pid) continue;
        try {
          process.kill(-childProcess.pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") console.error(error.message);
        }
      }
    }, 2000);
    shutdownTimer.unref();
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => shutdown());
}

// 종료 시 함께 정리할 자식 프로세스를 등록한다.
function spawnManaged(
  args,
  directory,
  env,
  executable = process.execPath,
  stdio = "inherit",
  detached = true,
) {
  if (isStopping) throw new Error("Startup cancelled");

  const childProcess = spawn(executable, args, {
    cwd: resolve(projectRoot, directory),
    stdio,
    // Windows의 일회성 명령은 부모 콘솔을 유지한다.
    detached: detached && !isWindows,
    windowsHide: true,
    env,
  });
  childProcesses.add(childProcess);
  childProcess.once("close", () => childProcesses.delete(childProcess));
  return childProcess;
}

// 빌드처럼 완료를 기다리는 명령은 실패를 호출자에게 전달한다.
function runCommand(args, directory, env) {
  return new Promise((resolvePromise, reject) => {
    const childProcess = spawnManaged(
      args,
      directory,
      env,
      process.execPath,
      "inherit",
      !isWindows,
    );
    childProcess.once("error", reject);
    childProcess.once("close", (exitCode, signal) => {
      if (exitCode === 0) resolvePromise();
      else
        reject(
          new Error(
            `${directory}: ${args.slice(1).join(" ")} failed (${signal ?? exitCode})`,
          ),
        );
    });
  });
}

// 필수 서비스 종료 시 전체 실행을 정리한다.
function startService(args, directory, { env } = {}) {
  const childProcess = spawnManaged(args, directory, env);
  let failureReported = false;
  function reportFailure(message, exitCode = 1) {
    if (isStopping || failureReported) return;
    failureReported = true;
    console.error(message);
    shutdown(exitCode || 1);
  }
  childProcess.once("error", (error) => reportFailure(error.message));
  childProcess.once("close", (exitCode, signal) => {
    reportFailure(
      `${directory}: service stopped (${signal ?? exitCode})`,
      exitCode,
    );
  });
}

// 서비스 실행 전 포트 사용 여부 확인
function checkPort(port) {
  return new Promise((resolvePromise, reject) => {
    const probeServer = createServer();

    probeServer.once("error", () => {
      reject(new Error(`Port ${port} unavailable; stop existing process.`));
    });

    probeServer.listen(port, "127.0.0.1", () => {
      probeServer.close(resolvePromise);
    });
  });
}

// 서비스 응답 및 실행 준비 상태 확인
async function waitForServiceReady(url, checkHealth = false) {
  for (let attempt = 0; attempt < 120 && !isStopping; attempt++) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(1000),
      });

      // 준비 상태 확인에 사용하지 않는 응답 본문은 즉시 해제한다.
      if (!response.ok || !checkHealth) {
        await response.body?.cancel();
        if (response.ok) return;
      } else if ((await response.json()).service === "lecture-control-tower") {
        return;
      }
    } catch {}

    if (isStopping) break;
    await delay(500);
  }

  if (isStopping) throw new Error("Startup cancelled");
  throw new Error(`Service not ready: ${url}`);
}

// Quick Tunnel의 발급 주소를 읽고 종료 시 서버도 함께 정리한다.
async function startTunnel() {
  const tunnel = spawnManaged(
    ["tunnel", "--url", "http://127.0.0.1:3000"],
    ".",
    process.env,
    "cloudflared",
    ["ignore", "pipe", "pipe"],
  );
  const publicUrl = await new Promise((resolveUrl, reject) => {
    let output = "";
    const timeout = setTimeout(
      () => reject(new Error("Cloudflare Tunnel address timeout")),
      60000,
    );
    const finish = (callback, value) => {
      clearTimeout(timeout);
      callback(value);
    };
    tunnel.once("error", (error) => finish(reject, error));
    tunnel.once("close", (code) => {
      finish(reject, new Error(`Cloudflare Tunnel stopped (${code})`));
      if (!isStopping) shutdown(1);
    });
    for (const stream of [tunnel.stdout, tunnel.stderr])
      stream.on("data", (chunk) => {
        // 정상 종료 과정의 터널 로그는 출력하지 않는다.
        if (isStopping) return;
        process.stdout.write(chunk);
        output = (output + chunk.toString()).slice(-8192);
        const match = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (match) finish(resolveUrl, match[0]);
      });
  });
  await waitForServiceReady(`${publicUrl}/api/health`, true);
  return publicUrl;
}

try {
  if (!existsSync(resolve(projectRoot, "server/.env"))) {
    throw new Error("Run npm run setup first.");
  }

  const npmCliPath = resolveNpmCli();
  try {
    loadServerConfig();
  } catch (error) {
    throw new Error(`${error.message}\nEdit server/.env before starting the server.`);
  }
  await checkPort(3000);
  const launchToken = isDevelopment ? randomBytes(32).toString("hex") : "";

  // 대시보드 빌드
  await runCommand([npmCliPath, "run", "build"], "dashboard");

  // 백엔드 서버 실행
  // npm 중간 프로세스 없이 서버를 직접 실행한다.
  startService(
    ["--use-system-ca", "--env-file-if-exists=.env", "src/index.js"],
    "server",
    {
      env: {
        ...process.env,
        LCT_DEV_LAUNCH_TOKEN: launchToken,
      },
    },
  );

  await waitForServiceReady("http://127.0.0.1:3000/api/health", true);

  // 리포트 기능의 오류는 다른 서비스를 종료하지 않는다.
  startReports(spawnManaged, () => isStopping);

  console.log(
    `Dashboard: ${serverUrl}/dashboard/\n` +
      `Survey: ${serverUrl}/dashboard/#seminar-admin`,
  );

  const publicUrl = isDevelopment ? "" : await startTunnel();
  if (!isDevelopment) {
    console.log(
      `Public dashboard: ${publicUrl}/dashboard/\nStudent server: ${publicUrl}`,
    );
  }

  // 양쪽 환경 모두 일반 Chrome에서 수동 로드할 동일한 경로에 빌드한다.
  try {
    await runCommand(
      [npmCliPath, "run", "build"],
      "extension/chrome-extension",
      chromeBuildEnvironment({ publicUrl, launchToken }),
    );
    console.log(
      "Chrome extension: extension/chrome-extension/.output/chrome-mv3\n" +
        "chrome://extensions: Developer mode → Load unpacked (or Reload)",
    );
  } catch (error) {
    if (!isStopping) console.error(`Chrome extension build failed: ${error.message}. Server remains running; rebuild the extension before use.`);
  }

  if (isDevelopment) {
    const packagePath = resolve(
      projectRoot,
      "extension/vscode-extension",
      "lecture-control-student.vsix",
    );
    await prepareDevelopmentExtension({
      packageExtension: () => runCommand(
        [npmCliPath, "run", "package", "--", "--out", packagePath],
        "extension/vscode-extension",
      ),
      installExtension: () => {
        if (isStopping) throw new Error("Startup cancelled");
        return installDevelopmentExtension({ packagePath, spawnSync: crossSpawn.sync });
      },
      warn: (message) => { if (!isStopping) console.warn(message); },
    });
  }

  // Windows 기본 브라우저에서 개발 대시보드 열기
  if (!isStopping && isDevelopment && isWindows) {
    spawn("rundll32.exe", [
      "url.dll,FileProtocolHandler",
      `${serverUrl}/dashboard/`,
    ]).on("error", () => {});
  }
} catch (error) {
  if (!isStopping) {
    console.error(error.message);
    shutdown(1);
  }
}
