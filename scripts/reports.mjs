import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createConsoleLogger, isVerbose } from "./console.mjs";
import { projectRoot, resolveReportVenvPython } from "./project-paths.mjs";

const reportDirectory = resolve(projectRoot, "report");

// 다시 시작하기 전의 대기 시간. 계속 실패하면 마지막 간격으로 반복한다.
const RESTART_DELAYS_MS = [5_000, 30_000, 60_000, 300_000];
// 이 시간 이상 실행된 뒤의 종료는 새로운 오류로 보고 처음 간격부터 다시 시작한다.
const STABLE_MS = 60_000;
// 키가 없는 등 설정을 고쳐야 하는 종료 코드. report/cli.py와 같아야 한다.
const NEEDS_SETTING = 2;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const succeeded = !result.error && result.status === 0;
  if (!options.quiet && (!succeeded || isVerbose())) {
    const logger = createConsoleLogger("Report");
    const output = [result.stdout, result.stderr, result.error?.message]
      .filter(Boolean)
      .join("\n");
    if (output.trim()) logger[succeeded ? "debug" : "error"](output);
  }
  return succeeded;
}

async function confirmUvInstall() {
  // CI 등 입력할 수 없는 환경에서 자동 설치하지 않는다.
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await new Promise((resolveAnswer) => {
      terminal.once("close", () => resolveAnswer(""));
      terminal.question(
        "uv가 설치되어 있지 않습니다. 설치하시겠습니까? [y/N] ",
        resolveAnswer,
      );
    });
    return /^(y|yes|예|네)$/i.test(answer.trim());
  } finally {
    terminal.close();
  }
}

function installUv({ platform, userBinDirectory, execute }) {
  // 현재 터미널의 PATH가 변경되지 않아도 설치한 실행 파일을 바로 찾을 수 있다.
  const env = { ...process.env, UV_INSTALL_DIR: userBinDirectory };
  delete env.UV_UNMANAGED_INSTALL;

  if (platform === "win32") {
    return execute(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        '$ErrorActionPreference = "Stop"; irm https://astral.sh/uv/install.ps1 | iex',
      ],
      { env },
    );
  }

  // 공식 설치 스크립트를 임시 파일로 내려받아 다운로드 실패를 확인한다.
  return execute(
    "sh",
    [
      "-c",
      `installer=$(mktemp) || exit 1
trap 'rm -f "$installer"' 0
if command -v curl >/dev/null 2>&1; then
  curl -fsSL https://astral.sh/uv/install.sh -o "$installer" || exit 1
elif command -v wget >/dev/null 2>&1; then
  wget -q https://astral.sh/uv/install.sh -O "$installer" || exit 1
else
  echo "curl or wget is required to install uv." >&2
  exit 1
fi
sh "$installer"`,
    ],
    { env },
  );
}

