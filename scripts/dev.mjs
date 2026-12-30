import { setTimeout as delay } from "node:timers/promises";
import { createProcessManager } from "./processes.mjs";
import {
  checkPort,
  validateServerEnvironment,
  getLectureName,
  startBackend,
} from "./runtime.mjs";
import { resolveNpmCli } from "./project-paths.mjs";
import { watchBuild } from "./watch-build.mjs";

import {
  configureConsole,
  createConsoleLogger,
  logProject,
} from "./console.mjs";

configureConsole();
const log = createConsoleLogger("Dev");
const processes = createProcessManager();
const dashboardUrl = "http://localhost:5173/dashboard/";
try {
  const serverEnv = validateServerEnvironment();
  logProject(log, "개발 환경", getLectureName(serverEnv));
  await checkPort(3000);
  await checkPort(5173);
  const npmCli = resolveNpmCli();
  const env = {
    ...process.env,
    NODE_ENV: "development",
  };
  const components = [
    {
      directory: "extension/chrome-extension",
      label: "Chrome",
      paths: [
        ...["src", "public", "entrypoints"].map((path) => ({
          path,
          recursive: true,
        })),
        {
          path: ".",
          files: [
            "build.mjs",
            "vite.config.mjs",
            "popup.html",
            "share.html",
            "instructor.html",
          ],
        },
      ],
    },
    {
      directory: "extension/vscode-extension",
      label: "VS Code",
      paths: [
        { path: "src", recursive: true },
        { path: "../../shared", files: ["console-format.cjs"] },
        { path: ".", files: ["package.json", "build.mjs", "tsconfig.json"] },
      ],
    },
  ];

  // 먼저 공용 확장 소스를 빌드한 후 변경 감시를 시작한다.
  for (const component of components) {
    const componentLog = createConsoleLogger(component.label);
    const build = () =>
      processes.run(
        [npmCli, "run", "dev"],
        component.directory,
        env,
        component.label,
      );
    await build();
    componentLog.info("개발용 빌드 완료 · 변경 감시");
    watchBuild({ ...component, processes, build });
  }
  await startBackend(processes, { development: true, skipPortCheck: true });
  processes.startService(["dev-server.mjs"], "dashboard", {
    label: "Dashboard",
    shutdownPipe: true,
    env,
  });

  let ready = false;
  for (let attempt = 0; attempt < 60 && !processes.isStopping(); attempt++) {
    try {
      const response = await fetch("http://127.0.0.1:5173/dashboard/", {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) ready = (await response.text()).includes("@vite/client");
      else await response.body?.cancel();
      if (ready) break;
    } catch {}
    if (attempt + 1 < 60 && !processes.isStopping()) await delay(500);
  }
  if (!ready) throw new Error("개발용 대시보드 실행 확인 실패");
  if (!processes.isStopping()) {
    createConsoleLogger("Dashboard").info(`실행 중: ${dashboardUrl}`);
    log.info("수강생 서버: http://127.0.0.1:3000");
    log.info(
      "Chrome 개발 로드 경로: extension/chrome-extension/.output/development/chrome-mv3",
    );
    log.info(
      "VS Code 개발 디버그 경로: extension/vscode-extension/dist/development",
    );
    log.info("개발 환경 준비 완료");
  }
} catch (error) {
  if (!processes.isStopping()) {
    log.error(error.message);
    processes.stop(1);
  }
}
