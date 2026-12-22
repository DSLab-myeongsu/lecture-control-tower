const ANALYSIS_ENDPOINT = "/api/dashboard/error-analysis";
const JOB_ENDPOINT = `${ANALYSIS_ENDPOINT}/job`;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const RECOVERY_WINDOW_MS = 50_000;

function retryAfterMs(value: string | null) {
  if (value === null) return 0;
  const seconds = Number(value);
  return (
    Math.max(
      0,
      Number.isFinite(seconds)
        ? seconds * 1000
        : Date.parse(value) - Date.now(),
    ) || 0
  );
}

function waitForPoll(delayMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", abort, { once: true });
  });
}

// 요청 ID를 유지하여 응답 유실 시에도 동일 분석을 중복 실행하지 않는다.
export async function runAnalysisJob(payload: object, signal: AbortSignal) {
  const jobId = crypto.randomUUID();
  const deadline = Date.now() + 610_000;
  let accepted = false;
  let terminal = false;
  let lastContact = Date.now();
  let failures = 0;
  try {
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      let retryAfter = 0;
      try {
        const response = await fetch(
          accepted
            ? `${JOB_ENDPOINT}?${new URLSearchParams({ jobId })}`
            : ANALYSIS_ENDPOINT,
          {
            ...(accepted
              ? { cache: "no-store" as const }
              : {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ ...payload, jobId }),
                }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          },
        );
        // 완료된 분석 자체의 오류와 프록시의 일시적인 오류를 구분한다.
        if (
          RETRYABLE_STATUS.has(response.status) &&
          response.headers.get("X-LCT-Analysis-State") !== "completed"
        ) {
          retryAfter = retryAfterMs(response.headers.get("Retry-After"));
          await response.body?.cancel();
          throw Error(`AI 분석 통신 오류: HTTP ${response.status}`);
        }
        // 프록시의 일시적인 HTML 오류 응답은 다음 조회에서 복구한다.
        const data = await response.json();
        if (response.status !== 202) {
          terminal = true;
          return { response, data };
        }
        accepted = true;
        lastContact = Date.now();
        failures = 0;
      } catch (error) {
        if (signal.aborted || Date.now() - lastContact >= RECOVERY_WINDOW_MS)
          throw error;
        failures++;
      }
      const remaining = Math.min(
        deadline - Date.now(),
        failures ? RECOVERY_WINDOW_MS - (Date.now() - lastContact) : Infinity,
      );
      const backoff = Math.min(1000 * 2 ** Math.min(failures, 3), 8000);
      const delay = failures
        ? Math.max(retryAfter, backoff * (0.75 + Math.random() * 0.25))
        : 1000;
      // 서버의 조회 lease보다 먼저 복구 또는 취소를 결정한다.
      if (remaining <= 0 || (failures && delay >= remaining))
        throw Error("AI 분석 연결을 복구하지 못했습니다.");
      await waitForPoll(Math.min(delay, remaining), signal);
    }
    throw Error("AI 분석 응답 시간이 초과되었습니다.");
  } finally {
    if (!terminal) {
      // 화면 이동이나 연결 복구 실패 시 작업을 명시적으로 취소한다.
      void fetch(JOB_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId }),
        keepalive: true,
      }).catch(() => {});
    }
  }
}
