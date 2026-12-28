import { createConsoleLogger } from "../../shared/console-logger.mjs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { build } from "vite";
import {
  extensionOutput,
  pageBuildConfig,
  scriptBuildConfig,
} from "./vite.config.mjs";
const log = createConsoleLogger("Chrome");

async function listFiles(directory, prefix = "") {
  const files = [];
  for (const entry of await readdir(join(directory, prefix), {
    withFileTypes: true,
  })) {
    const relativePath = join(prefix, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(directory, relativePath)));
    } else if (entry.isFile()) {
      files.push(relativePath);
    }
  }
  return files;
}

async function publishChromeExtension(stagingDirectory, outputDirectory) {
  const generatedFiles = await listFiles(stagingDirectory);
  await mkdir(outputDirectory, { recursive: true });
  const previousFiles = await listFiles(outputDirectory);
  const generatedFileSet = new Set(generatedFiles);
  const previousFileSet = new Set(previousFiles);

  // 새 리소스를 먼저 배치하고 진입 페이지와 manifest는 마지막에 교체한다.
  const priority = (file) =>
    file === "build-id.json"
      ? 3
      : file === "manifest.json"
        ? 2
        : file.endsWith(".html")
          ? 1
          : 0;
  generatedFiles.sort((left, right) => priority(left) - priority(right));

  for (const relativePath of generatedFiles) {
    const destination = join(outputDirectory, relativePath);
    await mkdir(dirname(destination), { recursive: true });
    const source = join(stagingDirectory, relativePath);
    // 같은 운영 빌드는 기존 파일을 유지하여 서버 재시작 시 불필요한 교체를 막는다.
    if (
      previousFileSet.has(relativePath) &&
      (await readFile(source)).equals(await readFile(destination))
    )
      continue;
    await rename(source, destination);
  }

  // 현재 빌드에 포함되지 않는 파일만 정리한다.
  for (const relativePath of previousFiles) {
    if (!generatedFileSet.has(relativePath)) {
      await rm(join(outputDirectory, relativePath), { force: true });
    }
  }
}

export async function buildChromeExtension({
  outputDirectory = extensionOutput,
} = {}) {
  // Chrome이 등록한 로드 폴더는 유지하고 번들 생성 실패 시 기존 파일을 보존한다.
  await mkdir(dirname(outputDirectory), { recursive: true });
  const stagingDirectory = await mkdtemp(
    join(dirname(outputDirectory), ".chrome-build-"),
  );
  try {
    await build(pageBuildConfig(stagingDirectory));
    await build(
      scriptBuildConfig(
        stagingDirectory,
        "entrypoints/background.js",
        "background.js",
      ),
    );
    await build(
      scriptBuildConfig(
        stagingDirectory,
        "entrypoints/floating.js",
        "content-scripts/floating.js",
      ),
    );

    // 동일 소스의 반복 빌드에는 변경되지 않는 식별자를 사용한다.
    const digest = createHash("sha256");
    for (const file of (await listFiles(stagingDirectory)).sort()) {
      digest.update(file).update(await readFile(join(stagingDirectory, file)));
    }
    const buildId = digest.digest("hex");
    const workerPath = join(stagingDirectory, "background.js");
    const worker = await readFile(workerPath, "utf8");
    if (!worker.includes("LCT_BUILD_ID_PLACEHOLDER"))
      throw Error("Build identifier missing");
    await writeFile(
      workerPath,
      worker.replace("LCT_BUILD_ID_PLACEHOLDER", buildId),
    );
    await writeFile(
      join(stagingDirectory, "build-id.json"),
      JSON.stringify({ id: buildId }),
    );
    await publishChromeExtension(stagingDirectory, outputDirectory);
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  if (process.argv.includes("--dev") && !process.env.NODE_ENV) {
    process.env.NODE_ENV = "development";
  }
  try {
    await buildChromeExtension();
    log.info(`Chrome extension: ${extensionOutput}`);
  } catch (error) {
    log.error(error.message);
    process.exitCode = 1;
  }
}
