import { createConsoleLogger } from "../../shared/console-logger.mjs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  rename,
  writeFile,
} from "node:fs/promises";
import { resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
const log = createConsoleLogger("VS Code");

const root = fileURLToPath(new URL("./", import.meta.url));
const output = resolve(root, "dist", "extension");

async function copyAssets(source, destination) {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isDirectory())
      await copyAssets(
        resolve(source, entry.name),
        resolve(destination, entry.name),
      );
    else if (!/\.(?:js|cjs)$/.test(entry.name)) {
      await mkdir(destination, { recursive: true });
      await cp(resolve(source, entry.name), resolve(destination, entry.name));
    }
  }
}

try {
  await mkdir(dirname(output), { recursive: true });
  const staging = await mkdtemp(resolve(dirname(output), ".compile-"));
  try {
    const result = spawnSync(
      process.execPath,
      [
        resolve(root, "node_modules/typescript/bin/tsc"),
        "--project",
        resolve(root, "tsconfig.json"),
        "--outDir",
        staging,
        "--sourceMap",
        process.env.NODE_ENV === "production" ||
        process.argv.includes("--production")
          ? "false"
          : "true",
      ],
      { cwd: root, stdio: "inherit" },
    );
    if (result.error || result.status !== 0)
      throw new Error(result.error?.message ?? "Extension compilation failed");
    await copyAssets(resolve(root, "src"), staging);
    const digest = createHash("sha256");
    async function hashFiles(directory) {
      for (const entry of (
        await readdir(directory, { withFileTypes: true })
      ).sort((left, right) => left.name.localeCompare(right.name))) {
        const path = resolve(directory, entry.name);
        if (entry.isDirectory()) await hashFiles(path);
        else
          digest.update(relative(staging, path)).update(await readFile(path));
      }
    }
    await hashFiles(staging);
    const buildId = digest.digest("hex");
    await writeFile(resolve(staging, ".build-id"), buildId);
    if (
      (await readFile(resolve(output, ".build-id"), "utf8").catch(() => "")) !==
      buildId
    ) {
      // 컴파일 실패 시 직전 개발 호스트 및 운영 패키지 입력을 보존한다.
      await rm(output, { recursive: true, force: true });
      await rename(staging, output);
    }
    log.info(`VS Code extension: ${output}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
} catch (error) {
  log.error(error.message);
  process.exitCode = 1;
}
