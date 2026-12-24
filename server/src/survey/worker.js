import { parentPort, workerData } from "node:worker_threads";
import { handleSurvey } from "./app.js";

// 설문 JSONL 저장 및 화면 생성은 실시간 통신 이벤트 루프와 분리한다.
const result = handleSurvey({
  ...workerData,
  body: Buffer.from(workerData.body),
});
if (result.body.length > 32 * 1024 * 1024)
  throw new Error("Survey response limit exceeded");
parentPort.postMessage(result);
