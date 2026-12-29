import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const extensionRoot = fileURLToPath(new URL("./", import.meta.url));
// 운영 로드 경로는 유지하고 개발 번들은 독립된 폴더에 생성한다.
export const extensionOutput = resolve(extensionRoot, ".output/chrome-mv3");
export const developmentExtensionOutput = resolve(
  extensionRoot,
  ".output/development/chrome-mv3",
);
import {
  PRODUCTION_SERVER_URL as productionServerUrl,
  DEVELOPMENT_SERVER_URL as developmentServerUrl,
} from "./src/server-origins.js";
export { productionServerUrl, developmentServerUrl };

function baseConfig(outputDirectory, development) {
  return {
    root: extensionRoot,
    configFile: false,
    base: "./",
    envDir: false,
    envPrefix: [],
    define: {
      __LCT_SERVER_URL__: JSON.stringify(
        development ? developmentServerUrl : productionServerUrl,
      ),
    },
    build: {
      outDir: outputDirectory,
      target: "chrome120",
      modulePreload: false,
      sourcemap: development,
    },
  };
}

export function pageBuildConfig(outputDirectory, development = false) {
  const config = baseConfig(outputDirectory, development);
  return {
    ...config,
    mode: development ? "development" : "production",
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
  development = false,
) {
  const config = baseConfig(outputDirectory, development);
  return {
    ...config,
    mode: development ? "development" : "production",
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
