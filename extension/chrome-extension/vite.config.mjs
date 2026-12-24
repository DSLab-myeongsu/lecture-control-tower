import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const extensionRoot = fileURLToPath(new URL("./", import.meta.url));
// 기존 Chrome에 등록된 경로를 유지한다.
export const extensionOutput = resolve(extensionRoot, ".output/chrome-mv3");

function baseConfig(outputDirectory) {
  return {
    root: extensionRoot,
    configFile: false,
    base: "./",
    envDir: false,
    envPrefix: [],
    build: {
      outDir: outputDirectory,
      target: "chrome120",
      modulePreload: false,
      sourcemap: false,
    },
  };
}

export function pageBuildConfig(outputDirectory, publicUrl) {
  const config = baseConfig(outputDirectory);
  return {
    ...config,
    define: {
      "import.meta.env.VITE_STUDENT_SERVER_URL": JSON.stringify(publicUrl),
    },
    build: {
      ...config.build,
      emptyOutDir: true,
      rolldownOptions: {
        input: {
          popup: resolve(extensionRoot, "popup.html"),
          share: resolve(extensionRoot, "share.html"),
          instructor: resolve(extensionRoot, "instructor.html"),
        },
      },
    },
  };
}

// MV3 서비스 워커와 콘텐츠 스크립트는 외부 모듈 로딩 없는 독립 번들로 생성한다.
export function scriptBuildConfig(
  outputDirectory,
  entry,
  outputFile,
  settings = {},
) {
  const config = baseConfig(outputDirectory);
  return {
    ...config,
    publicDir: false,
    define: {
      "import.meta.env.VITE_STUDENT_SERVER_URL": JSON.stringify(
        settings.publicUrl ?? "",
      ),
      "import.meta.env.VITE_DEV_LAUNCH_TOKEN": JSON.stringify(
        settings.launchToken ?? "",
      ),
    },
    build: {
      ...config.build,
      emptyOutDir: false,
      lib: {
        entry: resolve(extensionRoot, entry),
        name: "LectureControlExtension",
        formats: ["iife"],
        fileName: () => outputFile,
      },
    },
  };
}
