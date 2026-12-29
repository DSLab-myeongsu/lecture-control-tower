import { createConsoleLogger } from "./console.mjs";
import { spawn } from "cross-spawn";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  writeDevelopmentLaunch,
  listEligibleWindows,
  writeTargetedLaunch,
} from "../extension/vscode-extension/src/network/developmentWorkspace.js";

// 별도 사용자 데이터 및 확장 저장소 없이 기존 VS Code 실행 환경을 사용한다.
export async function openDevelopmentWorkspace({
  projectRoot,
  connectionIdentity,
  platform = process.platform,
  environment = process.env,
  spawnProcess = spawn,
  pathExists = existsSync,
  reportError = createConsoleLogger("VS Code").error,
  prepareLaunch = writeDevelopmentLaunch,
  findEligibleWindows = listEligibleWindows,
  prepareTargetedLaunch = writeTargetedLaunch,
  scheduleFallback = setTimeout,
  attemptedHostIds = new Set(),
  handoffDeadline = Date.now() + 45_000,
}) {
  if (!connectionIdentity) throw new Error("VS Code 연결 정보가 필요합니다.");
  if (Date.now() >= handoffDeadline)
    throw Error("VS Code 연동 요청 시간이 초과되었습니다.");
  // 개발 최초 연동도 서버 실행 창을 제외한 기존 창을 우선 재사용한다.
  const targetWindow = findEligibleWindows().find(
    ({ hostId }) => !attemptedHostIds.has(hostId),
  );
  if (targetWindow) {
    attemptedHostIds.add(targetWindow.hostId);
    const pending = prepareTargetedLaunch(
      targetWindow.hostId,
      connectionIdentity,
      {
        projectRoot,
        openPracticeWorkspace: true,
      },
    );
    const fallback = scheduleFallback(() => {
      if (!pending.cancel()) return;
      // 종료 중인 창이 티켓을 소비하지 못했다면 다른 기존 창 또는 새 창으로 전달한다.
      void openDevelopmentWorkspace({
        projectRoot,
        connectionIdentity,
        platform,
        environment,
        spawnProcess,
        pathExists,
        reportError,
        prepareLaunch,
        findEligibleWindows,
        prepareTargetedLaunch,
        scheduleFallback,
        attemptedHostIds,
        handoffDeadline,
      }).catch((error) => reportError(error.message));
    }, 6000);
    fallback?.unref?.();
    return;
  }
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

  const launch = prepareLaunch(projectRoot, connectionIdentity);
  const vscodeEnvironment = { ...environment };
  // 서버 전용 인증 정보 및 이전 실행의 연동 티켓을 일반 VS Code 프로세스에 상속하지 않는다.
  for (const key of [
    "LCT_DEV_CONNECTION",
    "LCT_DEV_LAUNCH_TOKEN",
    "STUDENT_ACCESS_CODE",
    "DASHBOARD_ACCESS_CODE",
    "INSTRUCTOR_ACCESS_CODE",
    "OPENROUTER_API_KEY",
    "REPORT_OPENROUTER_API_KEY",
    "TAVILY_API_KEY",
    "REPORT_TAVILY_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "CLOUDFLARE_TUNNEL_TOKEN",
    "TUNNEL_TOKEN",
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

  // 연동 가능한 기존 창이 없으면 실습 폴더를 새 창으로 연다.
  let vscodeProcess;
  try {
    vscodeProcess = spawnProcess(
      vscodeExecutable,
      ["--new-window", launch.workspace],
      {
        cwd: projectRoot,
        env: vscodeEnvironment,
        detached: true,
        stdio: "ignore",
      },
    );
  } catch (error) {
    launch.cancel();
    throw error;
  }
  // 실행 불가 및 CLI의 즉시 실패를 HTTP 요청에 전달한다.
  // 이미 실행 중인 VS Code에 요청을 전달하고 정상 종료하는 CLI도 허용한다.
  await new Promise((resolveLaunch, rejectLaunch) => {
    let startupTimer;
    function fail(message) {
      clearTimeout(startupTimer);
      launch.cancel();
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
