import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { projectRoot } from "./project-paths.mjs";
import { resolvePythonExecutable } from "./uv.mjs";

const checkOnly = process.argv.includes("--check");
const pythonSources = ["backend/lecture-survey", "frontend/lecture-survey"];
const commands = [
  [
    process.execPath,
    [
      resolve(projectRoot, "node_modules/prettier/bin/prettier.cjs"),
      checkOnly ? "--check" : "--write",
      ".",
    ],
  ],
];

try {
  const pythonExecutable = resolvePythonExecutable();
  commands.push(
    [
      pythonExecutable,
      [
        "-m",
        "ruff",
        "check",
        ...(!checkOnly ? ["--fix"] : []),
        ...pythonSources,
      ],
    ],
    [
      pythonExecutable,
      [
        "-m",
        "ruff",
        "format",
        ...(checkOnly ? ["--check"] : []),
        ...pythonSources,
      ],
    ],
  );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

for (const [command, args] of commands) {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    stdio: "inherit",
  });
  if (result.error || result.status !== 0) {
    console.error(
      result.error?.message ??
        `Formatting command failed: ${result.status ?? result.signal}`,
    );
    process.exitCode = 1;
  }
}
