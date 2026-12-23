const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const {
  requestJson,
  fetchEnvironment,
} = require("../../src/network/httpClient");

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("runtime Fetch sends and receives JSON without a custom dispatcher", async (t) => {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    response.end(
      JSON.stringify({ method: request.method, body: JSON.parse(body) }),
    );
  });
  const baseUrl = await listen(t, server);
  const nativeFetch = globalThis.fetch;
  const fetchMock = t.mock.method(globalThis, "fetch", (url, options) => {
    assert.equal(options.dispatcher, undefined);
    assert.equal(options.redirect, "manual");
    return nativeFetch(url, options);
  });
  const response = await requestJson(baseUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ok: true }),
  });
  assert.deepEqual(await response.json(), {
    method: "POST",
    body: { ok: true },
  });
  assert.equal(response.diagnostic.fetchImplementation, "native-fetch");
  assert.equal(fetchMock.mock.callCount(), 1);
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
      requestJson(baseUrl + path, { timeoutMs: 500 }),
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
    requestJson(`http://127.0.0.1:${unusedPort}/api/health`, {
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
  const response = await requestJson(invalidJson);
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
  const result = await requestJson(baseUrl);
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
  const denied = await requestJson(baseUrl, { method: "POST", body: "{}" });
  assert.equal(denied.status, 401);
  assert.equal(denied.transport, "fetch");
  assert.equal((await denied.json()).error, "denied");
  assert.equal(requestCount, 1);
});

test("disabled TLS verification is rejected before Fetch", async (t) => {
  const previousValue = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  t.after(() => {
    if (previousValue === undefined)
      delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousValue;
  });
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  const fetchMock = t.mock.method(globalThis, "fetch", () =>
    assert.fail("TLS 검증을 우회하는 요청은 전송하지 않아야 한다."),
  );
  await assert.rejects(requestJson("https://example.test/api/health"), {
    code: "TLS_VERIFICATION_DISABLED",
  });
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("invalid URL schemes and embedded credentials never reach Fetch", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", () =>
    assert.fail("Invalid URL must not be sent"),
  );
  for (const address of [
    "file:///workspace/data.json",
    "ftp://example.test",
    "https://student:secret@example.test/api/health",
  ]) {
    await assert.rejects(requestJson(address), /HTTP 또는 HTTPS/);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("caller cancellation aborts pending HTTP request without a timeout error", async (t) => {
  const controller = new AbortController();
  const baseUrl = await listen(
    t,
    createServer(() => controller.abort()),
  );
  await assert.rejects(
    requestJson(baseUrl, { signal: controller.signal, timeoutMs: 5000 }),
    (error) =>
      error.name === "AbortError" &&
      error.diagnostic.phase === "awaiting_headers",
  );
});
