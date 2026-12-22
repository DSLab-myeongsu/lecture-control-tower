import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { build } from "vite";
import {
  extensionRoot,
  extensionOutput,
  pageBuildConfig,
  scriptBuildConfig,
} from "./vite.config.mjs";
import { resolveStudentServer } from "./src/server-config.js";

const defaultSettingsPath = resolve(extensionRoot, ".cache/chrome-build.json");

export async function readBuildSettings(settingsPath, environment) {
  let settings;
  if (
    environment.VITE_STUDENT_SERVER_URL !== undefined ||
    environment.VITE_DEV_LAUNCH_TOKEN !== undefined
  ) {
    // 실행 스크립트가 지정한 새 설정은 이전 실행의 설정을 대체한다.
    settings = {
      publicUrl: environment.VITE_STUDENT_SERVER_URL ?? "",
      launchToken: environment.VITE_DEV_LAUNCH_TOKEN ?? "",
    };
  } else {
    try {
      settings = JSON.parse(await readFile(settingsPath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      settings = { publicUrl: "", launchToken: "" };
    }
  }

  if (
    typeof settings.publicUrl !== "string" ||
    typeof settings.launchToken !== "string"
  )
    throw new Error("Chrome 확장 프로그램 빌드 설정이 올바르지 않습니다.");
  resolveStudentServer(settings.publicUrl);
  return {
    publicUrl: settings.publicUrl,
    launchToken: settings.publicUrl ? "" : settings.launchToken,
  };
}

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

  // 새 리소스를 먼저 배치하고 진입 페이지와 manifest는 마지막에 교체한다.
  const priority = (file) =>
    file === "manifest.json" ? 2 : file.endsWith(".html") ? 1 : 0;
  generatedFiles.sort((left, right) => priority(left) - priority(right));

  for (const relativePath of generatedFiles) {
    const destination = join(outputDirectory, relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await rename(join(stagingDirectory, relativePath), destination);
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
  settingsPath = defaultSettingsPath,
  environment = process.env,
} = {}) {
  const settings = await readBuildSettings(settingsPath, environment);

  // Chrome이 등록한 로드 폴더는 유지하고 번들 생성 실패 시 기존 파일을 보존한다.
  await mkdir(dirname(outputDirectory), { recursive: true });
  const stagingDirectory = await mkdtemp(
    join(dirname(outputDirectory), ".chrome-build-"),
  );
  try {
    await build(pageBuildConfig(stagingDirectory, settings.publicUrl));
    await build(
      scriptBuildConfig(
        stagingDirectory,
        "entrypoints/background.js",
        "background.js",
        settings,
      ),
    );
    await build(
      scriptBuildConfig(
        stagingDirectory,
        "entrypoints/floating.js",
        "content-scripts/floating.js",
      ),
    );

    await publishChromeExtension(stagingDirectory, outputDirectory);
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }

  // 수동 재빌드에서도 직전 실행의 서버 주소와 개발 연동 토큰을 유지한다.
  // 빌드 설정은 배포 폴더 밖의 Git 제외 경로에만 저장한다.
  await mkdir(dirname(settingsPath), { recursive: true });
  await writeFile(settingsPath, JSON.stringify(settings), { mode: 0o600 });
}

if (import.meta.main) {
  try {
    await buildChromeExtension();
    console.log(`Chrome extension: ${extensionOutput}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
