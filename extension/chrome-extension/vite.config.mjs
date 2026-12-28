import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const extensionRoot = fileURLToPath(new URL("./", import.meta.url));
// 기존 Chrome에 등록된 경로를 유지한다.
export const extensionOutput = resolve(extensionRoot, ".output/chrome-mv3");
function isDevelopmentBuild() {
  return process.env.NODE_ENV === "development";
}

function baseConfig(outputDirectory) {
  const development = isDevelopmentBuild();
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
      sourcemap: development,
    },
  };
}

export function pageBuildConfig(outputDirectory) {
  const config = baseConfig(outputDirectory);
  return {
    ...config,
    mode: isDevelopmentBuild() ? "development" : "production",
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
export function scriptBuildConfig(outputDirectory, entry, outputFile) {
  const config = baseConfig(outputDirectory);
  return {
    ...config,
    mode: isDevelopmentBuild() ? "development" : "production",
    publicDir: false,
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
