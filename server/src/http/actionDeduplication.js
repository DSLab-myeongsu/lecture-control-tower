// 동일 요청의 응답을 재사용하되 일시적으로 실패한 요청은 새로 처리한다.
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export function createActionDeduplication({
  ttlMs = 15 * 60_000,
  maxEntries = 8192,
  clock = Date.now,
} = {}) {
  const completed = new Map();
  const inFlight = new Map();

  function prune(now) {
    // 완료 순서대로 저장하므로 만료되지 않은 첫 항목에서 중단한다.
    for (const [key, entry] of completed) {
      if (entry.expiresAt > now) break;
      completed.delete(key);
    }
  }

  return {
    async execute(key, operation) {
      prune(clock());
      if (completed.has(key)) return completed.get(key).result;
      if (inFlight.has(key)) return inFlight.get(key);

      const pending = Promise.resolve().then(operation);
      inFlight.set(key, pending);
      try {
        const result = await pending;
        if (
          inFlight.get(key) === pending &&
          result.status < 500 &&
          !RETRYABLE_STATUS.has(result.status) &&
          ![404, 410].includes(result.status)
        ) {
          // 장시간 처리 및 Retry-After 이후에도 기존 응답을 재사용할 수 있도록 완료 시점 기준.
          completed.set(key, { result, expiresAt: clock() + ttlMs });
          while (completed.size > maxEntries)
            completed.delete(completed.keys().next().value);
        }
        return result;
      } finally {
        // clear() 이후 재등록된 동일 키의 작업은 건드리지 않는다.
        if (inFlight.get(key) === pending) inFlight.delete(key);
      }
    },
    clear() {
      completed.clear();
      inFlight.clear();
    },
  };
}
