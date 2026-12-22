import { spawnSync } from "node:child_process";
import { constants, existsSync, copyFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  projectRoot,
  nodeComponents,
  pythonComponent,
  resolveNpmCli,
} from "./project-paths.mjs";
import { ensureUv } from "./uv.mjs";

function runStep(label, command, args, cwd) {
  console.log(`\n=== ${label} ===`);

  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
  });

  if (result.error || result.status !== 0) {
    throw new Error(
      `${label}: ${result.error?.message ?? result.signal ?? `exit ${result.status}`}`,
    );
  }
}

export async function setup({
  rootDirectory = projectRoot,
  npmCliPath,
  resolveUv = ensureUv,
  executeStep = runStep,
} = {}) {
  const resolvedNpmCliPath = resolveNpmCli(npmCliPath);

  console.log("\n=== uv 확인 ===");
  const uvExecutable = await resolveUv();

  // npm의 JavaScript 진입점을 직접 실행하여 Windows 셸 의존성 제거
  for (const component of [".", ...nodeComponents]) {
    executeStep(
      `${component}: npm ci`,
      process.execPath,
      [resolvedNpmCliPath, "ci"],
      resolve(rootDirectory, component),
    );
  }

  executeStep(
    `${pythonComponent}: uv sync`,
    uvExecutable,
    ["sync", "--project", resolve(rootDirectory, pythonComponent)],
    rootDirectory,
  );

  // 기존 환경 설정 파일을 덮어쓰지 않음
  const envFile = resolve(rootDirectory, "backend/server/.env");
  if (existsSync(envFile)) return;

  try {
    copyFileSync(
      resolve(rootDirectory, "backend/server/.env.example"),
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
    await setup();
    console.log("\n설치가 완료되었습니다.");
  } catch (error) {
    console.error(`\n설치 실패: ${error.message}`);
    process.exitCode = 1;
  }
}
