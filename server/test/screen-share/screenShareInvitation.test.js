import { test } from "node:test";
import assert from "node:assert/strict";
import { createSessionActions } from "../../src/services/sessionActions.js";

function fixture() {
  const student = {
    clientId: "student",
    chromeOwner: true,
    telemetrySessionId: "session-1",
    screenShareAvailable: true,
  };
  const handle = createSessionActions({
    students: new Map([["online-1", student]]),
    log: () => {},
    broadcastStudents: () => {},
    notify: () => {},
  });
  const call = (role, action, extra = {}) =>
    handle({
      role,
      action:
        role === "student"
          ? `chrome/screen-share/${action}`
          : `screen-share/${action}`,
      secureStudent: true,
      body: {
        seatId: "online-1",
        clientId: "student",
        sessionId: "session-1",
        ...extra,
      },
    });
  async function startShare(extra = {}) {
    await call("student", "request");
    const invite = student.screenShareInvite;
    await call("dashboard", "request", {
      accept: true,
      sessionId: student.telemetrySessionId,
    });
    return call("student", "start", { invite, ...extra });
  }
  return { student, call, startShare };
}

test("cancelled or expired accepted invitation cannot start sharing", async () => {
  const { student, call } = fixture();
  // 대시보드에서 직접 요청은 차단된다.
  assert.equal((await call("dashboard", "request")).status, 403);
  for (const cancel of [true, false]) {
    assert.equal((await call("student", "request")).status, 200);
    const invite = student.screenShareInvite;
    if (cancel) {
      assert.equal(
        (await call("dashboard", "request", { cancel: true })).status,
        200,
      );
    } else {
      assert.equal(
        (await call("dashboard", "request", { accept: true })).status,
        200,
      );
      student.screenShareRequestExpiresAt = Date.now() - 1;
    }
    assert.equal((await call("student", "start", { invite })).status, 409);
    assert.equal(student.screenShare, undefined);
  }
});

test("accepted invitation starts once; viewer survives a 30 second signaling gap", async () => {
  const { student, call } = fixture();
  assert.equal((await call("student", "request")).status, 200);
  const invite = student.screenShareInvite;
  assert.equal(
    (await call("dashboard", "request", { accept: true })).status,
    200,
  );
  assert.equal((await call("student", "start", { invite })).status, 200);
  assert.equal((await call("student", "start", { invite })).status, 409);
  await call("dashboard", "signal", {
    viewerId: "viewer",
    shareId: student.screenShare.id,
    offer: { type: "offer", sdp: "test" },
  });
  student.screenShare.viewers.get("viewer").updatedAt = Date.now() - 30000;
  assert.equal(
    (await call("dashboard", "signal", { viewerId: "viewer" })).data
      .viewerRegistered,
    true,
  );
  student.screenShare.viewers.get("viewer").updatedAt = Date.now() - 121000;
  assert.equal(
    (await call("dashboard", "signal", { viewerId: "viewer" })).data
      .viewerRegistered,
    false,
  );
});

