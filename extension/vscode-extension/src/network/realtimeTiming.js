const FALLBACK_HEARTBEAT_MS = 3000;
const REALTIME_HEARTBEAT_MS = 10000;
const REALTIME_IDLE_TIMEOUT_MS = 35000;

// 지터로 동시에 연결한 수강생의 요청과 재연결 시점을 분산한다.
function heartbeatDelay(adaptive, random = Math.random) {
  const interval = adaptive ? REALTIME_HEARTBEAT_MS : FALLBACK_HEARTBEAT_MS;
  return interval + random() * 1000 - 500;
}

function realtimeRetryDelay(failures, random = Math.random) {
  const maximum = Math.min(30000, 5000 * 2 ** Math.min(failures - 1, 3));
  return maximum / 2 + (random() * maximum) / 2;
}

module.exports = {
  FALLBACK_HEARTBEAT_MS,
  REALTIME_IDLE_TIMEOUT_MS,
  heartbeatDelay,
  realtimeRetryDelay,
};
