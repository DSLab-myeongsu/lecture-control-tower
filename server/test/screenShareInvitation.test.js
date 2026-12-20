import { test } from "node:test";
import assert from "node:assert/strict";
import { createSessionActions } from "../src/services/sessionActions.js";

function fixture() {
  const student = { clientId: "student", screenShareAvailable: true };
  const handle = createSessionActions({
    students: new Map([["online-1", student]]),
    log: () => {},
  });
  const call = (role, action, extra = {}) =>
    handle({
      role,
      action: `screen-share/${action}`,
      secureStudent: true,
      body: { seatId: "online-1", clientId: "student", ...extra },
    });
  return { student, call };
}

test("cancelled or expired accepted invitation cannot start sharing", async () => {
  const { student, call } = fixture();
  for (const cancel of [true, false]) {
    await call("dashboard", "request");
    const invite = student.screenShareInvite;
    assert.equal(
      (await call("student", "dismiss", { invite, accepted: true })).status,
      200,
    );
    if (cancel) await call("dashboard", "request", { cancel: true });
    else student.screenShareRequestExpiresAt = Date.now() - 1;
    assert.equal((await call("student", "start", { invite })).status, 409);
    assert.equal(student.screenShare, undefined);
  }
});

test("accepted invitation starts once; viewer survives a 30 second signaling gap", async () => {
  const { student, call } = fixture();
  await call("dashboard", "request");
  const invite = student.screenShareInvite;
  await call("student", "dismiss", { invite, accepted: true });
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
  const { student, call } = fixture();
  student.telemetrySessionId = "current-session";
  await call("student", "start");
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
<<<<<<< HEAD
  const { createLectureServer } =
    await import("../test-support/studentAuth.js");
=======
  const { createLectureServer } = await import("../test-support/studentAuth.js");
>>>>>>> 279184e (fix: AI 오류 원인 분석 영역 중복 생성 문제 해결)
  const { makeClient } = await import("../test-support/httpClient.js");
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
  assert.equal((await post("student/connect", student)).status, 200);
<<<<<<< HEAD
  assert.equal(
    (await post("dashboard/screen-share/request", { seatId: student.seatId }))
      .status,
    200,
  );
  const invite = (await post("student/heartbeat", student)).data
    .screenShareInvite;
  assert.ok(invite);
  assert.equal(
    (
      await post("student/screen-share/dismiss", {
        ...student,
        invite,
        accepted: true,
      })
    ).status,
    200,
  );
  assert.equal((await post("student/suspend", student)).status, 200);
  assert.equal((await post("student/connect", student)).status, 200);
  assert.equal(
    (await post("dashboard/screen-share/request", { seatId: student.seatId }))
      .status,
    200,
  );
  const next = (await post("student/heartbeat", student)).data
    .screenShareInvite;
=======
  assert.equal((await post("dashboard/screen-share/request", { seatId: student.seatId })).status, 200);
  const invite = (await post("student/heartbeat", student)).data.screenShareInvite;
  assert.ok(invite);
  assert.equal((await post("student/screen-share/dismiss", { ...student, invite, accepted: true })).status, 200);
  assert.equal((await post("student/suspend", student)).status, 200);
  assert.equal((await post("student/connect", student)).status, 200);
  assert.equal((await post("dashboard/screen-share/request", { seatId: student.seatId })).status, 200);
  const next = (await post("student/heartbeat", student)).data.screenShareInvite;
>>>>>>> 279184e (fix: AI 오류 원인 분석 영역 중복 생성 문제 해결)
  assert.ok(next);
  assert.notEqual(next, invite);
});
