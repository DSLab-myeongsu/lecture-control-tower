import react from "@vitejs/plugin-react";
import { createLogger, defineConfig, type Plugin } from "vite";
import { stripVTControlCharacters } from "node:util";
import type { IncomingMessage, ServerResponse } from "node:http";

const target = process.env.LCT_SERVER_URL || "http://127.0.0.1:3000";
const apiProxy = { "/api": { target, ws: true } };

const dashboardLogger = createLogger();
const originalLogError = dashboardLogger.error.bind(dashboardLogger);

dashboardLogger.error = (message, options) => {
  const proxyError = options?.error as NodeJS.ErrnoException | undefined;
  // Vite의 ANSI 색상 제어 문자를 제거한 뒤 오류 유형을 식별한다.
  const plainMessage = stripVTControlCharacters(message);
  const isWebSocketProxyError = /^ws proxy (?:socket )?error:/i.test(
    plainMessage,
  );
  // Vite가 오류 객체를 전달하거나 메시지에 스택을 포함하는 경우를 모두 처리한다.
  const isAbortedWrite =
    (proxyError?.code === "ECONNABORTED" && proxyError.syscall === "write") ||
    /\bwrite ECONNABORTED\b/.test(plainMessage) ||
    /\bwrite ECONNABORTED\b/.test(proxyError?.message ?? "");

  // 새로고침 등에서 발생하는 WebSocket 쓰기 중단 로그만 생략한다.
  if (isWebSocketProxyError && isAbortedWrite) return;
  originalLogError(message, options);
};

function localWorkOnly(): Plugin {
  function guard(
    request: IncomingMessage,
    response: ServerResponse,
    next: () => void,
  ) {
    if (
      !/^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(
        request.socket.remoteAddress ?? "",
      ) ||
      !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(
        request.headers.host ?? "",
      )
    ) {
      response.writeHead(403, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      response.end(JSON.stringify({ error: "Local dashboard only" }));
      return;
    }
    next();
  }
  return {
    name: "local-work-only",
    configureServer(server) {
      server.middlewares.use(guard);
    },
    configurePreviewServer(server) {
      server.middlewares.use(guard);
    },
  };
}

export default defineConfig({
  customLogger: dashboardLogger,
  plugins: [localWorkOnly(), react()],
  server: { host: "localhost", proxy: apiProxy },
  preview: { host: "localhost", proxy: apiProxy },
});
