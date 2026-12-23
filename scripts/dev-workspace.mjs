import { spawn } from "cross-spawn";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// 별도 사용자 데이터 및 확장 저장소 없이 기존 VS Code 실행 환경을 사용한다.
export async function openDevelopmentWorkspace({
  projectRoot,
  connectionIdentity,
  platform = process.platform,
  environment = process.env,
  spawnProcess = spawn,
  pathExists = existsSync,
  reportError = console.error,
}) {
  const isWindows = platform === "win32";
  const candidates = isWindows
    ? [
        environment.LOCALAPPDATA &&
          resolve(
            environment.LOCALAPPDATA,
            "Programs/Microsoft VS Code/Code.exe",
          ),
        environment.ProgramFiles &&
          resolve(environment.ProgramFiles, "Microsoft VS Code/Code.exe"),
        environment["ProgramFiles(x86)"] &&
          resolve(
            environment["ProgramFiles(x86)"],
            "Microsoft VS Code/Code.exe",
          ),
      ].filter(Boolean)
    : platform === "darwin"
      ? ["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"]
      : [];
  const vscodeExecutable =
    environment.LCT_CODE_EXE ||
    candidates.find(pathExists) ||
    (isWindows ? "code.cmd" : "code");

  // 새 프로세스와 기존 VS Code 호스트 재사용 상황에 모두 대응한다.
  const extensionEnvironment = {};
  if (connectionIdentity)
    extensionEnvironment.LCT_DEV_CONNECTION =
      JSON.stringify(connectionIdentity);
  const vscodeEnvironment = { ...environment };
  // 서버 전용 인증 정보 및 이전 실행의 연동 티켓을 일반 VS Code 프로세스에 상속하지 않는다.
  for (const key of [
    "LCT_DEV_CONNECTION",
    "LCT_DEV_LAUNCH_TOKEN",
    "STUDENT_ACCESS_CODE",
    "DASHBOARD_ACCESS_CODE",
    "INSTRUCTOR_ACCESS_CODE",
    "OPENROUTER_API_KEY",
  ])
    delete vscodeEnvironment[key];
  // 통합 터미널에서 실행해도 기존 Electron 호스트의 IPC 환경을 상속하지 않는다.
  for (const environmentKey of Object.keys(vscodeEnvironment)) {
    if (
      environmentKey.startsWith("VSCODE_") ||
      environmentKey === "ELECTRON_RUN_AS_NODE"
    ) {
      delete vscodeEnvironment[environmentKey];
    }
  }

  const workspacePath = resolve(projectRoot, "test-workspace");
  const extensionPath = resolve(projectRoot, "extension/vscode-extension");

  // 별도 프로세스로 실행하여 서버 종료 시 일반 VS Code 창까지 강제 종료하지 않는다.
  const vscodeProcess = spawnProcess(
    vscodeExecutable,
    [
      "--new-window",
      `--extensionDevelopmentPath=${extensionPath}`,
      `--extensionEnvironment=${JSON.stringify(extensionEnvironment)}`,
      "--folder-uri",
      pathToFileURL(workspacePath).href,
    ],
    {
      cwd: projectRoot,
      env: vscodeEnvironment,
      detached: true,
      stdio: "ignore",
    },
  );
  // 실행 불가 및 CLI의 즉시 실패를 HTTP 요청에 전달한다.
  // 이미 실행 중인 VS Code에 요청을 전달하고 정상 종료하는 CLI도 허용한다.
  await new Promise((resolveLaunch, rejectLaunch) => {
    let startupTimer;
    function fail(message) {
      clearTimeout(startupTimer);
      reportError(message);
      rejectLaunch(new Error(message));
    }
    vscodeProcess.once("error", (error) => {
      fail(
        `VS Code 실행 실패: ${error.message}. LCT_CODE_EXE 또는 PATH를 확인하세요.`,
      );
    });
    vscodeProcess.once("spawn", () => {
      startupTimer = setTimeout(resolveLaunch, 500);
    });
    vscodeProcess.once("exit", (exitCode, signal) => {
      clearTimeout(startupTimer);
      if (exitCode === 0) resolveLaunch();
      else fail(`VS Code 실행 실패: ${signal ?? exitCode}.`);
    });
    vscodeProcess.unref();
  });
}
