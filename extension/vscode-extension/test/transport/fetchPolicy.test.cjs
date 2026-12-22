const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const clientSource = readFileSync(
  join(__dirname, "../../src/network/httpClient.js"),
  "utf8",
);

function loadMockClient(fetchImplementation, environment = {}) {
  const module = { exports: {} };
  runInNewContext(clientSource, {
    module,
    process: { ...process, env: environment },
    URL,
    Buffer,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: fetchImplementation,
    require,
  });
  return module.exports;
}

test("student HTTP client uses native Fetch without a custom dispatcher", async () => {
  let requestOptions;
  const client = loadMockClient(async (url, options) => {
    assert.equal(url, "https://example.test/api/health");
    requestOptions = options;
    return new Response('{"ok":true}');
  });
  const response = await client.requestJson("https://example.test/api/health");
  assert.equal(requestOptions.dispatcher, undefined);
  assert.equal(requestOptions.redirect, "manual");
  assert.equal(response.diagnostic.fetchImplementation, "native-fetch");
  assert.equal((await response.json()).ok, true);
});

test("student HTTP client blocks an insecure TLS environment before sending (mock)", async () => {
  let requestCount = 0;
  const client = loadMockClient(
    async () => {
      requestCount++;
    },
    { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
  );
  await assert.rejects(client.requestJson("https://example.test/api/health"), {
    code: "TLS_VERIFICATION_DISABLED",
  });
  assert.equal(requestCount, 0);
});
