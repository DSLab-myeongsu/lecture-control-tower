import { request as httpRequest } from "node:http";
import { sendJson } from "./json.js";

export const REPORTS_PATH = "/api/dashboard/reports";

// report/cli.py의 기본 포트와 같아야 한다.
const DEFAULT_PORT = 3939;
// PDF 생성과 강의 자료 등록은 브라우저 실행을 포함하므로 상태 조회보다 오래 기다린다.
const REQUEST_TIMEOUT_MS = 120_000;
const STATUS_TIMEOUT_MS = 3_000;
const UNAVAILABLE = "리포트 기능에 연결할 수 없습니다.";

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
export function reportPort() {
  const port = Number(process.env.REPORT_SCREEN_PORT);
  return Number.isInteger(port) && port > 0 && port <= 65535
    ? port
    : DEFAULT_PORT;
}

// 조교 대시보드의 리포트 요청을 리포트 기능(report 폴더)으로 전달한다.
export function createReportsHandler() {
  const target = { host: "127.0.0.1", port: reportPort() };
  const Host = `${target.host}:${target.port}`;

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

  function forward(request, response) {
    return new Promise((resolve) => {
      const upstream = httpRequest(
        {
          ...target,
          method: request.method,
          path: request.url.slice(REPORTS_PATH.length),
          headers: { ...pick(request.headers, REQUEST_HEADERS), Host },
          timeout: REQUEST_TIMEOUT_MS,
        },
        (answer) => {
          response.writeHead(
            answer.statusCode,
            pick(answer.headers, RESPONSE_HEADERS),
          );
          answer.on("error", () => response.destroy());
          answer.pipe(response);
        },
      );
      upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
      upstream.on("error", () => {
        // 업로드 도중 거절된 요청은 이미 받은 응답을 유지한다.
        if (!response.headersSent)
          sendJson(response, 503, { error: UNAVAILABLE });
      });
      response.on("close", () => {
        upstream.destroy();
        resolve();
      });
      request.pipe(upstream);
    });
  }

  return async (request, response, path) => {
    if (!["GET", "POST"].includes(request.method))
      return sendJson(response, 405, { error: "Method not allowed" });
    if (path === REPORTS_PATH) return await status(response);
    // 리포트 미리보기를 대시보드 안에 표시할 수 있도록 한다.
    response.setHeader("X-Frame-Options", "SAMEORIGIN");
    return await forward(request, response);
  };
}
