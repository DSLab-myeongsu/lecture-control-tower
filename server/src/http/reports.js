import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { sendJson } from "./json.js";

export const REPORTS_PATH = "/api/dashboard/reports";

// report/cli.py의 기본 포트와 같아야 한다.
const DEFAULT_PORT = 3939;
// PDF 생성과 강의 자료 등록은 브라우저 실행을 포함하므로 상태 조회보다 오래 기다린다.
const REQUEST_TIMEOUT_MS = 120_000;
const STATUS_TIMEOUT_MS = 3_000;
const WAKE_TIMEOUT_MS = 1_500;
const STREAM_RETRY_MIN_MS = 1_000;
const STREAM_RETRY_MAX_MS = 10_000;
const STREAM_IDLE_CLOSE_MS = 2_000;
const MAX_STREAM_BUFFER_BYTES = 1024 * 1024;
const UNAVAILABLE = "리포트 기능에 연결할 수 없습니다.";
const INTERNAL_PATHS = new Set(["/events", "/wake", "/handout"]);

// 조교 인증 쿠키 등 리포트 기능에 필요하지 않은 헤더는 전달하지 않는다.
const REQUEST_HEADERS = ["content-type", "content-length", "x-name"];
const RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-disposition",
  "cache-control",
  "x-content-type-options",
];

const pick = (headers, names) =>
  Object.fromEntries(
    names
      .filter((name) => headers[name] !== undefined)
      .map((name) => [name, headers[name]]),
  );

// 설정이 잘못되어도 수업 서비스는 실행되어야 하므로 기본 포트를 사용한다.
export function reportPort(env = process.env) {
  const port = Number(env?.REPORT_SCREEN_PORT);
  return Number.isInteger(port) && port > 0 && port <= 65535
    ? port
    : DEFAULT_PORT;
}

