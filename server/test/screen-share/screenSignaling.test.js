import { test } from "node:test";
import assert from "node:assert/strict";
import {
  closeScreenViewer,
  activeRelayViewers,
  updateRelayViewer,
  mergeIceCandidates,
  registerScreenViewer,
} from "../../src/services/screenSignaling.js";

test("closeScreenViewer removes the viewer from both viewers and relayViewers", () => {
  const now = 1_000_000;
  const share = {
    trickle: true,
    viewers: new Map(),
    closedViewers: new Map(),
    relayViewers: new Map([
      ["viewer-1:conn-1", now + 25_000],
      ["viewer-2:conn-2", now + 25_000],
    ]),
  };

  assert.equal(
    registerScreenViewer(
      share,
      "viewer-1:conn-1",
      { type: "offer", sdp: "v=0-1" },
      true,
      now,
    ),
    200,
  );
  assert.equal(
    registerScreenViewer(
      share,
      "viewer-2:conn-2",
      { type: "offer", sdp: "v=0-2" },
      true,
      now,
    ),
    200,
  );

  closeScreenViewer(share, "viewer-1:conn-1", true, now + 1000);

  assert.equal(share.viewers.has("viewer-1:conn-1"), false);
  assert.equal(share.relayViewers.has("viewer-1:conn-1"), false);
  assert.equal(share.closedViewers.has("viewer-1:conn-1"), true);
  assert.equal(share.viewers.has("viewer-2:conn-2"), true);
  assert.equal(share.relayViewers.has("viewer-2:conn-2"), true);

  // 종료된 scoped 연결 ID는 TTL 동안 재등록이 차단된다.
  assert.equal(
    registerScreenViewer(
      share,
      "viewer-1:conn-1",
      { type: "offer", sdp: "v=0-1" },
      true,
      now + 2000,
    ),
    409,
  );
});

test("registerScreenViewer keeps answer on identical SDP and rejects replacement on scoped id", () => {
  const now = 2_000_000;
  const share = { trickle: true };
  const offer = { type: "offer", sdp: "v=0-original" };

  assert.equal(
    registerScreenViewer(share, "viewer-1:conn-1", offer, true, now),
    200,
  );
  share.viewers.get("viewer-1:conn-1").answer = {
    type: "answer",
    sdp: "v=0-answer",
  };

  assert.equal(
    registerScreenViewer(share, "viewer-1:conn-1", offer, true, now + 500),
    200,
  );
  assert.deepEqual(share.viewers.get("viewer-1:conn-1").answer, {
    type: "answer",
    sdp: "v=0-answer",
  });
  assert.equal(
    registerScreenViewer(
      share,
      "viewer-1:conn-1",
      { type: "offer", sdp: "v=0-replaced" },
      true,
      now + 1000,
    ),
    409,
  );
});

test("mergeIceCandidates deduplicates valid entries and ignores malformed items", () => {
  const list = [];
  const valid = {
    candidate: "candidate:1 1 UDP 2122252543 127.0.0.1 50000 typ host",
    sdpMid: "0",
    sdpMLineIndex: 0,
    usernameFragment: "ufrag",
  };
  mergeIceCandidates(list, [
    valid,
    { ...valid },
    { candidate: "invalid", sdpMid: "0", sdpMLineIndex: 0 },
    { candidate: valid.candidate, sdpMid: null, sdpMLineIndex: null },
  ]);
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], valid);
});

test("relay lease expiry and renewal do not affect another viewer", () => {
  const share = {};
  assert.equal(updateRelayViewer(share, "viewer-a", true, 1000), 200);
  assert.equal(updateRelayViewer(share, "viewer-b", true, 1000), 200);
  assert.equal(updateRelayViewer(share, "viewer-b", true, 20000), 200);
  assert.deepEqual([...activeRelayViewers(share, 26000).keys()], ["viewer-b"]);
  assert.equal(activeRelayViewers(share, 45000).size, 0);
});

test("updateRelayViewer enforces maximum concurrent relay viewers", () => {
  const share = {};
  for (let i = 0; i < 16; i++) {
    assert.equal(updateRelayViewer(share, `relay-${i}`, true, 1000), 200);
  }
  assert.equal(updateRelayViewer(share, "relay-0", true, 2000), 200);
  assert.equal(updateRelayViewer(share, "relay-overflow", true, 2000), 429);
  assert.equal(updateRelayViewer(share, "relay-overflow", true, 30000), 200);
});
