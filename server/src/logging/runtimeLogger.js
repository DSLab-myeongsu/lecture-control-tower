import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import {
  LOG_LEVELS as LEVELS,
  formatConsoleLine,
  isJsonFormat,
  isVerbose,
  redactMessageSecrets,
  resolveLogLevel,
  useColor,
} from "../../../shared/console-logger.mjs";
import { seatNumberText } from "../../../shared/seat-number.mjs";

const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_STRING_LENGTH = 300;

const SAFE_FIELDS = new Set([
  "seatId",
  "seatNumber",
  "snapshotId",
  "analysisId",
  "detail",
  "requestId",
  "revision",
  "seats",
  "dashboards",
  "code",
  "method",
  "address",
  "port",
  "statusCode",
  "durationMs",
  "endpoint",
  "clientRequestId",
  "stage",
  "errorType",
  "filePath",
  "syscall",
  "reason",
  "trigger",
  "sourceCount",
  "projectFileCount",
  "inputTokens",
  "maxInputTokens",
  "action",
  "bufferedAmount",
  "count",
  "droppedCount",
  "retentionDays",
]);

function sanitizeFields(fields) {
  const result = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!SAFE_FIELDS.has(key)) continue;
    const type = typeof value;
    if (type !== "string" && type !== "number" && type !== "boolean") continue;
    if (type === "string" && value.length === 0) continue;
    result[key] =
      type === "string"
        ? redactMessageSecrets(value).slice(0, MAX_STRING_LENGTH)
        : value;
  }
  return result;
}

function extractClientRequestId(header) {
  return typeof header === "string" && UUID_PATTERN.test(header)
    ? header
    : undefined;
}

const MESSAGES = {
  server_started: "서버 실행 중",
  server_stopped: "서버 종료 완료",
  server_shutdown_cleanup_failed: "서버 종료 리소스 정리 실패",
  server_shutdown_incomplete: "서버 종료 완료 · 정리 실패 항목 있음",
  server_error: "서버 오류",
  dashboard_connected: "대시보드 연결",
  dashboard_disconnected: "대시보드 연결 해제",
  student_connected: "수강생 연결",
  student_disconnected: "수강생 연결 해제",
  student_recovery_released: "재접속 대기 종료",
  student_connection_response_aborted: "연결 응답 중단",
  seat_layout_updated: "좌석 배치 변경",
  help_requested: "조교 호출",
  help_started: "조교 지원 시작",
  help_completed: "조교 지원 완료",
  help_requeued: "조교 호출 대기열 복귀",
  help_cancelled: "조교 호출 취소",
  help_record_updated: "지원 기록 수정",
  help_capture_labeled: "지원 캡처 분류",
  work_snapshot_stored: "실습 정보 갱신",
  work_snapshot_rejected: "실습 정보 수집 거부",
  work_request_rejected: "실습 정보 요청 거부",
  invalid_telemetry: "유효하지 않은 실습 정보",
  ai_analysis_confirmation_required: "AI 오류 분석 확인 필요",
  ai_analysis_completed: "AI 오류 분석 완료",
  ai_analysis_failed: "AI 오류 분석 실패",
  automatic_analysis_failed: "자동 오류 분석 실패",
  ai_diagnosis_snapshot_capture_failed: "오류 진단 스냅샷 저장 실패",
  activity_log_write_failed: "활동 기록 저장 실패",
  telemetry_link_failed: "실습 정보 연결 실패",
  help_session_finalize_failed: "지원 세션 종료 실패",
  saved_seat_layout_invalid: "저장된 좌석 배치가 유효하지 않음",
  development_editor_launch_failed: "개발용 VS Code 실행 실패",
  http_dispatch_failed: "HTTP 요청 처리 실패",
  http_action_failed: "HTTP 작업 처리 실패",
  request_failed: "요청 처리 실패",
  upload_cleanup_failed: "업로드 임시 파일 정리 실패",
  runtime_log_write_failed: "런타임 로그 저장 실패",
  runtime_journal_dropped: "런타임 로그 일부 생략",
  realtime_action_failed: "실시간 작업 처리 실패",
  realtime_snapshot_fallback: "실시간 스냅샷 폴백 전환",
  realtime_backpressure_disconnect: "실시간 전송 버퍼 초과로 연결 종료",
  realtime_rpc_overloaded: "실시간 요청 동시 처리 한도 초과",
  survey_request_failed: "설문 요청 처리 실패",
  handout_prepare_failed: "추가 자료 준비 실패",
  dashboard_login_succeeded: "원격 대시보드 로그인 성공",
  dashboard_login_failed: "원격 대시보드 로그인 실패",
  instructor_login_succeeded: "강사 로그인 성공",
  instructor_login_failed: "강사 로그인 실패",
  instructor_question_completed: "강사 질문 답변 완료",
  old_run_directories_detected: "오래된 실행 로그 디렉터리 감지",
  instructor_extension_allowlist_missing:
    "강사 확장 ID 허용 목록(INSTRUCTOR_EXTENSION_IDS) 미설정",
};
const EXPECTED_HTTP_CODES = new Set(["SERVER_RUN_CHANGED", "UNSUPPORTED_FILE"]);
const CONSOLE_DEBUG_EVENTS = new Set([
  "student_recovery_released",
  "dashboard_connected",
  "dashboard_disconnected",
  "seat_layout_updated",
  "help_record_updated",
  "help_capture_labeled",
]);

