import { test } from "node:test";
import assert from "node:assert/strict";
import {
  startDashboardSnapshotSync,
  startScreenSnapshotSync,
  retryInterval,
} from "../../src/shared/remoteDashboardTransport.ts";
const tick = () => new Promise((resolve) => setImmediate(resolve));
test("dashboard snapshot fetches only on invalidation with cursor", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (path) => {
    requests.push(path);
    return Response.json({
      runId: "run",
      cursor: 3,
      reset: requests.length === 1,
      events: [],
    });
  });
  const sync = startDashboardSnapshotSync({
    onEvents() {},
    onDisconnect() {
      assert.fail();
    },
  });
  t.after(sync.stop);
  assert.equal(requests.length, 0);
  sync.refresh();
  await tick();
  sync.refresh();
  await tick();
  assert.match(requests[1], /runId=run&cursor=3/);
  assert.equal(requests.length, 2);
});
test("screen snapshot updates only on frame signal and stops cleanly", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (path) => {
    requests.push(path);
    return Response.json({ seatId: "seat-1", version: "v1", frame: null });
  });
  const sync = startScreenSnapshotSync(
    "seat-1",
    () => {},
    () => assert.fail(),
  );
  await tick();
  sync.refresh();
  await tick();
  assert.match(requests[1], /version=v1/);
  sync.stop();
  sync.refresh();
  await tick();
  assert.equal(requests.length, 2);
  assert.ok(retryInterval(1000, 100, () => 1) <= 30000);
});
