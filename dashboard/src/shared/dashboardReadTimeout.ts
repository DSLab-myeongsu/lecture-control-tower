// 서버 도구 호출과 대용량 내보내기는 일반 조회보다 긴 응답 시간을 허용한다.
export const DASHBOARD_READ_TIMEOUT_MS = 10_000;
export const LIVE_SOURCE_TIMEOUT_MS = 45_000;
export const LOG_EXPORT_TIMEOUT_MS = 90_000;

// 화면 이동에 따른 취소와 네트워크 응답 제한을 동시에 적용한다.
export function dashboardReadSignal(
  signal?: AbortSignal,
  timeoutMs = DASHBOARD_READ_TIMEOUT_MS,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}
