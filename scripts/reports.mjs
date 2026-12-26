import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { projectRoot } from "./project-paths.mjs";

const isWindows = process.platform === "win32";
const reportDirectory = resolve(projectRoot, "report");
const venvPython = isWindows ? "Scripts/python.exe" : "bin/python";

// 다시 시작하기 전의 대기 시간. 계속 실패하면 마지막 간격으로 반복한다.
const RESTART_DELAYS_MS = [5_000, 30_000, 60_000, 300_000];
// 이 시간 이상 실행된 뒤의 종료는 새로운 오류로 보고 처음 간격부터 다시 시작한다.
const STABLE_MS = 60_000;
// 키가 없는 등 설정을 고쳐야 하는 종료 코드. report/cli.py와 같아야 한다.
const NEEDS_SETTING = 2;

const PYTHON_COMMANDS = isWindows
  ? [["py", "-3"], ["python"]]
  : [["python3"], ["python"]];
const PYTHON_CHECK = "import sys; sys.exit(sys.version_info < (3, 11))";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    stdio: options.quiet ? "ignore" : "inherit",
    windowsHide: true,
  });
  return !result.error && result.status === 0;
}

// 리포트 기능의 Python 환경을 설치한다. 실패해도 나머지 서비스의 설치에는 영향을 주지 않는다.
export function setupReports({
  directory = reportDirectory,
  execute = run,
} = {}) {
  if (!existsSync(join(directory, "cli.py"))) return false;
  console.log("\n=== report: pip install ===");
  const python = join(directory, ".venv", venvPython);
  const works = (command) =>
    execute(command[0], [...command.slice(1), "-c", PYTHON_CHECK], {
      quiet: true,
    });

  // Python을 다시 설치하여 동작하지 않는 가상 환경은 새로 만든다.
  if (!existsSync(python) || !works([python])) {
    const command = PYTHON_COMMANDS.find(works);
    if (!command) {
      console.warn(
        "리포트 기능을 설치하지 못했습니다. Python 3.11 이상을 설치한 뒤 npm run setup을 다시 실행하세요. 나머지 서비스는 사용할 수 있습니다.",
      );
      return false;
    }
    const args = [...command.slice(1), "-m", "venv", "--clear", ".venv"];
    if (!execute(command[0], args, { cwd: directory })) {
      console.warn(
        "리포트 기능의 Python 환경을 만들지 못했습니다. 나머지 서비스는 사용할 수 있습니다.",
      );
      return false;
    }
  }

  const args = ["-m", "pip", "install", "--disable-pip-version-check"];
  if (
    !execute(python, [...args, "-r", "requirements.txt"], { cwd: directory })
  ) {
    console.warn(
      "리포트 기능의 라이브러리를 설치하지 못했습니다. 인터넷 연결을 확인한 뒤 npm run setup을 다시 실행하세요. 나머지 서비스는 사용할 수 있습니다.",
    );
    return false;
  }
  return true;
}

// 리포트 기능을 시작하고, 종료되면 리포트 기능만 다시 시작한다.
export function startReports(
  spawnManaged,
  isStopping,
  { directory = reportDirectory, delays = RESTART_DELAYS_MS } = {},
) {
  if (!existsSync(join(directory, "cli.py"))) return;
  const python = join(directory, ".venv", venvPython);
  if (!existsSync(python)) {
    console.warn(
      "리포트 기능을 켜지 못했습니다. npm run setup을 실행한 뒤 다시 켜세요. 나머지 서비스는 그대로 동작합니다.",
    );
    return;
  }

  let failures = 0;
  function start() {
    if (isStopping()) return;
    const startedAt = Date.now();
    let ended = false;
    function restart(reason) {
      // 실행 파일 오류는 error와 close가 함께 발생할 수 있다.
      if (ended || isStopping()) return;
      ended = true;
      if (Date.now() - startedAt >= STABLE_MS) failures = 0;
      const delayMs = delays[Math.min(failures++, delays.length - 1)];
      console.warn(
        `리포트 기능이 종료되어 ${delayMs / 1000}초 뒤 다시 켭니다. 나머지 서비스는 그대로 동작합니다. (${reason})`,
      );
      setTimeout(start, delayMs).unref();
    }
    try {
      const child = spawnManaged(
        ["cli.py"],
        directory,
        { ...process.env, PYTHONUTF8: "1", PYTHONUNBUFFERED: "1" },
        python,
      );
      child.once("error", (error) => restart(error.message));
      child.once("close", (exitCode, signal) => {
        if (exitCode !== NEEDS_SETTING) return restart(signal ?? exitCode);
        console.warn(
          "리포트 기능을 켜지 않았습니다. 위의 설정을 고친 뒤 서비스를 다시 켜세요. 나머지 서비스는 그대로 동작합니다.",
        );
      });
    } catch (error) {
      restart(error.message);
    }
  }
  start();
}
