import { performance } from "node:perf_hooks";
import { createProcessManager } from "./processes.mjs";
import { resolveNpmCli } from "./project-paths.mjs";
import {
  configureConsole,
  createConsoleLogger,
  logProject,
} from "./console.mjs";
import {
  invalidateProductionBuild,
  recordProductionBuild,
  productionArtifacts,
} from "./artifacts.mjs";

configureConsole();
const log = createConsoleLogger("Build");
const processes = createProcessManager();
const startedAt = performance.now();
let completed = 0;
const components = [
  ["Dashboard", "dashboard", "build", productionArtifacts.dashboard],
  ["Chrome", "extension/chrome-extension", "build", productionArtifacts.chrome],
  [
    "VS Code",
    "extension/vscode-extension",
    "package",
    productionArtifacts.vscode,
  ],
];

try {
  logProject(log, "운영용 빌드");
  const npmCli = resolveNpmCli();
  await invalidateProductionBuild();
  const env = { ...process.env, NODE_ENV: "production" };
  await Promise.all(
    components.map(async ([label, directory, command, artifact]) => {
      const component = createConsoleLogger(label);
      const componentStart = performance.now();
      await processes.run([npmCli, "run", command], directory, env, label);
      if (processes.isStopping()) return;
      completed++;
      component.info(
        `빌드 성공 (${((performance.now() - componentStart) / 1000).toFixed(2)}s) · ${artifact}`,
      );
    }),
  );
  if (!processes.isStopping()) {
    await recordProductionBuild();
    log.info(
      `빌드 완료 | ${completed}/${components.length} 성공 | ${((performance.now() - startedAt) / 1000).toFixed(2)}s`,
    );
  }
} catch (error) {
  if (!processes.isStopping()) {
    log.error(error.message);
    log.error(`빌드 실패 | ${completed}/${components.length} 구성 요소 완료`);
    processes.stop(1);
  }
}
