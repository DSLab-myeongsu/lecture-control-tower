import { createLectureServer } from "../../server/src/app.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

// 실제 서버의 생성 옵션만 사용하며 운영 데이터·런타임 파일·터널을 열지 않는다.
const root = process.argv[2];
const developmentMode = process.argv[3] === "development";
const accessCode = randomUUID();
const server = createLectureServer({
  studentAccessCode: accessCode,
  dashboardAccessCode: randomUUID(),
  lectureName: "AI 에이전트",
  unifiedRunStorage: true,
  developmentMode,
  localCallArchive: true,
  surveyEnabled: true,
  activityLogFile: join(root, "activity.jsonl"),
  historyFile: join(root, "help.jsonl"),
  telemetryRoot: join(root, "telemetry"),
  layoutFile: join(root, "layout.json"),
  analysisSettingsFile: join(root, "analysis-settings.json"),
  surveyDatabase: join(root, "survey.jsonl"),
  logger: () => {},
  // 네트워크를 사용하지 않는 분석기 주입: 실제 진단 이력 수집/저장은 그대로 수행한다.
  errorAnalyzer: {
    configured: true,
    async analyze(_snapshot, { signal } = {}) {
      await delay(30, undefined, { signal });
      return {
        analysisId: randomUUID(),
        errorType: "NameError",
        estimatedCause: "모의 분석: 변수가 정의되지 않음",
        solution: "변수 선언 확인",
      };
    },
  },
});

let previousCpu = process.cpuUsage();
let previousTime = performance.now();
const sampler = setInterval(() => {
  const cpu = process.cpuUsage(previousCpu);
  const now = performance.now();
  previousCpu = process.cpuUsage();
  process.send?.({
    type: "sample",
    cpu: (cpu.user + cpu.system) / ((now - previousTime) * 10),
    rss: process.memoryUsage().rss,
    heap: process.memoryUsage().heapUsed,
  });
  previousTime = now;
}, 1000);
sampler.unref();

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(sampler);
  server.closeEventStreams();
  server.closeAllConnections();
  server.close(() => {
    process.exitCode = server.shutdownFailed ? 1 : 0;
    if (process.connected) process.disconnect();
  });
}
process.on("message", (message) => {
  if (message === "stop") stop();
});
process.on("disconnect", stop);
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
server.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
  stop();
});
server.listen(0, "127.0.0.1", () => {
  process.send?.({
    type: "ready",
    port: server.address().port,
    runId: server.runId,
    accessCode,
  });
});
