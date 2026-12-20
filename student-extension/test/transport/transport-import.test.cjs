const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { requestJson } = require("../../src/network/httpClient");

test("installed Fetch implementation sends and receives JSON", async (t) => {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    response.end(
      JSON.stringify({ method: request.method, body: JSON.parse(body) }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const response = await requestJson(
    `http://127.0.0.1:${server.address().port}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ok: true }),
    },
  );
  assert.deepEqual(await response.json(), {
    method: "POST",
    body: { ok: true },
  });
});
