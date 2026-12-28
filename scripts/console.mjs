import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { projectRoot } from "./project-paths.mjs";
import {
  createConsoleLogger,
  loadConsoleEnvironment,
} from "../shared/console-logger.mjs";

export { createConsoleLogger, isVerbose } from "../shared/console-logger.mjs";

export function configureConsole() {
  loadConsoleEnvironment(resolve(projectRoot, "server/.env"));
}

export function logProject(log, mode, lectureName) {
  // 배포용 확장 프로그램의 버전을 사용자에게 표시한다.
  const { displayName, version } = JSON.parse(
    readFileSync(
      resolve(projectRoot, "extension/vscode-extension/package.json"),
      "utf8",
    ),
  );
  log.info(`${displayName} v${version} | ${mode}`);
  if (lectureName) log.info(`강의: ${lectureName}`);
}
