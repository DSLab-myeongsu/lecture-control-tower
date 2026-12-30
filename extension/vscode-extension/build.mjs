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
const development = !process.argv.includes("--production");
const developmentRoot = resolve(root, "dist", "development");
const output = resolve(
  development ? developmentRoot : resolve(root, "dist"),
  "extension",
);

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
        development ? "true" : "false",
      ],
      { cwd: root, stdio: "inherit" },
    );
    if (result.error || result.status !== 0)
      throw new Error(result.error?.message ?? "Extension compilation failed");
    await copyAssets(resolve(root, "src"), staging);
    // 설치된 VSIX는 프로젝트 외부 경로에 의존하지 않도록 공통 포매터를 포함한다.
    await cp(
      resolve(root, "../../shared/console-format.cjs"),
      resolve(staging, "logging/console-format.cjs"),
    );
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
      // 컴파일 실패 시 해당 환경의 직전 결과물을 보존한다.
      await rm(output, { recursive: true, force: true });
      await rename(staging, output);
    }
    if (development) {
      // 동일한 확장 ID와 설정을 사용하되 디버그 호스트만 개발 번들을 로드한다.
      const manifest = JSON.parse(
        await readFile(resolve(root, "package.json"), "utf8"),
      );
      manifest.main = "./extension/extension.js";
      await writeFile(
        resolve(developmentRoot, "package.json"),
        JSON.stringify(manifest, null, 2) + "\n",
      );
    }
    log.info(`빌드 결과: ${output}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
} catch (error) {
  log.error(error.message);
  process.exitCode = 1;
}
