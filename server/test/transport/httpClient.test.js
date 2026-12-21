import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import {
  createLectureServer,
  fetch,
  TEST_ACCESS_CODE,
} from "../../test-support/studentAuth.js";
const require = createRequire(import.meta.url);
const {
  requestJson,
  fetchEnvironment,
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

test("absolute timeout covers missing response headers and incomplete body", async (t) => {
  const baseUrl = await listen(
    t,
    createServer((request, response) => {
      if (request.url === "/partial") {
        response.writeHead(200);
        response.write('{"ok":');
      }
    }),
  );
  for (const path of ["/silent", "/partial"]) {
    await assert.rejects(
      send(baseUrl + path, { timeoutMs: 150 }),
      (error) =>
        error.code === "ETIMEDOUT" &&
        error.diagnostic.phase ===
          (path === "/partial" ? "reading_body" : "awaiting_headers"),
    );
  }
});

test("fetch connection failure retains nested network errors and request ID", async (t) => {
  // 정상적으로 확보한 포트를 닫아 TCP 연결 거부를 재현한다.
  const unusedServer = createServer();
  unusedServer.listen(0, "127.0.0.1");
  await once(unusedServer, "listening");
  const unusedPort = unusedServer.address().port;
  await new Promise((resolve) => unusedServer.close(resolve));
  const stages = [];
  await assert.rejects(
    send(`http://127.0.0.1:${unusedPort}/api/health`, {
      onProgress: (stage, details) => stages.push({ stage, details }),
    }),
    (error) => {
      assert.equal(error.diagnostic.phase, "awaiting_headers");
      assert.match(JSON.stringify(error.diagnostic.errorChain), /ECONNREFUSED/);
      assert.match(error.diagnostic.clientRequestId, /^[a-f0-9-]{36}$/);
      return true;
    },
  );
  assert.equal(stages.at(-1).stage, "fetch_failed");
  const invalidJson = await listen(
    t,
    createServer((request, response) => response.end("<html>not JSON</html>")),
  );
  const response = await send(invalidJson);
  await assert.rejects(
    response.json(),
    (error) =>
      error.code === "INVALID_JSON_RESPONSE" &&
      error.diagnostic.phase === "parse_json",
  );
});

test("direct client does not follow redirects and preserves HTTP status", async (t) => {
  let count = 0;
  const baseUrl = await listen(
    t,
    createServer((request, response) => {
      count++;
      response.writeHead(302, { Location: "/another" });
      response.end("{}");
    }),
  );
  const result = await send(baseUrl);
  assert.equal(result.ok, false);
  assert.equal(result.status, 302);
  assert.equal(count, 1);
});

test("fetch environment reports flags without proxy credentials", () => {
  const original = process.env.HTTPS_PROXY;
  try {
    process.env.HTTPS_PROXY = "http://user:secret@proxy.example:8080";
    const environment = fetchEnvironment();
    assert.equal(environment.fetchAvailable, true);
    assert.equal(environment.fetchImplementation, "native-fetch");
    assert.equal(environment.undiciVersion, process.versions.undici ?? null);
    assert.equal(environment.dispatcher, "runtime-default");
    assert.equal(environment.environmentFlags.HTTPS_PROXY, true);
    assert.ok(!JSON.stringify(environment).includes("secret"));
  } finally {
    if (original === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = original;
  }
});

test("fetch preserves HTTP errors and sends POST only once", async (t) => {
  let requestCount = 0;
  const baseUrl = await listen(
    t,
    createServer((request, response) => {
      requestCount++;
      assert.equal(request.method, "POST");
      response.writeHead(401);
      response.end('{"error":"denied"}');
    }),
  );
  const denied = await send(baseUrl, { method: "POST", body: "{}" });
  assert.equal(denied.status, 401);
  assert.equal(denied.transport, "fetch");
  assert.equal((await denied.json()).error, "denied");
  assert.equal(requestCount, 1);
});

test(
  "student HTTP health diagnosis through an HTTPS edge forwarding to the restricted tunnel listener",
  { timeout: 15000 },
  async (t) => {
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawn, spawnSync } = await import("node:child_process");
    const { createServer: createHttpsServer } = await import("node:https");
    const { request: forwardRequest } = await import("node:http");
    const directory = mkdtempSync(join(tmpdir(), "lct-client-tls-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const keyPath = join(directory, "key.pem");
    const certPath = join(directory, "cert.pem");
    const certificate = spawnSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ]);
    if (certificate.error?.code === "ENOENT")
      return t.skip("OpenSSL is not installed");
    assert.equal(certificate.status, 0, certificate.stderr?.toString());
    const lectureServer = createLectureServer({ tunnelEnabled: true });
    await listen(t, lectureServer);
    const tunnelAddress = await listen(t, lectureServer.studentTunnelServer);
    // 로컬 HTTPS 리버스 프록시로 Cloudflare의 origin 전달 형태를 재현한다.
    const edge = createHttpsServer(
      { key: readFileSync(keyPath), cert: readFileSync(certPath) },
      (request, response) => {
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
      },
    );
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
      for (const transport of ['fetch']) {
        const base = process.env.LCT_TEST_URL;
        const health = await send(base + '/api/health', { transport });
        assert.equal(health.status, 200);
        const healthData = await health.json();
        assert.equal(healthData.ok, true);
        assert.equal(healthData.service, "lecture-control-tower");
        assert.ok(healthData.runId);
        const clientId = randomUUID();
        const post = (action, data) => send(base + '/api/student/' + action, {
          transport, method: 'POST', headers: { 'Content-Type': 'application/json', 'X-LCT-Access-Code': process.env.LCT_TEST_ACCESS_CODE },
          body: JSON.stringify({ id: randomUUID(), clientId, body: { clientId, ...data } })
        });
        const registration = await post('connect', { seatNumber: 1, attendanceMode: 'online' });
        assert.equal(registration.status, 200);
        assert.equal((await send(base + '/api/dashboard/logs', { transport })).status, 403);
      }
    })().catch(error => { console.error(error); process.exitCode = 1; });`;
    const child = spawn(process.execPath, ["-e", script], {
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: certPath,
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

test("student client uses the runtime Fetch API", async (t) => {
  const baseUrl = await listen(
    t,
    createServer((request, response) => response.end('{"ok":true}')),
  );
  const originalFetch = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = (...args) => {
      calls++;
      return originalFetch(...args);
    };
    const result = await send(baseUrl);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { ok: true });
    assert.equal(result.diagnostic.fetchImplementation, "native-fetch");
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
