import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer, loadConfigFromFile } from "vite";
import { isLocalDashboardRequest } from "../../../server/src/http/localDashboard.js";

test("survey administration proxy preserves the browser origin and rejects foreign origins", async (t) => {
  const backend = createHttpServer((request, response) => {
    response.writeHead(isLocalDashboardRequest(request) ? 200 : 403, {
      "Content-Type": "application/json",
    });
    response.end(JSON.stringify(request.headers));
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  t.after(() => new Promise((resolve) => backend.close(resolve)));

  const root = fileURLToPath(new URL("../../", import.meta.url));
  const { config } = await loadConfigFromFile(
    { command: "serve", mode: "development" },
    root + "vite.config.ts",
  );
  const surveyProxy = config.server.proxy["/survey-admin"];
  const target = `http://127.0.0.1:${backend.address().port}`;
  // 실제 개발 설정을 사용하고 테스트용 백엔드 포트만 바꾼다.
  const vite = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    base: config.base,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: {
      host: "127.0.0.1",
      port: 0,
      hmr: false,
      watch: null,
      proxy: {
        "/survey-admin":
          typeof surveyProxy === "string" ? target : { ...surveyProxy, target },
      },
    },
  });
  t.after(() => vite.close());
  await vite.listen();
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;

  {
    const path =
      "/survey-admin/admin/evaluations/data-intelligence/status?runId=test-run";
    const submit = (headers) =>
      fetch(origin + path, {
        method: "POST",
        headers,
        body: new URLSearchParams({ run_id: "test-run", state: "close" }),
      });

    const accepted = await submit({
      Origin: origin,
      "Sec-Fetch-Site": "same-origin",
    });
    assert.equal(accepted.status, 200);
    const forwarded = await accepted.json();
    assert.equal(forwarded.host, new URL(origin).host);
    assert.equal(forwarded.origin, origin);

    for (const headers of [
      { Origin: "http://127.0.0.1:9999", "Sec-Fetch-Site": "same-site" },
      { Origin: "https://untrusted.example", "Sec-Fetch-Site": "cross-site" },
      { Origin: "null" },
      { Origin: origin, "X-Forwarded-For": "192.0.2.10" },
    ]) {
      const rejected = await submit(headers);
      assert.equal(rejected.status, 403);
      await rejected.text();
    }
  }
});
