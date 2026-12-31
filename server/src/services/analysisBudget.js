import { onWorkerResult } from "../workerMessages.js";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { Worker } from "node:worker_threads";

const MODELS_URL = "https://openrouter.ai/api/v1/models";
const QUOTE_TTL_MS = 5 * 60_000;

export const MAX_OUTPUT_TOKENS = 2048;

// 큰 스냅샷의 토큰 계산은 별도 워커 풀에서 수행해 대시보드/학생 통신을 막지 않는다.
const pendingTokenCounts = new Map();
const idleTokenWorkers = [];
const idleTokenCleanups = new WeakMap();
const activeTokenWorkers = new Set();
const MAX_IDLE_TOKEN_WORKERS = 2;

function detachIdleTokenWorker(worker) {
  const detach = idleTokenCleanups.get(worker);
  if (detach) {
    idleTokenCleanups.delete(worker);
    detach();
  }
}

function runTokenWorker(packet) {
  return new Promise((resolve, reject) => {
    let worker = idleTokenWorkers.pop();
    if (worker) {
      detachIdleTokenWorker(worker);
      worker.ref();
    } else {
      try {
        worker = new Worker(
          new URL("./analysisTokenWorker.js", import.meta.url),
        );
      } catch (error) {
        reject(error);
        return;
      }
    }
    activeTokenWorkers.add(worker);
    let settled = false;
    const cleanup = () => {
      activeTokenWorkers.delete(worker);
      removeResultListener();
      worker.off("error", onError);
      worker.off("exit", onExit);
      clearTimeout(timeout);
    };
    const finish = (error, value, reusable = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (reusable && idleTokenWorkers.length < MAX_IDLE_TOKEN_WORKERS) {
        const onIdleFailure = () => {
          const index = idleTokenWorkers.indexOf(worker);
          if (index === -1) return;
          idleTokenWorkers.splice(index, 1);
          detachIdleTokenWorker(worker);
          void worker.terminate().catch(() => {});
        };
        worker.once("error", onIdleFailure);
        worker.once("exit", onIdleFailure);
        idleTokenCleanups.set(worker, () => {
          worker.off("error", onIdleFailure);
          worker.off("exit", onIdleFailure);
        });
        worker.unref();
        idleTokenWorkers.push(worker);
      } else {
        void worker.terminate().catch(() => {});
      }
      if (error) reject(error);
      else resolve(value);
    };
    const onMessage = (value) => finish(null, value, true);
    const onError = (error) => finish(error, null, false);
    const onExit = (code) =>
      finish(
        new Error(`Token counting worker exited without result (${code})`),
        null,
        false,
      );
    const removeResultListener = onWorkerResult(worker, onMessage);
    worker.once("error", onError);
    worker.once("exit", onExit);
    const timeout = setTimeout(
      () => finish(new Error("Token counting worker timed out"), null, false),
      15000,
    );
    timeout.unref?.();
    try {
      worker.postMessage(packet);
    } catch (error) {
      finish(error, null, false);
    }
  });
}

export function countInputTokens(messages, model) {
  // 원문 대신 해시를 보관하고 동일 입력의 계산 결과를 제한적으로 재사용한다.
  const key = createHash("sha256")
    .update(JSON.stringify([model, messages]))
    .digest("hex");
  if (pendingTokenCounts.has(key)) return pendingTokenCounts.get(key);
  const result = runTokenWorker({ messages, model });
  pendingTokenCounts.set(key, result);
  if (pendingTokenCounts.size > 64)
    pendingTokenCounts.delete(pendingTokenCounts.keys().next().value);
  result.catch(() => {
    if (pendingTokenCounts.get(key) === result) pendingTokenCounts.delete(key);
  });
  return result;
}

function nonnegativePrice(value) {
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    String(value).trim() === ""
  )
    return null;
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 ? price : null;
}

export function createPricingLookup(fetchImpl = globalThis.fetch) {
  let catalog = null;
  let expires = 0;
  let pending = null;
  return async (model) => {
    try {
      if (!catalog || Date.now() >= expires) {
        // 공개 가격 목록만 요청한다. 학생 데이터나 API 키는 전송하지 않는다.
        pending ??= (async () => {
          const response = await fetchImpl(MODELS_URL, {
            signal: AbortSignal.timeout(8000),
            redirect: "error",
          });
          if (!response.ok) throw new Error("Model catalog unavailable");
          const data = await response.json();
          if (!Array.isArray(data.data))
            throw new Error("Invalid model catalog");
          catalog = data.data;
          expires = Date.now() + QUOTE_TTL_MS;
        })().finally(() => {
          pending = null;
        });
        await pending;
      }
      return catalog.find((entry) => entry.id === model)?.pricing ?? null;
    } catch {
      return null;
    }
  };
}

