import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { projectRoot } from "./project-paths.mjs";

const result = spawnSync(
  process.execPath,
  [
    resolve(projectRoot, "node_modules/prettier/bin/prettier.cjs"),
    process.argv.includes("--check") ? "--check" : "--write",
    ".",
  ],
  { cwd: projectRoot, stdio: "inherit" },
);
if (result.error || result.status !== 0) {
  console.error(
    result.error?.message ??
      `Formatting command failed: ${result.status ?? result.signal}`,
  );
  process.exitCode = 1;
}
