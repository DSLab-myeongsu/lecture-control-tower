import { spawnSync } from "node:child_process";
import {
  projectRoot,
  resolveNpmCli,
  nodeComponents,
} from "./project-paths.mjs";
import { summarizeTestOutput } from "./test-output.mjs";

const verbose = process.argv.includes("--verbose");
let hasFailure = false;

function runComponentTests(component, args) {
  console.log(`\n=== ${component}: test ===`);
  const result = spawnSync(process.execPath, args, {
    cwd: projectRoot,
    stdio: verbose ? "inherit" : ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const succeeded = !result.error && result.status === 0;
  if (!verbose) {
    const output = summarizeTestOutput(result.stdout ?? "", succeeded);
    if (output) console.log(output);
    if (result.stderr?.trim()) console.error(result.stderr.trim());
  }
  if (!succeeded) {
    console.error(
      `${component}: test failed (${result.error?.message ?? result.signal ?? `exit ${result.status}`})`,
    );
    hasFailure = true;
  }
}

runComponentTests("scripts", ["--test", "scripts/test/*.test.mjs"]);
try {
  const npmCliPath = resolveNpmCli();
  for (const component of nodeComponents)
    runComponentTests(component, [npmCliPath, "--prefix", component, "test"]);
} catch (error) {
  console.error(error.message);
  hasFailure = true;
}

process.exitCode = hasFailure ? 1 : 0;
