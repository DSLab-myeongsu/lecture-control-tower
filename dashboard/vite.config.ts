import react from "@vitejs/plugin-react";
import { createLogger, defineConfig } from "vite";

const CLIENT_DISCONNECT_CODES = new Set([
  "ECONNABORTED",
  "ECONNRESET",
  "EPIPE",
  "ECANCELED",
]);

function isClientDisconnectError(error?: Error & { code?: string }) {
  if (!error) return false;
  if (error.code && CLIENT_DISCONNECT_CODES.has(error.code)) return true;
  return /\b(?:ECONNABORTED|ECONNRESET|EPIPE|ECANCELED)\b/.test(
    error.message ?? "",
  );
}

function isBenignWsProxyLog(msg: string, error?: Error & { code?: string }) {
  if (!/ws proxy(?: socket)? error/i.test(msg)) return false;
  if (isClientDisconnectError(error)) return true;
  return /\b(?:ECONNABORTED|ECONNRESET|EPIPE|ECANCELED)\b/.test(msg);
}

function createProxyLogger() {
  const baseLogger = createLogger();
  return {
    ...baseLogger,
    error(msg: string, options?: Parameters<typeof baseLogger.error>[1]) {
      if (
        isBenignWsProxyLog(
          msg,
          options?.error as (Error & { code?: string }) | undefined,
        )
      ) {
        return;
      }
      baseLogger.error(msg, options);
    },
  };
}

// 개발 서버는 로컬 API 및 WebSocket을 그대로 전달하며 운영 빌드는 기존 경로를 사용한다.
export default defineConfig({
  base: "/dashboard/",
  build: { outDir: "dist" },
  plugins: [react()],
  customLogger: createProxyLogger(),
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3000",
        ws: true,
        configure(proxy) {
          proxy.on("proxyReqWs", (_proxyReq, _req, socket) => {
            socket.on("error", (error: Error & { code?: string }) => {
              if (isClientDisconnectError(error) && !socket.destroyed) {
                socket.destroy();
              }
            });
          });
          proxy.on("open", (proxySocket) => {
            proxySocket.on("error", (error: Error & { code?: string }) => {
              if (isClientDisconnectError(error) && !proxySocket.destroyed) {
                proxySocket.destroy();
              }
            });
          });
          proxy.on("error", (error: Error & { code?: string }, _req, res) => {
            if (
              res &&
              "destroy" in res &&
              !("writeHead" in res) &&
              isClientDisconnectError(error) &&
              !res.destroyed
            ) {
              res.destroy();
            }
          });
        },
      },
      // 설문 관리의 POST 요청은 브라우저의 Origin과 Host가 일치해야 한다.
      "/survey-admin": {
        target: "http://127.0.0.1:3000",
        changeOrigin: false,
      },
      "/surveys": "http://127.0.0.1:3000",
      "/handouts": "http://127.0.0.1:3000",
    },
  },
});
