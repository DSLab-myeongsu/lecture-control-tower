import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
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

export function consoleLogSink(entry) {
  const stream =
    entry.level === "warn" || entry.level === "error"
      ? process.stderr
      : process.stdout;
  stream.write(`${JSON.stringify(entry)}\n`);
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
      /* 출력 채널 오류가 HTTP 요청에 전파되지 않게 한다. */
    }
  }

  function log(severity, event, fields = {}) {
    if (!Object.hasOwn(LEVELS, severity) || LEVELS[severity] < LEVELS[level])
      return;
    const context = requestContext.getStore();
    const safeFields = Object.fromEntries(
      Object.entries(fields)
        .filter(
          ([key, value]) =>
            SAFE_FIELDS.has(key) &&
            ["string", "number", "boolean"].includes(typeof value),
        )
        .map(([key, value]) => [
          key,
          typeof value === "string" ? value.slice(0, 300) : value,
        ]),
    );
    const entry = {
      timestamp: new Date().toISOString(),
      level: severity,
      event,
      ...safeFields,
      runId,
      ...(fields.runId && fields.runId !== runId
        ? { relatedRunId: fields.runId }
        : {}),
      ...(context
        ? {
            correlationId: context.correlationId,
            ...(context.clientRequestId
              ? { clientRequestId: context.clientRequestId }
              : {}),
          }
        : {}),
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
      const clientIdHeader = request.headers["x-lct-request-id"];
      const clientRequestId =
        typeof clientIdHeader === "string" &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientIdHeader)
          ? clientIdHeader
          : undefined;
      const endpoint = request.url?.split("?", 1)[0];
      const isConnectionRequest = endpoint === "/api/health";
      const diagnosticFields = {
        method: request.method,
        ...(endpoint?.startsWith("/api/") ? { endpoint } : {}),
        clientRequestId,
      };
      response.setHeader("X-Request-Id", correlationId);
      return requestContext.run({ correlationId, clientRequestId }, () => {
        if (isConnectionRequest)
          log("info", "student_connection_request_received", diagnosticFields);
        if (isConnectionRequest)
          response.once("close", () => {
            if (!response.writableFinished)
              requestContext.run({ correlationId }, () =>
                log("warn", "student_connection_response_aborted", {
                  ...diagnosticFields,
                  durationMs: Math.round(performance.now() - startedAt),
                }),
              );
          });
        response.once("finish", () =>
          requestContext.run({ correlationId, clientRequestId }, () => {
            log(
              response.statusCode >= 400
                ? "warn"
                : isConnectionRequest
                  ? "info"
                  : "debug",
              "http_request_completed",
              {
                ...diagnosticFields,
                statusCode: response.statusCode,
                durationMs: Math.round(performance.now() - startedAt),
              },
            );
          }),
        );
        return handler(request, response);
      });
    };
  }

  return { log, withRequest };
}
