import { test } from "node:test";
import assert from "node:assert/strict";
import {
  connectionMode,
  isTrustedTunnelHttps,
} from "../../src/http/connectionSecurity.js";

function makeRequest({
  remoteAddress = "127.0.0.1",
  encrypted = false,
  headers = {},
} = {}) {
  return {
    socket: { remoteAddress, encrypted },
    headers,
  };
}

test("direct local requests resolve to main and direct TLS requests resolve to tls", () => {
  assert.equal(
    connectionMode(
      makeRequest({
        remoteAddress: "127.0.0.1",
        headers: { host: "127.0.0.1:3000" },
      }),
    ),
    "main",
  );
  assert.equal(
    connectionMode(
      makeRequest({
        remoteAddress: "::1",
        headers: { host: "localhost:3000" },
      }),
    ),
    "main",
  );
  assert.equal(
    connectionMode(
      makeRequest({
        remoteAddress: "203.0.113.10",
        encrypted: true,
        headers: { host: "dslab-teaching-assistant.com" },
      }),
    ),
    "tls",
  );
});

test("Cloudflare Named Tunnel HTTPS requests are accepted with X-Forwarded-Proto, Cf-Visitor, or Forwarded", () => {
  const validHeaderSets = [
    {
      host: "dslab-teaching-assistant.com",
      "x-forwarded-proto": "https",
    },
    {
      host: "dslab-teaching-assistant.com",
      "x-forwarded-proto": "HTTPS",
    },
    {
      host: "dslab-teaching-assistant.com",
      "x-forwarded-proto": " https , https ",
    },
    {
      host: "dslab-teaching-assistant.com",
      "cf-connecting-ip": "203.0.113.20",
      "cf-ray": "9123456789abcdef-ICN",
      "cf-visitor": '{"scheme":"https"}',
    },
    {
      host: "dslab-teaching-assistant.com",
      "x-forwarded-proto": "https",
      "cf-visitor": '{"scheme":"https"}',
    },
    {
      host: "dslab-teaching-assistant.com",
      forwarded: 'for=203.0.113.20;proto="https";host=dslab-teaching-assistant.com',
    },
    {
      host: "dslab-teaching-assistant.com",
      upgrade: "websocket",
      "x-forwarded-proto": "wss",
    },
  ];
  for (const headers of validHeaderSets) {
    const req = makeRequest({ remoteAddress: "127.0.0.1", headers });
    assert.equal(isTrustedTunnelHttps(req), true, JSON.stringify(headers));
    assert.equal(connectionMode(req), "tunnel", JSON.stringify(headers));
  }
});

test("plain HTTP, conflicting proxy headers, malformed Cf-Visitor, and non-loopback spoofed headers are rejected", () => {
  const rejectedRequests = [
    makeRequest({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "dslab-teaching-assistant.com",
        "x-forwarded-proto": "http",
      },
    }),
    makeRequest({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "dslab-teaching-assistant.com",
        "x-forwarded-proto": "https, http",
      },
    }),
    makeRequest({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "dslab-teaching-assistant.com",
        "cf-visitor": '{"scheme":"http"}',
      },
    }),
    makeRequest({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "dslab-teaching-assistant.com",
        "cf-visitor": "{invalid-json",
      },
    }),
    makeRequest({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "dslab-teaching-assistant.com",
        "x-forwarded-proto": "http",
        "cf-visitor": '{"scheme":"https"}',
      },
    }),
    makeRequest({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "dslab-teaching-assistant.com",
        "x-forwarded-proto": "https",
        "cf-visitor": '{"scheme":"http"}',
      },
    }),
    makeRequest({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "dslab-teaching-assistant.com",
        forwarded: "for=203.0.113.20;proto=http",
      },
    }),
    makeRequest({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "dslab-teaching-assistant.com",
        "x-forwarded-proto": "wss",
      },
    }),
    makeRequest({
      remoteAddress: "203.0.113.10",
      headers: {
        host: "dslab-teaching-assistant.com",
        "x-forwarded-proto": "https",
        "cf-visitor": '{"scheme":"https"}',
      },
    }),
  ];
  for (const req of rejectedRequests) {
    assert.equal(isTrustedTunnelHttps(req), false);
    assert.equal(connectionMode(req, false), null);
  }
});

test("allowExternalHttp permits direct external HTTP without proxy proto headers, but still rejects explicit HTTP proxy headers", () => {
  assert.equal(
    connectionMode(
      makeRequest({
        remoteAddress: "192.168.1.50",
        headers: { host: "192.168.1.10:3000" },
      }),
      true,
    ),
    "external",
  );
  assert.equal(
    connectionMode(
      makeRequest({
        remoteAddress: "127.0.0.1",
        headers: {
          host: "dslab-teaching-assistant.com",
          "cf-visitor": '{"scheme":"http"}',
        },
      }),
      true,
    ),
    null,
  );
});
