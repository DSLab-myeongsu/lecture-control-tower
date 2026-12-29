import test from "node:test";
import assert from "node:assert/strict";
import { connectPublicTunnel } from "../cloudflare-tunnel.mjs";
import { PRODUCTION_SERVER_URL } from "../../extension/chrome-extension/src/server-origins.js";

test("managed Named Tunnel uses its token via env without exposing it in CLI arguments", async () => {
  const commands = [];
  const expectedRunId = "current-run";
  let checks = 0;
  await connectPublicTunnel({
    expectedRunId,
    tunnelToken: " configured-token ",
    environment: { PATH: "/test", TUNNEL_TOKEN: "old-token" },
    startService: (...args) => commands.push(args),
    waitForReady: async (url, options) => {
      assert.equal(url, PRODUCTION_SERVER_URL);
      assert.equal(options.expectedRunId, expectedRunId);
      if (++checks === 1) throw new Error("Connector not running");
    },
  });
  assert.deepEqual(commands, [
    [
      ["tunnel", "run"],
      ".",
      {
        executable: "cloudflared",
        label: "Cloudflare Tunnel",
        env: { PATH: "/test", TUNNEL_TOKEN: "configured-token" },
        quietOnShutdown: true,
      },
    ],
  ]);
  assert.ok(commands[0][0].every((arg) => !arg.includes("configured-token")));
});

test("external Named Tunnel is not started a second time", async () => {
  for (const tunnelToken of [undefined, "", "  "]) {
    await connectPublicTunnel({
      expectedRunId: "current-run",
      tunnelToken,
      startService: () => assert.fail("external connector is already managed"),
      waitForReady: async (url, options) => {
        assert.equal(url, PRODUCTION_SERVER_URL);
        assert.equal(options.expectedRunId, "current-run");
      },
    });
  }
});

test("failed route health check prints configuration guidance rather than claiming readiness", async () => {
  await assert.rejects(
    connectPublicTunnel({
      expectedRunId: "current-run",
      startService: () => assert.fail("external connector"),
      waitForReady: async () => {
        throw Error("Service not ready");
      },
    }),
    /Named Tunnel route \(http:\/\/127\.0\.0\.1:3000\)/,
  );
});

test("configured token does not launch a duplicate healthy connector", async () => {
  await connectPublicTunnel({
    expectedRunId: "run",
    tunnelToken: "token",
    startService: () => assert.fail("duplicate connector"),
    waitForReady: async (url, options) => {
      assert.equal(url, PRODUCTION_SERVER_URL);
      assert.equal(options.expectedRunId, "run");
      assert.equal(options.maxAttempts, 2);
    },
  });
});
