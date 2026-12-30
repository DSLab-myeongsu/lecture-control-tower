import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequestHandler } from "../../src/http/requestHandler.js";

test("rotated work buffer advertises absolute cursors and new terminal updates change ETag", async (t) => {
  const events = Array.from({ length: 500 }, (_, index) => ({
    id: `snapshot-${index}`,
    capturedAt: new Date(1700000000000 + index).toISOString(),
    trigger: "live_update",
    hasCompleteProject: index === 25,
  }));
  const student = {
    seatId: "seat-1",
    telemetrySessionId: "session-1",
    workSnapshots: events.slice(-20).reverse(),
    workSyncEvents: events,
    workSyncOffset: 10,
  };
  const handler = createRequestHandler({
    students: new Map([[student.seatId, student]]),
    telemetryStore: {},
    errorAnalyzer: { configured: false },
    log: () => {},
  });
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    handler.close();
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}/api/dashboard/work-snapshots?seatId=seat-1`;
  const listResponse = await fetch(url + "&view=list");
  const list = await listResponse.json();
  assert.equal(list.syncOffset, 10);
  assert.equal(list.syncCursor, 510);
  assert.equal(list.syncStartCursor, 35);
  const page = await (
    await fetch(url + "&view=sync&sessionId=session-1&after=509")
  ).json();
  assert.equal(page.items[0].id, "snapshot-499");
  assert.equal(page.nextCursor, 510);

  // 최근 20개 목록은 동일해도 신규 수신 순번은 계속 증가해야 한다.
  events.shift();
  events.push({
    id: "delayed-terminal-update",
    capturedAt: events[0].capturedAt,
    trigger: "live_update",
  });
  student.workSyncOffset++;
  const changed = await fetch(url + "&view=list", {
    headers: { "If-None-Match": listResponse.headers.get("etag") },
  });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).syncCursor, 511);
  assert.equal(
    (await fetch(url + "&view=sync&sessionId=session-1&after=10")).status,
    409,
  );
});
