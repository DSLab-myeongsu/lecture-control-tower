import { test } from "node:test";
import assert from "node:assert/strict";
import { isLocalDashboardRequest } from "../../src/http/localDashboard.js";

test("local dashboard permits same origin but rejects unrelated local and forwarded origins", () => {
  const request = (headers) => ({
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "localhost:5173", ...headers },
  });
  assert.equal(
    isLocalDashboardRequest(request({ origin: "http://localhost:5173" })),
    true,
  );
  assert.equal(isLocalDashboardRequest(request({})), true);
  assert.equal(
    isLocalDashboardRequest(request({ origin: "http://localhost:9999" })),
    false,
  );
  assert.equal(
    isLocalDashboardRequest(request({ origin: "https://example.com" })),
    false,
  );
  assert.equal(
    isLocalDashboardRequest(request({ "x-forwarded-proto": "https" })),
    false,
  );
});
