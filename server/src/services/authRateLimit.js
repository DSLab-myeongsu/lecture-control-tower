// 같은 출발지에서 반복되는 인증 실패만 제한하며 정상 세션 요청은 제한하지 않는다.
export function createAuthRateLimit({
  maxFailures = 20,
  windowMs = 60_000,
} = {}) {
  const failures = new Map();
  let nextPruneAt = 0;
  function prune(now) {
    if (now < nextPruneAt) return;
    nextPruneAt = now + Math.min(windowMs, 1000);
    for (const [key, value] of failures) {
      if (value.expiresAt <= now) failures.delete(key);
    }
  }
  return {
    retryAfter(key) {
      const now = Date.now();
      prune(now);
      const value = failures.get(key);
      if (value && value.expiresAt <= now) {
        failures.delete(key);
        return 0;
      }
      return value?.count >= maxFailures
        ? Math.ceil((value.expiresAt - now) / 1000)
        : 0;
    },
    fail(key) {
      const now = Date.now();
      prune(now);
      const previous = failures.get(key);
      if (previous && previous.expiresAt > now) previous.count++;
      else {
        failures.delete(key);
        if (failures.size >= 4096)
          failures.delete(failures.keys().next().value);
        failures.set(key, { count: 1, expiresAt: now + windowMs });
      }
    },
    reset(key) {
      failures.delete(key);
    },
    clear() {
      failures.clear();
    },
  };
}
export function authenticationSource(request, tunnel = false) {
  return tunnel && typeof request.headers["cf-connecting-ip"] === "string"
    ? request.headers["cf-connecting-ip"].slice(0, 64)
    : (request.socket.remoteAddress ?? "unknown");
}
