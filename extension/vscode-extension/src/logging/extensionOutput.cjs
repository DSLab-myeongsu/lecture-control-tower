const { formatConsoleLine } = require("./console-format.cjs");

const EVENT_MESSAGES = {
  extension_activated: "확장 프로그램 활성화",
  extension_log_write_failed: "진단 로그 저장 실패",
  session_connected: "수강생 VS Code 연결",
  connection_restored: "서버 연결 복구",
  local_session_closed: "로컬 세션 종료",
  session_restore_failed: "세션 복원 실패",
  session_storage_failed: "세션 저장 실패",
  session_storage_clear_failed: "세션 저장 정보 정리 실패",
  heartbeat_failed: "하트비트 전송 실패",
  realtime_request_failed: "실시간 요청 실패",
  http_request_failed: "HTTP 요청 실패",
  disconnect_unconfirmed: "연결 해제 확인 실패",
  editor_window_focus_failed: "VS Code 창 활성화 실패",
  practice_workspace_open_failed: "실습 폴더 열기 실패",
  agent_tool_result_not_accepted: "AI 분석 도구 결과 수신 거부",
  agent_tool_delivery_failed: "AI 분석 도구 결과 전송 실패",
  help_capture_failed: "조교 호출 실습 상황 수집 실패",
  work_collector_start_failed: "실습 정보 수집기 시작 실패",
  work_collector_dispose_failed: "실습 정보 수집기 종료 실패",
  snapshot_queue_write_failed: "스냅샷 대기열 저장 실패",
  work_snapshot_rejected: "실습 정보 전송 거부",
  work_delivery_failed: "실습 정보 전송 실패",
  work_snapshot_event_failed: "실습 정보 수집 이벤트 처리 실패",
  work_capture_queue_limit: "실습 정보 수집 대기열 한도 초과",
  work_tool_collection_failed: "실습 정보 조회 실패",
  terminal_snapshot_collection_failed: "터미널 정보 수집 실패",
  work_collection_scope_unavailable: "실습 정보 수집 범위 확인 필요",
  terminal_execution_api_unavailable: "터미널 실행 이벤트 API 사용 불가",
  terminal_execution_skipped: "터미널 실행 수집 제외",
  terminal_execution_started: "터미널 실행 이벤트 수신",
  terminal_execution_ended: "터미널 종료 이벤트 수신",
  work_snapshot_collection_failed: "실습 정보 수집 실패",
  work_snapshot_captured: "실습 정보 수집 완료",
  work_recovery_file_exhausted: "실습 파일 복구 재시도 한도 초과",
  work_save_observed: "실습 파일 저장 감지",
  initial_diagnostics_failed: "초기 진단 정보 수집 실패",
  powershell_shell_integration_unavailable: "PowerShell 셸 통합 확인 실패",
  powershell_recovery_copy_failed: "PowerShell 셸 통합 복구 명령 복사 실패",
  powershell_existing_terminal_check_started:
    "기존 PowerShell 터미널 상태 검사",
  powershell_existing_terminal_busy: "기존 PowerShell 터미널 작업 종료 대기",
  powershell_existing_terminal_recovery_started:
    "기존 PowerShell 터미널 복구 시작",
  powershell_terminal_recreated: "PowerShell 터미널 자동 재생성 완료",
  powershell_terminal_recreation_failed: "PowerShell 터미널 재생성 실패",
  powershell_terminal_recreation_unverified:
    "새 PowerShell 셸 통합 확인 실패 · 기존 터미널 유지",
  powershell_policy_inspection_failed: "PowerShell 실행 정책 확인 실패",
  powershell_group_policy_restricted:
    "PowerShell 그룹 정책 제한 · 기존 터미널 유지",
  powershell_shell_integration_auto_recovery_sent:
    "PowerShell 셸 통합 자동 복구 요청",
  powershell_auto_recovery_failed: "PowerShell 셸 통합 자동 복구 실패",
  powershell_shell_integration_recovered: "PowerShell 셸 통합 복구",
  powershell_shell_integration_disabled: "PowerShell 셸 통합 비활성화",
  powershell_environment_cleanup_failed: "PowerShell 환경 변수 정리 실패",
  powershell_environment_initialization_failed: "PowerShell 환경 초기화 실패",
  powershell_environment_api_unavailable: "PowerShell 환경 API 사용 불가",
  powershell_environment_registration_failed: "PowerShell 환경 변수 등록 실패",
};

function formatExtensionOutputLine(entry) {
  const { timestamp, level, event, ...details } = entry;
  // 상세 객체는 기존 JSONL 파일에 보존하고 출력 창에는 한 줄 진단만 표시한다.
  const fields = Object.entries(details)
    .filter(
      ([, value]) =>
        ["string", "number", "boolean"].includes(typeof value) && value !== "",
    )
    .map(([key, value]) => `${key}=${value}`);
  const message = [EVENT_MESSAGES[event] ?? event, ...fields].join(" · ");
  return formatConsoleLine({ timestamp, level, module: "VS Code", message });
}

module.exports = { formatExtensionOutputLine };
