import { spawn } from "node:child_process";
import { resolve } from "node:path";
import {
  projectRoot,
  resolveNpmCli,
  nodeComponents,
  resolveReportVenvPython,
} from "./project-paths.mjs";
import {
  configureConsole,
  createConsoleLogger,
  isVerbose,
} from "./console.mjs";
import { summarizeTestOutput } from "./test-output.mjs";

configureConsole();
const log = createConsoleLogger("Test");
const verbose = process.argv.includes("--verbose") || isVerbose();
const requireReport = process.argv.includes("--require-report");
const parallel =
  process.argv.includes("--parallel") ||
  /^(1|true|yes)$/i.test(process.env.LCT_TEST_PARALLEL ?? "");
let hasFailure = false;

function runAsync(executable, args, cwd) {
  return new Promise((resolveRun) => {
    const child = spawn(executable, args, {
      cwd,
      stdio: verbose ? "inherit" : ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    if (!verbose) {
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        if (stdout.length < 32 * 1024 * 1024) stdout += chunk;
      });
      child.stderr?.on("data", (chunk) => {
        if (stderr.length < 32 * 1024 * 1024) stderr += chunk;
      });
    }
    child.once("error", (error) =>
      resolveRun({ error, status: null, signal: null, stdout, stderr }),
    );
    child.once("close", (status, signal) =>
      resolveRun({ error: null, status, signal, stdout, stderr }),
    );
  });
}

async function runComponentTests(component, args) {
  log.info(`${component}: 테스트 시작`);
  const result = await runAsync(process.execPath, args, projectRoot);
  const succeeded = !result.error && result.status === 0;
  if (!verbose) {
    const output = summarizeTestOutput(result.stdout ?? "", succeeded);
    if (output) log[succeeded ? "info" : "error"](`${component}:\n${output}`);
    if (result.stderr?.trim())
      log[succeeded ? "warn" : "error"](
        `${component}: ${result.stderr.trim()}`,
      );
  }
  if (!succeeded) {
    log.error(
      `${component}: 테스트 실패 (${result.error?.message ?? result.signal ?? `exit ${result.status}`})`,
    );
    hasFailure = true;
  }
}

async function runReportTests() {
  const reportDirectory = resolve(projectRoot, "report");
  const pythonPath = resolveReportVenvPython(reportDirectory);
  if (!pythonPath) {
    if (requireReport) {
      log.error(
        "report: .venv 미설치로 Python 테스트를 실행할 수 없습니다 (--require-report).",
      );
      hasFailure = true;
    } else {
      log.warn("report: .venv 미설치로 Python 테스트를 건너뜁니다.");
    }
    return;
  }
  log.info("report: 테스트 시작");
  const result = await runAsync(
    pythonPath,
    verbose
      ? ["-m", "unittest", "discover", "-s", "tests", "-v"]
      : ["-m", "unittest", "discover", "-s", "tests"],
    reportDirectory,
  );
  const succeeded = !result.error && result.status === 0;
  if (!verbose && succeeded && result.stderr?.trim()) {
    const summaryLine = result.stderr
      .trim()
      .split(/\r?\n/)
      .find((line) => /^Ran \d+ tests? in /.test(line));
    if (summaryLine) log.info(`report: ${summaryLine}`);
  }
  if (!verbose && !succeeded && result.stderr?.trim()) {
    log.error(result.stderr.trim());
  }
  if (!succeeded) {
    log.error(
      `report: 테스트 실패 (${result.error?.message ?? result.signal ?? `exit ${result.status}`})`,
    );
    hasFailure = true;
  }
}

if (parallel) {
  const tasks = [
    runComponentTests("scripts", ["--test", "scripts/test/*.test.mjs"]),
    runReportTests(),
  ];
  try {
    const npmCliPath = resolveNpmCli();
    for (const component of nodeComponents)
      tasks.push(
        runComponentTests(component, [
          npmCliPath,
          "--prefix",
          component,
          "test",
        ]),
      );
  } catch (error) {
    log.error(error.message);
    hasFailure = true;
  }
  await Promise.all(tasks);
} else {
  await runComponentTests("scripts", ["--test", "scripts/test/*.test.mjs"]);
  try {
    const npmCliPath = resolveNpmCli();
    for (const component of nodeComponents)
      await runComponentTests(component, [
        npmCliPath,
        "--prefix",
        component,
        "test",
      ]);
  } catch (error) {
    log.error(error.message);
    hasFailure = true;
  }
  await runReportTests();
}

process.exitCode = hasFailure ? 1 : 0;
