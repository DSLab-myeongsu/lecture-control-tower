import { spawnSync } from "node:child_process";
import { constants, existsSync, copyFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  projectRoot,
  nodeComponents,
  resolveNpmCli,
} from "./project-paths.mjs";
import {
  configureConsole,
  createConsoleLogger,
  isVerbose,
} from "./console.mjs";
import { setupReports } from "./reports.mjs";

const log = createConsoleLogger("Setup");

function runStep(label, command, args, cwd) {
  log.info(`${label} · 설치 시작`);

  const result = spawnSync(command, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });

  if (result.error || result.status !== 0) {
    log.error([result.stdout, result.stderr].filter(Boolean).join("\n"));
    throw new Error(
      `${label}: ${result.error?.message ?? result.signal ?? `exit ${result.status}`}`,
    );
  }
  if (isVerbose())
    log.debug([result.stdout, result.stderr].filter(Boolean).join("\n"));
  log.info(`${label} · 설치 완료`);
}

export async function setup({
  rootDirectory = projectRoot,
  npmCliPath,
  executeStep = runStep,
} = {}) {
  const resolvedNpmCliPath = resolveNpmCli(npmCliPath);

  // npm의 JavaScript 진입점을 직접 실행하여 Windows 셸 의존성 제거
  for (const component of [".", ...nodeComponents]) {
    executeStep(
      `${component}: npm ci`,
      process.execPath,
      [resolvedNpmCliPath, "ci"],
      resolve(rootDirectory, component),
    );
  }

  // 기존 환경 설정 파일을 덮어쓰지 않음
  const envFile = resolve(rootDirectory, "server/.env");
  if (existsSync(envFile)) return;

  try {
    copyFileSync(
      resolve(rootDirectory, "server/.env.example"),
      envFile,
      constants.COPYFILE_EXCL,
    );
  } catch (error) {
    // 확인 이후 다른 프로세스가 생성한 설정 파일도 보존한다.
    if (error.code !== "EEXIST") throw error;
  }
}

if (import.meta.main) {
  try {
    configureConsole();
    await setup();
    await setupReports();
    log.info("설치가 완료되었습니다. server/.env를 설정하세요.");
  } catch (error) {
    log.error(`설치 실패: ${error.message}`);
    process.exitCode = 1;
  }
}
