import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startLectureHttpTest } from "../../test-support/lectureHttp.js";
import { once } from "node:events";

test("online screen share is session scoped, local-view only, and stops without retaining a frame", async (t) => {
  const { post, dashboard, read } = await startLectureHttpTest(t);
  const student = { seatId: "online-2", clientId: randomUUID() };
  await post("student/connect", student);
  const viewer = await dashboard();
  assert.equal(
    (await post("dashboard/screen-share/request", { seatId: student.seatId }))
      .status,
    200,
  );
  assert.ok((await post("student/work:sync", student)).body.screenShareInvite);
  assert.equal(
    (
      await post("student/screen-share/start", {
        ...student,
        clientId: randomUUID(),
      })
    ).status,
    403,
  );
  const { shareId } = (await post("student/screen-share/start", student)).body;
  assert.ok(shareId);
  viewer.emit("screen:subscribe", student.seatId);
  await post("dashboard/ping", { seatId: student.seatId });
  const frame = Buffer.from([255, 216, 255, 217]);
  const displayed = once(viewer, "screen:frame");
  assert.equal(
    (await post("student/screen-share/frame", { ...student, shareId, frame }))
      .status,
    200,
  );
  assert.deepEqual((await displayed)[0].frame, frame);
  assert.equal(
    (
      await read("dashboard/screen-share?seatId=online-2", {
        Origin: "https://other.example",
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await post("student/screen-share/frame", {
        ...student,
        shareId: "wrong",
        frame,
      })
    ).status,
    409,
  );
  const ended = once(viewer, "screen:ended");
  assert.equal(
    (await post("student/screen-share/stop", { ...student, shareId })).status,
    200,
  );
  assert.equal((await ended)[0].seatId, student.seatId);
  assert.equal(
    (await read("dashboard/screen-share?seatId=online-2")).status,
    404,
  );
});
