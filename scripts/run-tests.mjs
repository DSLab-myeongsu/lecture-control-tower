import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const testScript = process.argv.includes("--coverage")
  ? "test:coverage"
  : "test";
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
let failed = false;

// 한 구성 요소가 실패해도 나머지 테스트를 실행한다.
for (const component of ["server", "dashboard", "student-extension"]) {
  console.log(`\n=== ${component}: ${testScript} ===`);
  const result = spawnSync(
    npmCommand,
    ["--prefix", component, "run", testScript],
    {
      cwd: root,
      stdio: "inherit",
      shell: process.platform === "win32",
    },
  );
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) failed = true;
}
process.exitCode = failed ? 1 : 0;