test("stale share identifiers cannot close or replace a newer viewer", async () => {
  const { student, call, startShare } = fixture();
  student.telemetrySessionId = "current-session";
  await startShare();
  const shareId = student.screenShare.id;
  const offer = { type: "offer", sdp: "test" };
  assert.equal(
    (
      await call("dashboard", "signal", {
        viewerId: "viewer",
        offer,
        shareId,
        sessionId: "old-session",
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await call("dashboard", "signal", {
        viewerId: "viewer",
        offer,
        shareId,
        sessionId: "current-session",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call("dashboard", "signal", {
        viewerId: "viewer",
        close: true,
        shareId: "old-share",
        sessionId: "current-session",
      })
    ).status,
    409,
  );
  assert.ok(student.screenShare.viewers.has("viewer"));
});

test("suspension clears accepted screen invitations so reconnect can request again", async (t) => {
  const { createLectureServer } =
    await import("../../test-support/studentAuth.js");
  const { makeClient } = await import("../../test-support/httpClient.js");
  const { randomUUID } = await import("node:crypto");
  const { once } = await import("node:events");
  const server = createLectureServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const { post } = makeClient(t, `http://127.0.0.1:${server.address().port}`);
  const student = { seatId: "online-1", clientId: randomUUID() };
  const connected = await post("student/connect", {
    seatNumber: 1,
    attendanceMode: "online",
    chromeOwner: true,
    clientId: student.clientId,
  });
  assert.equal(connected.status, 200);
  assert.equal(
    (await post("student/chrome/screen-share/request", student)).status,
    200,
  );
  const invite = (await post("student/chrome/state", student)).data
    .screenShareInvite;
  assert.ok(invite);
  const snapshot = await (
    await fetch(
      `http://127.0.0.1:${server.address().port}/api/dashboard/snapshot`,
    )
  ).json();
  const sessionId = snapshot.events
    .find(({ event }) => event === "students")
    .payload.find(({ seatId }) => seatId === student.seatId).sessionId;
  assert.equal(
    (
      await post("dashboard/screen-share/request", {
        seatId: student.seatId,
        sessionId,
        accept: true,
      })
    ).status,
    200,
  );
  assert.equal((await post("student/disconnect", student)).status, 200);
  const reconnected = await post("student/connect", {
    seatNumber: 1,
    attendanceMode: "online",
    chromeOwner: true,
    clientId: student.clientId,
  });
  assert.equal(reconnected.status, 200);
  assert.equal(
    (await post("student/chrome/screen-share/request", student)).status,
    200,
  );
  const next = (await post("student/chrome/state", student)).data
    .screenShareInvite;
  assert.ok(next);
  assert.notEqual(next, invite);
});

test("connection IDs isolate delayed close and offer requests and relay trickle candidates", async () => {
  const { student, call, startShare } = fixture();
  student.telemetrySessionId = "current-session";
  await startShare({ trickle: true });
  const shareId = student.screenShare.id;
  const oldId = "10000000-0000-4000-8000-000000000001";
  const newId = "10000000-0000-4000-8000-000000000002";
  const offer = { type: "offer", sdp: "offer-sdp" };
  const signal = (connectionId, extra = {}) =>
    call("dashboard", "signal", {
      viewerId: "viewer",
      connectionId,
      shareId,
      sessionId: "current-session",
      ...extra,
    });
  assert.equal((await signal(oldId, { offer, trickle: true })).status, 200);
  assert.equal((await signal(newId, { offer, trickle: true })).status, 200);
  await signal(oldId, { close: true });
  assert.equal((await signal(oldId, { offer })).status, 409);
  const candidate = {
    candidate: "candidate:1 1 UDP 1 127.0.0.1 1111 typ host",
    sdpMid: "0",
  };
  await signal(newId, {
    offerSdp: offer.sdp,
    candidates: [candidate, candidate, { candidate: "invalid" }],
    iceComplete: true,
  });
  let result = await call("student", "signal", { shareId });
  assert.equal(result.data.viewers.length, 1);
  const viewer = result.data.viewers[0];
  assert.equal(viewer.viewerId, `viewer:${newId}`);
  assert.equal(viewer.trickle, true);
  assert.equal(viewer.offerCandidates.length, 1);
  assert.equal(viewer.offerIceComplete, true);
  const answer = { type: "answer", sdp: "answer-sdp" };
  await call("student", "signal", {
    shareId,
    answers: [{ viewerId: viewer.viewerId, offerSdp: offer.sdp, answer }],
    candidateUpdates: [
      {
        viewerId: viewer.viewerId,
        offerSdp: offer.sdp,
        candidates: [candidate],
        iceComplete: true,
      },
    ],
  });
  // 동일 SDP 재전송은 응답 및 후보를 지우지 않는다.
  await signal(newId, { offer, trickle: true });
  result = await signal(newId);
  assert.deepEqual(result.data.answer, answer);
  assert.equal(result.data.answerCandidates.length, 1);
  assert.equal(result.data.answerIceComplete, true);
  assert.equal(result.data.viewerRegistered, true);
});

test("older screen clients retain non-trickle signaling", async () => {
  const { student, call, startShare } = fixture();
  await startShare();
  const shareId = student.screenShare.id;
  const offer = { type: "offer", sdp: "offer" };
  const response = await call("dashboard", "signal", {
    viewerId: "viewer",
    shareId,
    trickle: true,
    offer,
  });
  assert.equal(response.data.trickle, false);
  const result = await call("student", "signal", { shareId });
  assert.equal(result.data.viewers[0].trickle, undefined);
});

test("reconnect confirms only the still-active share and suspension invalidates it", async (t) => {
  const { createLectureServer } =
    await import("../../test-support/studentAuth.js");
  const { makeClient } = await import("../../test-support/httpClient.js");
  const { randomUUID } = await import("node:crypto");
  const { once } = await import("node:events");
  const server = createLectureServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const { post } = makeClient(t, `http://127.0.0.1:${server.address().port}`);
  const student = { seatId: "online-1", clientId: randomUUID() };
  const initial = await post("student/connect", student);
  assert.equal(initial.data.screenShareId, null);
  const started = await post("student/screen-share/start", student);
  assert.equal(started.status, 200);
  const reconnected = await post("student/connect", student);
  assert.equal(reconnected.status, 200);
  assert.equal(reconnected.data.screenShareId, started.data.shareId);
  assert.equal(reconnected.data.sessionToken, initial.data.sessionToken);
  assert.equal((await post("student/suspend", student)).status, 200);
  const restored = await post("student/connect", student);
  assert.equal(restored.status, 200);
  assert.equal(restored.data.screenShareId, null);
  assert.equal(
    (
      await post("student/screen-share/signal", {
        ...student,
        shareId: started.data.shareId,
      })
    ).status,
    409,
  );
});

test("multiple dashboards keep independent direct connections and relay leases", async () => {
  const { student, call, startShare } = fixture();
  await startShare({ trickle: true });
  const shareId = student.screenShare.id;
  const directId = "10000000-0000-4000-8000-000000000001";
  const relayId = "10000000-0000-4000-8000-000000000002";
  const signal = (viewerId, connectionId, extra = {}) =>
    call("dashboard", "signal", { viewerId, connectionId, shareId, ...extra });
  const senderSignal = (extra = {}) =>
    call("student", "signal", { shareId, ...extra });

  for (const viewer of ["local", "remote-1", "remote-2"]) {
    assert.equal(
      (
        await signal(viewer, directId, {
          offer: { type: "offer", sdp: `offer-${viewer}` },
          trickle: true,
        })
      ).status,
      200,
    );
    assert.equal(
      (await signal(viewer, relayId, { relayRequested: true })).status,
      200,
    );
  }
  const initial = await senderSignal();
  assert.equal(initial.data.viewers.length, 3);
  assert.equal(initial.data.relayRequested, true);

  await senderSignal({
    answers: initial.data.viewers.map(({ viewerId, offer }) => ({
      viewerId,
      offerSdp: offer.sdp,
      answer: { type: "answer", sdp: `answer-${viewerId}` },
    })),
  });
  for (const viewer of ["local", "remote-1", "remote-2"]) {
    assert.equal(
      (await signal(viewer, directId)).data.answer.sdp,
      `answer-${viewer}:${directId}`,
    );
  }

  // 한 시청자의 P2P 성공과 다른 시청자의 P2P 재연결은 중계 요청을 종료하지 않는다.
  await signal("local", relayId, { close: true });
  await signal("remote-1", directId, { close: true });
  assert.equal((await senderSignal()).data.relayRequested, true);
  assert.equal(
    (await signal("remote-2", directId)).data.viewerRegistered,
    true,
  );
  await signal("remote-1", relayId, { close: true });
  assert.equal((await senderSignal()).data.relayRequested, true);
  await signal("remote-2", relayId, { close: true });
  assert.equal((await senderSignal()).data.relayRequested, false);

  // 종료 직후 늦게 도착한 중계 요청 또는 이전 공유 요청은 다시 살아나지 않는다.
  assert.equal(
    (await signal("remote-2", relayId, { relayRequested: true })).status,
    409,
  );
  assert.equal(
    (
      await signal("remote-3", relayId, {
        shareId: "old-share",
        relayRequested: true,
      })
    ).status,
    409,
  );
  assert.equal((await senderSignal()).data.relayRequested, false);
});

test("dashboard can cancel accepted and active shares without stopping a newer share", async () => {
  const { student, call, startShare } = fixture();
  await call("student", "request");
  const invite = student.screenShareInvite;
  await call("dashboard", "request", { accept: true });
  assert.equal(
    (
      await call("dashboard", "request", {
        stop: true,
        operationId: invite,
        sessionId: "old-session",
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await call("dashboard", "request", {
        stop: true,
        operationId: invite,
      })
    ).status,
    200,
  );
  assert.equal((await call("student", "start", { invite })).status, 409);
  assert.equal(student.screenShareRequestState, "cancelled");
  const started = await startShare();
  const shareId = started.data.shareId;
  assert.equal(
    (
      await call("dashboard", "request", {
        stop: true,
        operationId: invite,
      })
    ).status,
    409,
  );
  assert.equal(student.screenShare.id, shareId);
  assert.equal(
    (
      await call("dashboard", "request", {
        stop: true,
        operationId: shareId,
      })
    ).status,
    200,
  );
  assert.equal(student.screenShare, undefined);
  assert.equal((await call("student", "signal", { shareId })).status, 409);
  const newer = await startShare();
  assert.equal(
    (
      await call("dashboard", "request", {
        stop: true,
        operationId: shareId,
      })
    ).status,
    409,
  );
  assert.equal(student.screenShare.id, newer.data.shareId);
});
