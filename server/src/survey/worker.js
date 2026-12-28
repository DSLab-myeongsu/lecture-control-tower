import { resolve as resolvePath } from "node:path";
import { postWorkerResult } from "../workerMessages.js";
import { parentPort } from "node:worker_threads";
import { handleSurvey } from "./app.js";
import { openSurveyStore } from "./database.js";

const MAX_CACHED_STORES = 8;
const storeCache = new Map();

function getCachedStore(database) {
  const key = resolvePath(database);
  const existing = storeCache.get(key);
  if (existing) {
    storeCache.delete(key);
    storeCache.set(key, existing);
    return existing;
  }
  if (storeCache.size >= MAX_CACHED_STORES) {
    const oldestKey = storeCache.keys().next().value;
    const oldestStore = storeCache.get(oldestKey);
    storeCache.delete(oldestKey);
    oldestStore?.close();
  }
  const store = openSurveyStore(key);
  storeCache.set(key, store);
  return store;
}

// 설문 JSONL 저장 및 화면 생성은 실시간 통신 이벤트 루프와 분리한다.
// 워커를 재사용해 openSurveyStore() 캐시와 모듈 로드를 유지한다.
async function runSurvey(packet) {
  try {
    const result = await handleSurvey({
      ...packet,
      body: Buffer.from(packet.body),
      openStore: getCachedStore,
    });
    if (result.body.length > 32 * 1024 * 1024)
      throw new Error("Survey response limit exceeded");
    postWorkerResult(parentPort, { ok: true, result });
  } catch (error) {
    postWorkerResult(parentPort, {
      ok: false,
      status: error.status,
      message: error.message || "Survey processing failed",
    });
  }
}

parentPort.on("message", runSurvey);