// 리포트 기능의 Python 환경을 설치한다. 실패해도 나머지 서비스는 사용할 수 있다.
export async function setupReports({
  directory = reportDirectory,
  execute = run,
  confirmInstall = confirmUvInstall,
  platform = process.platform,
  homeDirectory = homedir(),
  log = createConsoleLogger("Report"),
} = {}) {
  if (!existsSync(join(directory, "cli.py"))) return false;
  log.info("Python 환경 확인 및 설치");

  const executableName = platform === "win32" ? "uv.exe" : "uv";
  const userBinDirectory = join(homeDirectory, ".local", "bin");
  const uvCandidates = [
    executableName,
    join(userBinDirectory, executableName),
    join(homeDirectory, ".cargo", "bin", executableName),
  ];
  const findUv = () =>
    uvCandidates.find((command) =>
      execute(command, ["--version"], { quiet: true }),
    );

  let uv = findUv();
  if (!uv) {
    if (!["win32", "darwin", "linux"].includes(platform)) {
      log.warn(
        "이 운영체제에서는 uv를 직접 설치한 뒤 npm run setup을 다시 실행하세요. 나머지 서비스는 사용할 수 있습니다.",
      );
      return false;
    }
    if (!(await confirmInstall())) {
      log.warn(
        "uv 설치를 건너뛰었습니다. 리포트 기능을 사용하려면 uv 설치 후 npm run setup을 다시 실행하세요.",
      );
      return false;
    }
    if (
      !installUv({ platform, userBinDirectory, execute }) ||
      !(uv = findUv())
    ) {
      log.warn(
        "uv 설치에 실패했습니다. uv를 직접 설치한 뒤 npm run setup을 다시 실행하세요. 나머지 서비스는 사용할 수 있습니다.",
      );
      return false;
    }
  }

  // uv가 Python을 선택하거나 설치하고, 기존 가상환경을 잠금 파일과 동기화한다.
  if (
    !execute(uv, ["sync", "--locked"], {
      cwd: directory,
      env: {
        ...process.env,
        UV_PROJECT_ENVIRONMENT: resolve(directory, ".venv"),
      },
    })
  ) {
    log.warn(
      "리포트 기능의 Python 환경 설치에 실패했습니다. uv 버전과 인터넷 연결을 확인한 뒤 npm run setup을 다시 실행하세요. 나머지 서비스는 사용할 수 있습니다.",
    );
    return false;
  }
  return true;
}

// 리포트 기능을 시작하고, 종료되면 리포트 기능만 다시 시작한다.
export function startReports(
  spawnManaged,
  isStopping,
  {
    directory = reportDirectory,
    delays = RESTART_DELAYS_MS,
    log = createConsoleLogger("Report"),
    logFile = null,
  } = {},
) {
  if (!existsSync(join(directory, "cli.py"))) {
    log.info("리포트 모듈 없음 · 비활성화");
    return;
  }
  const python = resolveReportVenvPython(directory);
  if (!python) {
    log.warn(
      "리포트 기능을 켜지 못했습니다. npm run setup을 실행한 뒤 다시 켜세요. 나머지 서비스는 그대로 동작합니다.",
    );
    return;
  }

  let failures = 0;
  let retryTimer = null;
  function start() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (isStopping()) return;
    const startedAt = Date.now();
    let ended = false;
    function restart(reason) {
      // 실행 파일 오류는 error와 close가 함께 발생할 수 있다.
      if (ended || isStopping()) return;
      ended = true;
      if (Date.now() - startedAt >= STABLE_MS) failures = 0;
      const delayMs = delays[Math.min(failures++, delays.length - 1)];
      log.warn(
        `리포트 기능이 종료되어 ${delayMs / 1000}초 뒤 다시 켭니다. 나머지 서비스는 그대로 동작합니다. (${reason})`,
      );
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        start();
      }, delayMs);
      retryTimer.unref();
    }
    try {
      const childEnv = {
        ...process.env,
        PYTHONUTF8: "1",
        PYTHONUNBUFFERED: "1",
      };
      if (logFile) childEnv.REPORT_LOG_FILE = logFile;
      else delete childEnv.REPORT_LOG_FILE;
      const child = spawnManaged(
        ["cli.py"],
        directory,
        childEnv,
        python,
        "inherit",
        { shutdownPipe: true, label: "Report" },
      );
      child.once("error", (error) => restart(error.message));
      child.once("close", (exitCode, signal) => {
        if (ended || isStopping()) return;
        if (exitCode !== NEEDS_SETTING) return restart(signal ?? exitCode);
        log.warn(
          "리포트 기능을 켜지 않았습니다. 위의 설정을 고친 뒤 서비스를 다시 켜세요. 나머지 서비스는 그대로 동작합니다.",
        );
      });
    } catch (error) {
      restart(error.message);
    }
  }
  start();
  return () => {
    clearTimeout(retryTimer);
    retryTimer = null;
  };
}