// 조교 대시보드의 리포트 요청을 리포트 기능(report 폴더)으로 전달하고,
// 리포트 상태 변경을 로컬 이벤트 스트림으로 수신해 대시보드 WebSocket으로 전달한다.
export function createReportsHandler({
  port = reportPort(),
  onChange = () => {},
  idleCloseMs = STREAM_IDLE_CLOSE_MS,
} = {}) {
  const target = { host: "127.0.0.1", port };
  const Host = `${target.host}:${target.port}`;
  const proxyAgent = new HttpAgent({ keepAlive: true, maxSockets: 8 });
  let active = false;
  let closed = false;
  let streamRequest = null;
  let retryTimer = null;
  let idleCloseTimer = null;
  let retryFailures = 0;
  let streamAvailable = null;

  function notifyChange(payload) {
    try {
      onChange(payload);
    } catch {
      /* 알림 오류가 리포트 서비스 연결을 중단하지 않는다. */
    }
  }

  function markAvailability(available) {
    if (streamAvailable === available) return;
    streamAvailable = available;
    notifyChange({ scope: "all", reason: "availability", available });
  }

  function cancelIdleClose() {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }

  function stopStream() {
    cancelIdleClose();
    clearTimeout(retryTimer);
    retryTimer = null;
    if (streamRequest) {
      const current = streamRequest;
      streamRequest = null;
      current.destroy();
    }
  }

  function scheduleReconnect() {
    if (!active || closed || retryTimer) return;
    const delay = Math.min(
      STREAM_RETRY_MAX_MS,
      STREAM_RETRY_MIN_MS * 2 ** Math.min(retryFailures++, 4),
    );
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connectStream();
    }, delay);
    retryTimer.unref?.();
  }

  function connectStream() {
    if (!active || closed || streamRequest) return;
    let buffer = "";
    const req = httpRequest(
      {
        ...target,
        agent: false,
        method: "GET",
        path: "/events",
        headers: { Host, Accept: "text/event-stream" },
      },
      (res) => {
        const contentType = res.headers["content-type"] || "";
        if (
          res.statusCode !== 200 ||
          !contentType.includes("text/event-stream")
        ) {
          res.resume();
          if (streamRequest === req) {
            streamRequest = null;
            if (streamAvailable === true) markAvailability(false);
            scheduleReconnect();
          }
          return;
        }
        retryFailures = 0;
        markAvailability(true);
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (streamRequest !== req) return;
          buffer += chunk;
          if (Buffer.byteLength(buffer, "utf8") > MAX_STREAM_BUFFER_BYTES) {
            buffer = "";
            req.destroy(new Error("Report SSE frame exceeded size limit"));
            return;
          }
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLines = frame
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim());
            if (!dataLines.length) continue;
            try {
              const event = JSON.parse(dataLines.join("\n"));
              notifyChange({ ...event, available: true });
            } catch {
              /* 잘못된 이벤트 형식은 무시한다. */
            }
          }
        });
        const onEnd = () => {
          if (streamRequest !== req) return;
          streamRequest = null;
          markAvailability(false);
          scheduleReconnect();
        };
        res.on("end", onEnd);
        res.on("close", onEnd);
        res.on("error", onEnd);
      },
    );
    streamRequest = req;
    req.on("error", () => {
      if (streamRequest !== req) return;
      streamRequest = null;
      if (streamAvailable === true) markAvailability(false);
      scheduleReconnect();
    });
    req.end();
  }

  function setActive(nextActive) {
    const enabled = Boolean(nextActive);
    if (closed || active === enabled) return;
    active = enabled;
    if (active) {
      cancelIdleClose();
      retryFailures = 0;
      if (!streamRequest) connectStream();
    } else if (idleCloseMs > 0) {
      cancelIdleClose();
      // 새로고침·재연결 직후의 짧은 공백에서 SSE 연결을 강제 중단하지 않는다.
      idleCloseTimer = setTimeout(() => {
        idleCloseTimer = null;
        if (active || closed) return;
        stopStream();
        streamAvailable = null;
      }, idleCloseMs);
      idleCloseTimer.unref?.();
    } else {
      stopStream();
      streamAvailable = null;
    }
  }

  function wake() {
    if (closed) return;
    const req = httpRequest({
      ...target,
      method: "POST",
      agent: proxyAgent,
      path: "/wake",
      headers: { Host, "Content-Length": "0" },
      timeout: WAKE_TIMEOUT_MS,
    });
    req.on("response", (res) => res.resume());
    req.on("timeout", () => req.destroy());
    req.on("error", () => {});
    req.end();
  }

  function close() {
    if (closed) return;
    closed = true;
    active = false;
    stopStream();
    proxyAgent.destroy();
  }

  // 리포트 기능이 꺼져 있는 것은 오류가 아니므로 available로 구분한다.
  async function status(response) {
    try {
      const answer = await fetch(`http://${Host}/status`, {
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      });
      if (!answer.ok) throw new Error("Report status failed");
      return sendJson(response, 200, {
        ...(await answer.json()),
        available: true,
      });
    } catch {
      return sendJson(response, 200, { available: false });
    }
  }

  function forward(request, response, normalizedPath) {
    const query = new URL(request.url, "http://localhost").search;
    const upstreamPath =
      (normalizedPath.slice(REPORTS_PATH.length) || "/") + query;
    return new Promise((resolve) => {
      let upstreamFinished = false;
      let settled = false;
      let wallClockTimer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (wallClockTimer) clearTimeout(wallClockTimer);
        resolve();
      };
      const upstream = httpRequest(
        {
          ...target,
          agent: proxyAgent,
          method: request.method,
          path: upstreamPath,
          headers: { ...pick(request.headers, REQUEST_HEADERS), Host },
          timeout: REQUEST_TIMEOUT_MS,
        },
        (answer) => {
          response.writeHead(
            answer.statusCode,
            pick(answer.headers, RESPONSE_HEADERS),
          );
          answer.on("end", () => {
            upstreamFinished = true;
          });
          answer.on("error", () => {
            if (!response.destroyed) response.destroy();
            finish();
          });
          answer.pipe(response);
        },
      );
      wallClockTimer = setTimeout(
        () => upstream.destroy(new Error("timeout")),
        REQUEST_TIMEOUT_MS,
      );
      wallClockTimer.unref?.();
      upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
      upstream.on("error", () => {
        // 업로드 도중 거절된 요청은 이미 받은 응답을 유지한다.
        if (!response.headersSent)
          sendJson(response, 503, { error: UNAVAILABLE });
        else if (!response.writableEnded && !response.destroyed)
          response.destroy();
        finish();
      });
      request.on("error", () => {
        if (!upstreamFinished) upstream.destroy();
      });
      response.on("close", () => {
        // 정상 완료된 응답에서는 업스트림 소켓을 강제 중단하지 않는다.
        if (!upstreamFinished && !response.writableFinished) upstream.destroy();
        finish();
      });
      request.pipe(upstream);
    });
  }

  const handler = async (request, response, path) => {
    if (!["GET", "POST"].includes(request.method))
      return sendJson(response, 405, { error: "Method not allowed" });
    if (path === REPORTS_PATH) return await status(response);
    const subPath = path
      .slice(REPORTS_PATH.length)
      .replace(/\/{2,}/g, "/")
      .replace(/\/+$/, "");
    if (INTERNAL_PATHS.has(subPath))
      return sendJson(response, 404, { error: "Not found" });
    const rawContentLength = request.headers["content-length"];
    if (
      rawContentLength !== undefined &&
      !/^\d+$/.test(String(rawContentLength).trim())
    ) {
      return sendJson(response, 400, { error: "Invalid Content-Length" });
    }
    // 리포트 미리보기를 대시보드 안에 표시할 수 있도록 한다.
    response.setHeader("X-Frame-Options", "SAMEORIGIN");
    return await forward(request, response, `${REPORTS_PATH}${subPath}`);
  };
  handler.setActive = setActive;
  handler.wake = wake;
  handler.close = close;
  return handler;
}
