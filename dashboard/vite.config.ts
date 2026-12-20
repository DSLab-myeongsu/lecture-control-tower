import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import type { IncomingMessage, ServerResponse } from "node:http";

const target = process.env.LCT_SERVER_URL || "http://127.0.0.1:3000";
const apiProxy = { "/api": { target } };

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
  plugins: [localWorkOnly(), react()],
  server: { host: "localhost", proxy: apiProxy },
  preview: { host: "localhost", proxy: apiProxy },
});
