import test from "node:test";
import assert from "node:assert/strict";
import { waitForServiceReady } from "../service-readiness.mjs";

const serverUrl = "https://dslab-teaching-assistant.com";
const health = (runId) =>
  Response.json({
    ok: true,
    service: "lecture-control-tower",
    runId,
  });

test("public health must match the current local server run", async () => {
  const responses = [
    new Response("Bad gateway", { status: 502 }),
    health("previous-run"),
    health("current-run"),
  ];
  let attempts = 0;
  const runId = await waitForServiceReady(serverUrl, {
    expectedRunId: "current-run",
    wait: async () => {},
    fetchHealth: async (url, options) => {
      assert.equal(url, serverUrl + "/api/health");
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      attempts++;
      return responses.shift();
    },
  });
  assert.equal(runId, "current-run");
  assert.equal(attempts, 3);
});

test("a different server run or invalid response never reports readiness", async () => {
  for (const fetchHealth of [
    async () => health("old-run"),
    async () =>
      Response.json({
        ok: true,
        service: "another-server",
        runId: "current-run",
      }),
    async () => Response.json({ ok: true, service: "lecture-control-tower" }),
    async () => {
      throw Error("redirect");
    },
  ]) {
    await assert.rejects(
      waitForServiceReady(serverUrl, {
        expectedRunId: "current-run",
        fetchHealth,
        wait: async () => {},
        maxAttempts: 2,
      }),
      /Service not ready/,
    );
  }
});

test("local readiness returns the run ID for subsequent public validation", async () => {
  assert.equal(
    await waitForServiceReady("http://127.0.0.1:3000", {
      fetchHealth: async () => health("current-run"),
    }),
    "current-run",
  );
});

test("startup cancellation stops polling", async () => {
  await assert.rejects(
    waitForServiceReady(serverUrl, {
      isStopping: () => true,
      fetchHealth: () => assert.fail("cancelled"),
    }),
    /Startup cancelled/,
  );
});
