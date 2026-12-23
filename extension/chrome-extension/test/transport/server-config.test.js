import test from "node:test";
import assert from "node:assert/strict";
import { resolveStudentServer } from "../../src/server-config.js";

test("manual local build uses localhost without a tunnel URL", () => {
  for (const origin of ["", undefined])
    assert.equal(resolveStudentServer(origin), "http://localhost:3000");
});

test("production automatically uses the issued tunnel origin", () => {
  for (const origin of [
    "https://first.trycloudflare.com",
    "https://second.trycloudflare.com",
  ])
    assert.equal(resolveStudentServer(origin), origin);
});

test("unsafe or non-tunnel production addresses are rejected", () => {
  for (const origin of [
    "http://example.com",
    "https://example.com",
    "https://tunnel.trycloudflare.com.evil.test",
    "https://u:p@tunnel.trycloudflare.com",
    "https://tunnel.trycloudflare.com:443",
    "https://tunnel.trycloudflare.com/path",
    "https://tunnel.trycloudflare.com\n",
  ])
    assert.throws(() => resolveStudentServer(origin));
});