export function estimateCost(inputTokens, pricing) {
  const promptPrice = nonnegativePrice(pricing?.prompt);
  const completionPrice = nonnegativePrice(pricing?.completion);
  const requestPrice =
    pricing?.request == null ? 0 : nonnegativePrice(pricing.request);
  const inputCostUsd = promptPrice === null ? null : inputTokens * promptPrice;
  const estimatedCostUsd =
    inputCostUsd === null || completionPrice === null || requestPrice === null
      ? null
      : inputCostUsd + MAX_OUTPUT_TOKENS * completionPrice + requestPrice;
  return {
    inputCostUsd,
    estimatedCostUsd,
    estimatedOutputTokens: MAX_OUTPUT_TOKENS,
  };
}

// 승인은 서버 실행, 학생 세션, 스냅샷, 실제 요청 본문 및 현재 설정값에 묶는다.
// 원본 요청을 서버에 추가 보관하지 않고도 변조/다른 스냅샷 재사용을 방지한다.
export function createAnalysisBudget({
  countTokens = countInputTokens,
  lookupPricing = createPricingLookup(),
} = {}) {
  const secret = randomBytes(32);
  const sign = (fingerprint, expiry) =>
    createHmac("sha256", secret)
      .update(`${fingerprint}:${expiry}`)
      .digest("hex");
  function approved(token, fingerprint) {
    if (typeof token !== "string" || !/^\d{13}\.[a-f0-9]{64}$/.test(token))
      return false;
    const [expiry, signature] = token.split(".");
    if (Number(expiry) <= Date.now()) return false;
    return timingSafeEqual(
      Buffer.from(signature, "hex"),
      Buffer.from(sign(fingerprint, expiry), "hex"),
    );
  }
  return async ({
    requestBody,
    messages,
    model,
    getMaxInputTokens,
    getMaxTotalInputTokens,
    cumulativeInputTokens = 0,
    scope,
    confirmationToken,
    onMeasured,
  }) => {
    const { inputTokens, countingMethod } = await countTokens(messages, model);
    if (!Number.isSafeInteger(inputTokens) || inputTokens < 0)
      throw new Error("Invalid token count");
    const maxInputTokens = getMaxInputTokens();
    const maxTotalInputTokens =
      getMaxTotalInputTokens?.() ?? Number.MAX_SAFE_INTEGER;
    const projectedTotalInputTokens = cumulativeInputTokens + inputTokens;
    onMeasured?.(inputTokens);
    const exceedsRequest = inputTokens > maxInputTokens;
    const exceedsTotal = projectedTotalInputTokens > maxTotalInputTokens;
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          scope,
          maxInputTokens,
          maxTotalInputTokens,
          cumulativeInputTokens,
          inputTokens,
          countingMethod,
        }),
      )
      .update(requestBody)
      .digest("hex");
    if (
      (!exceedsRequest && !exceedsTotal) ||
      approved(confirmationToken, fingerprint)
    )
      return null;
    const pricing = await lookupPricing(model);
    const expiry = Date.now() + QUOTE_TTL_MS;
    return {
      code: "AI_INPUT_TOKEN_LIMIT_EXCEEDED",
      inputTokens,
      maxInputTokens,
      cumulativeInputTokens,
      projectedTotalInputTokens,
      maxTotalInputTokens,
      exceedsRequest,
      exceedsTotal,
      countingMethod,
      model,
      ...estimateCost(inputTokens, pricing),
      confirmationToken: `${expiry}.${sign(fingerprint, expiry)}`,
      expiresAt: expiry,
    };
  };
}

export function closeAnalysisTokenWorkers() {
  while (idleTokenWorkers.length > 0) {
    const worker = idleTokenWorkers.pop();
    detachIdleTokenWorker(worker);
    void worker.terminate().catch(() => {});
  }
  for (const worker of [...activeTokenWorkers]) {
    activeTokenWorkers.delete(worker);
    void worker.terminate().catch(() => {});
  }
}