function consoleLevel(entry) {
  // 저장·전송되는 이벤트의 수준은 그대로 두고 예상된 상태 변경만 콘솔에서 낮춘다.
  if (CONSOLE_DEBUG_EVENTS.has(entry.event)) return "debug";
  if (
    entry.event === "http_request_completed" ||
    entry.event === "realtime_action_failed"
  ) {
    if (entry.statusCode >= 500) return "error";
    if (EXPECTED_HTTP_CODES.has(entry.code)) return "debug";
  }
  return entry.level;
}

function consoleMessage(entry, verbose) {
  if (verbose) {
    const metadata = Object.entries(entry)
      .filter(
        ([key, value]) =>
          !["timestamp", "level", "event"].includes(key) &&
          value !== undefined &&
          value !== null &&
          value !== "",
      )
      .map(
        ([key, value]) =>
          `${key}=${typeof value === "string" && /[\s="]/.test(value) ? JSON.stringify(value) : value}`,
      );
    return [entry.event, ...metadata].join(" ");
  }
  if (entry.event === "http_request_completed") {
    return [
      `HTTP ${entry.statusCode}`,
      [entry.method, entry.endpoint].filter(Boolean).join(" "),
      entry.code,
      entry.durationMs != null ? `${entry.durationMs}ms` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  return [
    MESSAGES[entry.event] ?? entry.event.replaceAll("_", " "),
    entry.seatNumber != null
      ? `좌석 ${seatNumberText(entry.seatId, entry.seatNumber)}`
      : entry.seatId,
    entry.dashboards != null ? `연결 ${entry.dashboards}개` : "",
    entry.seats != null ? `좌석 ${entry.seats}개` : "",
    entry.count != null ? `${entry.count}개` : "",
    entry.retentionDays != null ? `기준 ${entry.retentionDays}일` : "",
    entry.address && entry.port != null
      ? `http://${entry.address}:${entry.port}`
      : "",
    entry.code,
    entry.reason,
    entry.detail,
    entry.action,
    entry.bufferedAmount != null ? `버퍼 ${entry.bufferedAmount}B` : "",
    entry.stage,
    entry.errorType,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function formatConsoleLogEntry(
  entry,
  {
    verbose = false,
    color = false,
    level = consoleLevel(entry),
    suffix = "",
  } = {},
) {
  return formatConsoleLine(
    {
      timestamp: entry.timestamp,
      level,
      module: "Server",
      message: consoleMessage(entry, verbose) + suffix,
    },
    { color },
  );
}

// 콘솔과 파일 로그에 동일한 제한 윈도우 및 최대 키 개수를 적용한다.
function createRepeatTracker(maxEntries = 256) {
  const recent = new Map();
  return (key, timestamp, windowMs) => {
    const previous = recent.get(key);
    if (previous && timestamp - previous.timestamp < windowMs) {
      previous.suppressed++;
      return { emit: false, droppedCount: 0 };
    }
    const droppedCount = previous?.suppressed ?? 0;
    recent.delete(key);
    recent.set(key, { timestamp, suppressed: 0 });
    if (recent.size > maxEntries) recent.delete(recent.keys().next().value);
    return { emit: true, droppedCount };
  };
}

// 동일한 HTTP 경고 및 반복 오류 출력을 제한한다. JSON·상세 모드는 모든 이벤트를 유지한다.
export function createConsoleLogSink({
  environment = process.env,
  level: configuredLevel,
  stdout = process.stdout,
  stderr = process.stderr,
  now = Date.now,
  repeatWindowMs = 30_000,
} = {}) {
  const trackRepeat = createRepeatTracker();
  const normalizedConfiguredLevel =
    typeof configuredLevel === "string" &&
    Object.hasOwn(LEVELS, configuredLevel.trim().toLowerCase())
      ? configuredLevel.trim().toLowerCase()
      : null;
  let cachedEnv;
  return (entry) => {
    const rawVerbose = environment.LOG_VERBOSE;
    const rawFormat = environment.LOG_FORMAT;
    const rawLevel = environment.LOG_LEVEL;
    if (
      !cachedEnv ||
      cachedEnv.rawVerbose !== rawVerbose ||
      cachedEnv.rawFormat !== rawFormat ||
      cachedEnv.rawLevel !== rawLevel
    ) {
      const verbose = isVerbose(environment);
      const json = isJsonFormat(environment);
      const effectiveLevel = rawLevel?.trim()
        ? resolveLogLevel(environment)
        : (normalizedConfiguredLevel ?? resolveLogLevel(environment));
      cachedEnv = {
        rawVerbose,
        rawFormat,
        rawLevel,
        verbose,
        json,
        threshold: LEVELS[effectiveLevel],
      };
    }
    const { verbose, json, threshold } = cachedEnv;
    const level = json || verbose ? entry.level : consoleLevel(entry);
    if (!verbose && LEVELS[level] < threshold) return;
    let suffix = "";
    const repeatable =
      ((entry.event === "http_request_completed" ||
        entry.event === "realtime_action_failed") &&
        level === "warn") ||
      level === "error";
    if (!json && !verbose && repeatable) {
      const key = JSON.stringify([
        entry.event,
        entry.method,
        entry.endpoint,
        entry.action,
        entry.statusCode,
        entry.code,
        entry.reason,
        // 서로 다른 장애가 동일 이벤트 이름만으로 숨겨지지 않도록 구분한다.
        ...(level === "error"
          ? [entry.seatId, entry.stage, entry.errorType, entry.detail]
          : []),
      ]);
      const { emit, droppedCount } = trackRepeat(key, now(), repeatWindowMs);
      if (!emit) return;
      if (droppedCount) suffix = ` · 반복 ${droppedCount}회 생략`;
    }
    const stream = level === "warn" || level === "error" ? stderr : stdout;
    const line = json
      ? JSON.stringify({ module: "Server", ...entry })
      : formatConsoleLogEntry(entry, {
          verbose,
          color: useColor(
            stream,
            environment,
            level === "warn" || level === "error" ? "stderr" : "stdout",
          ),
          level,
          suffix,
        });
    stream.write(line + "\n");
  };
}

const FILE_REPEATABLE_HTTP_STATUS = new Set([400, 401, 403, 404, 429]);

export function createRuntimeLogger({
  runId,
  write = null,
  sink = () => {},
  level = "info",
  fileLevel = level,
  fileRepeatWindowMs = 30_000,
  isClosing = () => false,
}) {
  const normalizedLevel = String(level ?? "info")
    .trim()
    .toLowerCase();
  if (!Object.hasOwn(LEVELS, normalizedLevel))
    throw new Error("LOG_LEVEL must be debug, info, warn or error");
  const normalizedFileLevel = String(fileLevel ?? normalizedLevel)
    .trim()
    .toLowerCase();
  if (!Object.hasOwn(LEVELS, normalizedFileLevel))
    throw new Error("FILE_LOG_LEVEL must be debug, info, warn or error");
  const requestContext = new AsyncLocalStorage();
  const trackFileRepeat = createRepeatTracker();

  function checkFileRepeat(entry) {
    if (
      normalizedFileLevel === "debug" ||
      fileRepeatWindowMs <= 0 ||
      (entry.event !== "http_request_completed" &&
        entry.event !== "realtime_action_failed") ||
      entry.level !== "warn" ||
      !FILE_REPEATABLE_HTTP_STATUS.has(entry.statusCode)
    ) {
      return { emit: true, droppedCount: 0 };
    }
    const key = JSON.stringify([
      entry.event,
      entry.method,
      entry.endpoint,
      entry.action,
      entry.statusCode,
      entry.code,
    ]);
    return trackFileRepeat(key, Date.now(), fileRepeatWindowMs);
  }

  function emit(entry) {
    try {
      sink(entry);
    } catch {
      // 출력 채널 오류가 HTTP 요청 처리에 전파되지 않게 한다.
    }
  }

  function log(severity, event, fields = {}) {
    if (!Object.hasOwn(LEVELS, severity)) return;
    const emitConsole = LEVELS[severity] >= LEVELS[normalizedLevel];
    const emitFile =
      typeof write === "function" &&
      LEVELS[severity] >= LEVELS[normalizedFileLevel];
    if (!emitConsole && !emitFile) return;
    const context = requestContext.getStore();
    const entry = {
      ...sanitizeFields(fields),
      timestamp: new Date().toISOString(),
      level: severity,
      event,
      runId,
      ...(fields.runId && fields.runId !== runId
        ? { relatedRunId: fields.runId }
        : {}),
      ...(context?.correlationId
        ? { correlationId: context.correlationId }
        : {}),
      ...(context?.clientRequestId
        ? { clientRequestId: context.clientRequestId }
        : {}),
    };
    if (emitFile) {
      const fileRepeat = checkFileRepeat(entry);
      if (fileRepeat.emit) {
        const fileEntry =
          fileRepeat.droppedCount > 0
            ? { ...entry, droppedCount: fileRepeat.droppedCount }
            : entry;
        try {
          write(fileEntry);
        } catch (error) {
          emit({
            timestamp: new Date().toISOString(),
            level: "error",
            event: "runtime_log_write_failed",
            runId,
            code: error.code ?? "unknown",
          });
        }
      }
    }
    if (emitConsole) emit(entry);
  }

  function withRequest(handler) {
    return (request, response) => {
      const correlationId = randomUUID();
      const startedAt = performance.now();
      const clientRequestId = extractClientRequestId(
        request.headers["x-lct-request-id"],
      );
      const endpoint = request.url?.split("?", 1)[0];
      const isHealthCheck = endpoint === "/api/health";
      const diagnosticFields = {
        method: request.method,
        ...(endpoint &&
        (/^\/(?:api|surveys|survey-admin|dashboard|dashboard-login|handouts)(?:\/|$)/.test(
          endpoint,
        ) ||
          endpoint === "/")
          ? { endpoint }
          : {}),
        ...(clientRequestId ? { clientRequestId } : {}),
      };
      response.setHeader("X-Request-Id", correlationId);
      return requestContext.run({ correlationId, clientRequestId }, () => {
        if (isHealthCheck) {
          response.once("close", () => {
            if (!response.writableFinished && !isClosing()) {
              requestContext.run({ correlationId, clientRequestId }, () =>
                log("warn", "student_connection_response_aborted", {
                  ...diagnosticFields,
                  durationMs: Math.round(performance.now() - startedAt),
                }),
              );
            }
          });
        }
        response.once("finish", () => {
          requestContext.run({ correlationId, clientRequestId }, () => {
            // 정상 응답(2xx/3xx)은 debug로 기록해 헬스 체크·폴링 로그 과다 출력을 방지한다.
            const severity =
              response.lctErrorCode === "SERVER_CLOSING" && isClosing()
                ? "debug"
                : response.statusCode >= 500
                  ? "error"
                  : response.statusCode >= 400
                    ? "warn"
                    : "debug";
            log(severity, "http_request_completed", {
              ...diagnosticFields,
              statusCode: response.statusCode,
              code: response.lctErrorCode,
              durationMs: Math.round(performance.now() - startedAt),
            });
          });
        });
        return handler(request, response);
      });
    };
  }

  function withContext(clientRequestId, fn) {
    const correlationId = randomUUID();
    return requestContext.run(
      {
        correlationId,
        clientRequestId: extractClientRequestId(clientRequestId),
      },
      fn,
    );
  }

  return { log, withRequest, withContext };
}
