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

test("screen snapshot sync accepts binary JPEG frames and preserves version cursor", async (t) => {
  const requests = [];
  const received = [];
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  t.mock.method(globalThis, "fetch", async (path, init) => {
    requests.push({ path, accept: init?.headers?.Accept ?? "" });
    if (requests.length === 1) {
      return new Response(jpegBytes, {
        status: 200,
        headers: {
          "Content-Type": "image/jpeg",
          "X-LCT-Frame-Version": "share-1:100",
        },
      });
    }
    return new Response(null, { status: 204 });
  });
  const sync = startScreenSnapshotSync(
    "seat-1",
    (frame) => received.push(frame),
    () => assert.fail(),
  );
  await tick();
  await tick();
  assert.match(requests[0].accept, /image\/jpeg/);
  assert.equal(received.length, 1);
  assert.equal(received[0].version, "share-1:100");
  assert.equal(received[0].frame, null);
  assert.ok(received[0].frameBlob instanceof Blob);
  assert.equal(received[0].frameBlob.size, jpegBytes.length);
  sync.refresh();
  await tick();
  assert.match(requests[1].path, /version=share-1%3A100/);
  sync.stop();
});
