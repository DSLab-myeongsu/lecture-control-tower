import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createTlsFixture } from "../../test-support/tlsFixture.js";
import {
  createLectureServer,
  TEST_ACCESS_CODE,
} from "../../test-support/studentAuth.js";
const require = createRequire(import.meta.url);
const {
  requestJson,
} = require("../../../student-extension/src/network/httpClient.js");
// 실제 확장의 기본 전송 경로를 모든 운영체제에서 검증한다.
const send = requestJson;

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("direct HTTP client diagnoses server and registers a student", async (t) => {
  const baseUrl = await listen(t, createLectureServer({}));
  const stages = [];
  const health = await send(`${baseUrl}/api/health`, {
    onProgress: (stage) => stages.push(stage),
  });
  assert.equal(health.ok, true);
  assert.equal((await health.json()).service, "lecture-control-tower");
  assert.ok(stages.includes("fetch_started"));
  assert.ok(stages.includes("response_completed"));
  assert.match(health.diagnostic.serverRequestId, /^[a-f0-9-]{36}$/);
  assert.match(health.diagnostic.clientRequestId, /^[a-f0-9-]{36}$/);
  const clientId = randomUUID();
  async function post(action, body) {
    return send(`${baseUrl}/api/student/${action}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-LCT-Access-Code": TEST_ACCESS_CODE,
      },
      body: JSON.stringify({
        id: randomUUID(),
        clientId,
        body: { clientId, ...body },
      }),
    });
  }
  const registration = await post("connect", {
    seatNumber: 1,
    attendanceMode: "onsite",
  });
  assert.equal(registration.status, 200);
});

test(
  "student HTTP health diagnosis through an HTTPS edge forwarding to the restricted tunnel listener",
  { timeout: 15000 },
  async (t) => {
    const { spawn } = await import("node:child_process");
    const { createServer: createHttpsServer } = await import("node:https");
    const { request: forwardRequest } = await import("node:http");
    const { key, cert, certFile } = createTlsFixture(t);
    const lectureServer = createLectureServer({ tunnelEnabled: true });
    await listen(t, lectureServer);
    const tunnelAddress = await listen(t, lectureServer.studentTunnelServer);
    // 로컬 HTTPS 리버스 프록시로 Cloudflare의 origin 전달 형태를 재현한다.
    const edge = createHttpsServer({ key, cert }, (request, response) => {
      const forwarded = forwardRequest(
        tunnelAddress + request.url,
        {
          method: request.method,
          headers: { ...request.headers, "X-Forwarded-Proto": "https" },
        },
        (upstream) => {
          response.writeHead(upstream.statusCode, upstream.headers);
          upstream.pipe(response);
        },
      );
      forwarded.on("error", () => {
        response.destroy();
      });
      request.pipe(forwarded);
    });
    const edgeAddress = (await listen(t, edge)).replace("http:", "https:");
    // 별도 프로세스의 신뢰 저장소에 테스트 인증서만 추가하며 TLS 검증은 유지한다.
    const { fileURLToPath } = await import("node:url");
    const clientPath = fileURLToPath(
      new URL(
        "../../../student-extension/src/network/httpClient.js",
        import.meta.url,
      ),
    );
    const script = `
    const assert = require('node:assert/strict');
    const { randomUUID } = require('node:crypto');
    const { requestJson } = require(process.env.LCT_TEST_CLIENT_PATH);
    const send = requestJson;
    (async () => {
      {
        const base = process.env.LCT_TEST_URL;
        const health = await send(base + '/api/health');
        assert.equal(health.status, 200);
        const healthData = await health.json();
        assert.equal(healthData.ok, true);
        assert.equal(healthData.service, "lecture-control-tower");
        assert.ok(healthData.runId);
        const clientId = randomUUID();
        const post = (action, data) => send(base + '/api/student/' + action, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-LCT-Access-Code': process.env.LCT_TEST_ACCESS_CODE },
          body: JSON.stringify({ id: randomUUID(), clientId, body: { clientId, ...data } })
        });
        const registration = await post('connect', { seatNumber: 1, attendanceMode: 'online' });
        assert.equal(registration.status, 200);
        assert.equal((await send(base + '/api/dashboard/logs')).status, 403);
      }
    })().catch(error => { console.error(error); process.exitCode = 1; });`;
    const child = spawn(process.execPath, ["-e", script], {
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: certFile,
        LCT_TEST_CLIENT_PATH: clientPath,
        LCT_TEST_URL: edgeAddress,
        LCT_TEST_ACCESS_CODE: TEST_ACCESS_CODE,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    t.after(() => child.kill());
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const [exitCode] = await once(child, "close");
    assert.equal(exitCode, 0, stderr);
  },
);
