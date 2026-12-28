import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
const API_BASE = "https://openrouter.ai/api/v1";
const metadataCache = new WeakMap();
const CACHE_TTL_MS = 30000;

// 인증 정보별 성공 결과만 짧게 보존하며 실패 시 만료된 경로를 사용하지 않는다.
export async function checkAnalysisModels({
  apiKey,
  analysisModel,
  verificationModel,
  signal,
  fetchImpl = globalThis.fetch,
}) {
  signal?.throwIfAborted();
  const cacheKey = createHash("sha256")
    .update(JSON.stringify([apiKey.trim(), analysisModel, verificationModel]))
    .digest("hex");
  const cache = metadataCache.get(fetchImpl) ?? new Map();
  metadataCache.set(fetchImpl, cache);
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now())
    return structuredClone(cached.result);
  cache.delete(cacheKey);
  const request = async (path) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetchImpl(`${API_BASE}/${path}`, {
          headers: { Authorization: `Bearer ${apiKey.trim()}` },
          redirect: "error",
          signal: AbortSignal.any([
            ...(signal ? [signal] : []),
            AbortSignal.timeout(8000),
          ]),
        });
        if (!response.ok) {
          const error = new Error("Model metadata unavailable");
          error.permanent = response.status < 500 && response.status !== 429;
          throw error;
        }
        const payload = await response.json();
        const entries = Array.isArray(payload.data)
          ? payload.data
          : payload.data?.endpoints;
        if (!Array.isArray(entries)) throw new Error("Invalid model metadata");
        return entries;
      } catch (error) {
        if (attempt || error.permanent || signal?.aborted) throw error;
        await delay(250, undefined, { signal });
      }
    }
  };
  const [catalog, zdrEndpoints] = await Promise.all([
    request("models"),
    request("endpoints/zdr"),
  ]);
  const resolve = async (configured, needsTools) => {
    const entry = catalog.find((item) => item.id === configured);
    if (
      !entry ||
      (needsTools && !entry.supported_parameters?.includes("tools"))
    )
      throw new Error("Model unavailable");
    const identities = [
      ...new Set(
        [entry.id, entry.canonical_slug].filter(
          (value) =>
            typeof value === "string" &&
            /^[a-z0-9_.-]+\/[a-z0-9_.:-]+$/i.test(value),
        ),
      ),
    ];
    const routes = zdrEndpoints.filter((endpoint) =>
      identities.includes(endpoint.model_id),
    );
    if (!routes.length) throw new Error("ZDR route unavailable");
    if (
      needsTools &&
      !routes.some((endpoint) =>
        endpoint.supported_parameters?.includes("tools"),
      )
    ) {
      // ZDR 목록에 기능 정보가 없으면 모델별 엔드포인트의 동일 경로를 확인한다.
      const endpoints = await request(`models/${configured}/endpoints`);
      const routeKey = (endpoint) =>
        endpoint.tag ?? endpoint.endpoint_id ?? endpoint.id;
      if (
        !routes.some(
          (route) =>
            !Array.isArray(route.supported_parameters) &&
            routeKey(route) &&
            endpoints.some(
              (endpoint) =>
                routeKey(endpoint) === routeKey(route) &&
                endpoint.supported_parameters?.includes("tools"),
            ),
        )
      ) {
        throw new Error("ZDR tool route unavailable");
      }
    }
    return identities;
  };
  const result = {
    analysis: await resolve(analysisModel, true),
    ...(verificationModel
      ? { verification: await resolve(verificationModel, false) }
      : {}),
  };
  const contextLength = catalog.find(
    (item) => item.id === verificationModel,
  )?.context_length;
  if (Number.isSafeInteger(contextLength) && contextLength > 0)
    result.verificationContextLength = contextLength;
  signal?.throwIfAborted();
  if (cache.size >= 64) cache.delete(cache.keys().next().value);
  cache.set(cacheKey, {
    result: structuredClone(result),
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
  return result;
}
