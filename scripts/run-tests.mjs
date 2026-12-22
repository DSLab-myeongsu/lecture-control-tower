import { spawnSync } from "node:child_process";
import {
  projectRoot,
  resolveNpmCli,
  nodeComponents,
  pythonComponent,
} from "./project-paths.mjs";
import { resolvePythonExecutable } from "./uv.mjs";

let hasFailure = false;
// 준비 실패를 기록하되 다른 테스트의 실행은 계속한다.
function resolveTestPrerequisite(component, resolvePrerequisite) {
  try {
    return resolvePrerequisite();
  } catch (error) {
    console.error(`${component}: ${error.message}`);
    hasFailure = true;
    return undefined;
  }
}

const npmCliPath = resolveTestPrerequisite("npm", resolveNpmCli);
const pythonExecutable = resolveTestPrerequisite(
  pythonComponent,
  resolvePythonExecutable,
);

// 환경 준비 또는 개별 테스트 실패와 관계없이 실행 가능한 테스트를 계속 진행한다.
function runComponentTests(component, command, args, env = process.env) {
  console.log(`\n=== ${component}: test ===`);
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    stdio: "inherit",
    env,
  });
  if (result.error || result.status !== 0) {
    console.error(
      `${component}: test failed (${result.error?.message ?? result.signal ?? `exit ${result.status}`})`,
    );
    hasFailure = true;
  }
}

runComponentTests("scripts", process.execPath, [
  "--test",
  "scripts/test/*.test.mjs",
]);

if (npmCliPath) {
  for (const component of nodeComponents) {
    const environment =
      component === "backend/server" && pythonExecutable
        ? { ...process.env, LCT_PYTHON: pythonExecutable }
        : process.env;
    runComponentTests(
      component,
      process.execPath,
      [npmCliPath, "--prefix", component, "test"],
      environment,
    );
  }
}

if (pythonExecutable) {
  runComponentTests(pythonComponent, pythonExecutable, [
    "-m",
    "unittest",
    "discover",
    "-s",
    pythonComponent,
  ]);
}

process.exitCode = hasFailure ? 1 : 0;
