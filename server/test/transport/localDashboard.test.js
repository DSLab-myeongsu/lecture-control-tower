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

test("local dashboard rejects an external socket even with a local Host, and permits IPv6 loopback", () => {
  for (const remoteAddress of [
    "192.0.2.10",
    "::ffff:192.0.2.10",
    "2001:db8::1",
  ]) {
    assert.equal(
      isLocalDashboardRequest({
        socket: { remoteAddress },
        headers: { host: "localhost:5173" },
      }),
      false,
    );
  }
  for (const remoteAddress of ["::1", "::ffff:127.0.0.1"]) {
    assert.equal(
      isLocalDashboardRequest({
        socket: { remoteAddress },
        headers: { host: "[::1]:5173", origin: "http://[::1]:5173" },
      }),
      true,
    );
  }
});

test("local dashboard rejects every supported forwarding header and cross-site navigation", () => {
  const headers = { host: "localhost:5173", origin: "http://localhost:5173" };
  for (const [name, value] of Object.entries({
    forwarded: "for=192.0.2.10",
    "x-forwarded-for": "192.0.2.10",
    "x-forwarded-proto": "https",
    "x-forwarded-host": "remote.example",
    "cf-connecting-ip": "192.0.2.10",
    "cf-ray": "test",
    "cf-visitor": '{"scheme":"https"}',
    "sec-fetch-site": "cross-site",
  })) {
    assert.equal(
      isLocalDashboardRequest({
        socket: { remoteAddress: "127.0.0.1" },
        headers: { ...headers, [name]: value },
      }),
      false,
      name,
    );
  }
});
