import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const LEVEL_LABELS = {
  debug: "DEBUG",
  info: "INFO ",
  warn: "WARN ",
  error: "ERROR",
};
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
  "snapshotCount",
  "sourceCount",
  "projectFileCount",
]);

function sanitizeFields(fields) {
  const result = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!SAFE_FIELDS.has(key)) continue;
    const type = typeof value;
    if (type !== "string" && type !== "number" && type !== "boolean") continue;
    if (type === "string" && value.length === 0) continue;
    result[key] =
      type === "string" ? value.slice(0, MAX_STRING_LENGTH) : value;
  }
  return result;
}

function extractClientRequestId(header) {
  return typeof header === "string" && UUID_PATTERN.test(header)
    ? header
    : undefined;
}

function formatConsoleTimestamp(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return String(isoString ?? "");
  const pad = (value) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function formatFieldValue(value) {
  if (typeof value !== "string") return String(value);
  return /[\s="]/.test(value) ? JSON.stringify(value) : value;
}

export function formatConsoleLogEntry(entry) {
  const timestamp = formatConsoleTimestamp(entry.timestamp);
  const levelLabel = LEVEL_LABELS[entry.level] ?? String(entry.level ?? "INFO ").toUpperCase().padEnd(5);
  const metadata = [];
  for (const [key, value] of Object.entries(entry)) {
    if (key === "timestamp" || key === "level" || key === "event") continue;
    if (key === "runId" && entry.event !== "server_started") continue;
    if (value === undefined || value === null || value === "") continue;
    metadata.push(`${key}=${formatFieldValue(value)}`);
  }
  return metadata.length
    ? `${timestamp} [${levelLabel}] ${entry.event} ${metadata.join(" ")}`
    : `${timestamp} [${levelLabel}] ${entry.event}`;
}

export function consoleLogSink(entry) {
  const stream =
    entry.level === "warn" || entry.level === "error"
      ? process.stderr
      : process.stdout;
  const line =
    process.env.LOG_FORMAT === "json"
      ? JSON.stringify(entry)
      : formatConsoleLogEntry(entry);
  stream.write(`${line}\n`);
}

export function createRuntimeLogger({
  runId,
  write = () => {},
  sink = () => {},
  level = "info",
}) {
  if (!Object.hasOwn(LEVELS, level))
    throw new Error("LOG_LEVEL must be debug, info, warn or error");
  const requestContext = new AsyncLocalStorage();

  function emit(entry) {
    try {
      sink(entry);
    } catch {
      // 출력 채널 오류가 HTTP 요청 처리에 전파되지 않게 한다.
    }
  }

  function log(severity, event, fields = {}) {
    if (!Object.hasOwn(LEVELS, severity) || LEVELS[severity] < LEVELS[level])
      return;
    const context = requestContext.getStore();
    const entry = {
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
      ...sanitizeFields(fields),
    };
    try {
      write(entry);
    } catch (error) {
      emit({
        timestamp: new Date().toISOString(),
        level: "error",
        event: "runtime_log_write_failed",
        runId,
        code: error.code ?? "unknown",
      });
    }
    emit(entry);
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
        ...(endpoint?.startsWith("/api/") ? { endpoint } : {}),
        ...(clientRequestId ? { clientRequestId } : {}),
      };
      response.setHeader("X-Request-Id", correlationId);
      return requestContext.run({ correlationId, clientRequestId }, () => {
        if (isHealthCheck) {
          response.once("close", () => {
            if (!response.writableFinished) {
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
            const severity = response.statusCode >= 400 ? "warn" : "debug";
            log(severity, "http_request_completed", {
              ...diagnosticFields,
              statusCode: response.statusCode,
              durationMs: Math.round(performance.now() - startedAt),
            });
          });
        });
        return handler(request, response);
      });
    };
  }

  return { log, withRequest };
}
