const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: sleep } = require("node:timers/promises");
const { runAgentTool } = require("../../src/network/agentToolRunner");
const job = { name: "get_diagnostics", args: {}, remainingMs: 1000 };

test("stalled tool times out and sends only a failure; late data is ignored", async () => {
  const controller = new AbortController(),
    delivered = [];
  let finish;
  const keepAlive = setTimeout(() => {}, 500);
  try {
    assert.equal(
      await runAgentTool(job, {
        signal: controller.signal,
        canSend: () => true,
        executeLimitMs: 20,
        reserveMs: 100,
        invoke: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
        deliver: async (result) => {
          delivered.push(result);
          return { accepted: true };
        },
      }),
      true,
    );
    finish({ secret: "late" });
    await sleep(10);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].ok, false);
    assert.match(delivered[0].error, /timed out/);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("cancellation, insufficient remaining time and rejected acknowledgement are respected", async () => {
  const controller = new AbortController();
  const options = {
    signal: controller.signal,
    canSend: () => true,
    reserveMs: 10,
    invoke: async () => ({ items: [] }),
    deliver: async () => ({ accepted: false }),
  };
  assert.equal(await runAgentTool(job, options), false);
  assert.equal(
    await runAgentTool(
      { ...job, remainingMs: 5 },
      { ...options, invoke: () => assert.fail("expired job invoked") },
    ),
    false,
  );
  const pending = runAgentTool(job, {
    ...options,
    invoke: () => new Promise(() => {}),
    deliver: () => assert.fail("cancelled job delivered"),
  });
  controller.abort();
  assert.equal(await pending, false);
});
