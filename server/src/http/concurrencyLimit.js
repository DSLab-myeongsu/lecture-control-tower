// 대기 큐와 요청 종료·타임아웃 정리를 지원하는 경량 동시성 슬롯 제한기.
export function createRequestSlotLimiter({
  maxActive,
  maxQueued,
  queueTimeoutMs,
}) {
  let active = 0;
  let closed = false;
  const waitQueue = [];

  function acquire(response) {
    if (closed || response?.destroyed) return Promise.resolve(false);
    if (active < maxActive) {
      active++;
      return Promise.resolve(true);
    }
    if (waitQueue.length >= maxQueued) return Promise.resolve(false);
    return new Promise((resolve) => {
      const entry = { resolve, response, timer: null, onClose: null };
      const cancel = () => {
        const index = waitQueue.indexOf(entry);
        if (index !== -1) waitQueue.splice(index, 1);
        clearTimeout(entry.timer);
        response?.off?.("close", entry.onClose);
        resolve(false);
      };
      entry.onClose = cancel;
      entry.timer = setTimeout(cancel, queueTimeoutMs);
      entry.timer.unref?.();
      response?.once?.("close", entry.onClose);
      waitQueue.push(entry);
    });
  }

  function release() {
    if (closed) {
      active = Math.max(0, active - 1);
      return;
    }
    if (waitQueue.length > 0) {
      const entry = waitQueue.shift();
      clearTimeout(entry.timer);
      entry.response?.off?.("close", entry.onClose);
      entry.resolve(true);
      return;
    }
    active = Math.max(0, active - 1);
  }

  function close() {
    closed = true;
    while (waitQueue.length > 0) {
      const entry = waitQueue.shift();
      clearTimeout(entry.timer);
      entry.response?.off?.("close", entry.onClose);
      entry.resolve(false);
    }
  }

  return { acquire, release, close };
}
