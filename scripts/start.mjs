import { createProcessManager } from "./processes.mjs";
import {
  validateServerEnvironment,
  getLectureName,
  startBackend,
} from "./runtime.mjs";
import { verifyProductionBuild } from "./artifacts.mjs";
import { connectPublicTunnel } from "./cloudflare-tunnel.mjs";
import { PRODUCTION_SERVER_URL } from "../extension/chrome-extension/src/server-origins.js";

import {
  configureConsole,
  createConsoleLogger,
  logProject,
} from "./console.mjs";

configureConsole();
const log = createConsoleLogger("Production");
const processes = createProcessManager();
try {
  const env = validateServerEnvironment();
  logProject(log, "운영 환경", getLectureName(env));
  await verifyProductionBuild();
  log.info("운영용 빌드 검증 완료 · 기존 결과물 사용");
  const runId = await startBackend(processes);
  await connectPublicTunnel({
    expectedRunId: runId,
    tunnelToken: env.CLOUDFLARE_TUNNEL_TOKEN,
    startService: processes.startService,
    isStopping: processes.isStopping,
  });
  if (!processes.isStopping()) {
    createConsoleLogger("Cloudflare").info("고정 도메인 연결 완료");
    createConsoleLogger("Dashboard").info(
      `접속 주소: ${PRODUCTION_SERVER_URL}/dashboard/`,
    );
    log.info("로컬 대시보드: http://localhost:3000/dashboard/");
    log.info(`수강생 서버: ${PRODUCTION_SERVER_URL}`);
    log.info("운영 환경 준비 완료");
  }
} catch (error) {
  if (!processes.isStopping()) {
    log.error(error.message);
    processes.stop(1);
  }
}
