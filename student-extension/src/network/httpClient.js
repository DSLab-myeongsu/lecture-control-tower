const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const FETCH_IMPLEMENTATION = "native-fetch";

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

function describeNetworkError(error, depth = 0) {
  if (!error || depth > 5) return undefined;
  const details = {};
  for (const key of [
    "name",
    "code",
    "errno",
    "syscall",
    "address",
    "port",
    "hostname",
  ]) {
    if (["string", "number"].includes(typeof error[key]))
      details[key] = error[key];
  }
  if (typeof error.message === "string") {
    details.message = error.message
      .replace(/(?:https?:\/\/)[^\s]+/gi, "[URL omitted]")
      .slice(0, 500);
  }
  if (error.cause) details.cause = describeNetworkError(error.cause, depth + 1);
  if (Array.isArray(error.errors))
    details.errors = error.errors
      .slice(0, 12)
      .map((item) => describeNetworkError(item, depth + 1));
  return details;
}

// 프록시/CA 환경 변수는 값이 아니라 설정 여부만 남긴다.
function fetchEnvironment() {
  const environmentFlags = {};
  for (const name of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ]) {
    environmentFlags[name] = Boolean(process.env[name]);
  }
  return {
    fetchAvailable: typeof globalThis.fetch === "function",
    fetchImplementation: FETCH_IMPLEMENTATION,
    globalFetchAvailable: typeof globalThis.fetch === "function",
    dispatcher: "runtime-default",
    platform: process.platform,
    architecture: process.arch,
    nodeVersion: process.versions.node,
    electronVersion: process.versions.electron ?? null,
    undiciVersion: process.versions.undici ?? null,
    bundledUndiciVersion: process.versions.undici ?? null,
    opensslVersion: process.versions.openssl ?? null,
    environmentFlags,
    systemCaEnabledByEnv: process.env.NODE_USE_SYSTEM_CA === "1",
    envProxyEnabledByEnv: process.env.NODE_USE_ENV_PROXY === "1",
    tlsVerificationDisabledByEnv:
      process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0",
  };
}

async function requestJson(
  address,
  {
    method = "GET",
    headers = {},
    body,
    timeoutMs = 10000,
    signal,
    onProgress = () => {},
  } = {},
) {
  const target = new URL(address);
  if (
    !["http:", "https:"].includes(target.protocol) ||
    target.username ||
    target.password
  )
    throw new Error("유효한 HTTP 또는 HTTPS 주소가 필요합니다.");
  const startedAt = performance.now();
  const controller = new AbortController();
  const abortRequest = () => controller.abort();
  if (signal?.aborted) abortRequest();
  else signal?.addEventListener("abort", abortRequest, { once: true });
  let phase = "fetch_start";
  let responseBytes = 0;
  const metadata = {
    clientRequestId: randomUUID(),
    transport: "fetch",
    fetchImplementation: FETCH_IMPLEMENTATION,
    dispatcher: "runtime-default",
    undiciVersion: process.versions.undici ?? null,
    method,
    endpoint: target.origin + target.pathname,
    timeoutMs,
    requestBytes:
      typeof body === "string" || Buffer.isBuffer(body)
        ? Buffer.byteLength(body)
        : 0,
  };
  const elapsed = () => Math.round(performance.now() - startedAt);
  const report = (stage, details = {}) => {
    try {
      onProgress(stage, { ...metadata, elapsedMs: elapsed(), ...details });
    } catch {
      /* 진단 실패가 통신을 중단하지 않도록 한다. */
    }
  };
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    report("fetch_started");
    if (typeof globalThis.fetch !== "function")
      throw Object.assign(
        new Error("현재 VS Code 확장 호스트가 Fetch API를 지원하지 않습니다."),
        { code: "FETCH_UNAVAILABLE" },
      );
    // 인증서 검증을 유지하고 환경에서 이미 검증이 해제된 경우에도 요청하지 않는다.
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")
      throw Object.assign(
        new Error("TLS 인증서 검증 해제 설정을 제거하세요."),
        { code: "TLS_VERIFICATION_DISABLED" },
      );
    phase = "awaiting_headers";
    const response = await globalThis.fetch(target.href, {
      method,
      headers: {
        Accept: "application/json",
        ...headers,
        "X-LCT-Request-Id": metadata.clientRequestId,
      },
      body,
      signal: controller.signal,
      redirect: "manual",
    });
    Object.assign(metadata, {
      statusCode: response.status,
      serverRequestId: response.headers.get("x-request-id"),
      cloudflareRay: response.headers.get("cf-ray"),
      contentType: response.headers.get("content-type"),
      server: response.headers.get("server"),
    });
    phase = "reading_body";
    report("response_headers");
    const chunks = [];
    if (response.body) {
      for await (const chunk of response.body) {
        responseBytes += chunk.byteLength;
        if (responseBytes > MAX_RESPONSE_BYTES) {
          controller.abort();
          throw Object.assign(new Error("서버 응답이 64 MiB를 초과했습니다."), {
            code: "RESPONSE_TOO_LARGE",
          });
        }
        chunks.push(Buffer.from(chunk));
      }
    }
    const responseBody = Buffer.concat(chunks).toString("utf8");
    report("response_completed", { responseBytes });
    return {
      status: response.status,
      ok: response.ok,
      retryAfter: response.headers.get("retry-after"),
      transport: "fetch",
      diagnostic: { ...metadata, responseBytes, elapsedMs: elapsed() },
      json: async () => {
        try {
          return JSON.parse(responseBody);
        } catch {
          throw Object.assign(
            new Error("서버 응답이 유효한 JSON이 아닙니다."),
            {
              code: "INVALID_JSON_RESPONSE",
              diagnostic: {
                ...metadata,
                phase: "parse_json",
                responseBytes,
                elapsedMs: elapsed(),
              },
            },
          );
        }
      },
    };
  } catch (cause) {
    const error = timedOut
      ? Object.assign(new Error(`서버 응답 시간 초과 (${timeoutMs}ms)`), {
          code: "ETIMEDOUT",
          cause,
        })
      : cause;
    error.diagnostic = {
      ...metadata,
      phase,
      responseBytes,
      elapsedMs: elapsed(),
      errorChain: describeNetworkError(error),
    };
    report("fetch_failed", error.diagnostic);
    throw error;
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", abortRequest);
  }
}

module.exports = { requestJson, fetchEnvironment, describeNetworkError };
