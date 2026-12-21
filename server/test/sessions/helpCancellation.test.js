import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startLectureHttpTest } from "../../test-support/lectureHttp.js";

const makeStudent = (seatId) => ({ seatId, clientId: randomUUID() });

test("student can cancel own pending or accepted call, cannot cancel stale or foreign calls, and can request again", async (t) => {
  const { post, get } = await startLectureHttpTest(t);
  const student = makeStudent("seat-1");
  const other = makeStudent("seat-2");
  await post("student/connect", student);
  await post("student/connect", other);
  const first = (await post("student/help-request", student)).body.request;
  assert.equal(
    (await post("student/help-cancel", { ...other, id: first.id })).status,
    409,
  );
  assert.equal(
    (
      await post("student/help-cancel", {
        ...student,
        clientId: other.clientId,
        id: first.id,
      })
    ).status,
    403,
  );
  const cancelled = await post("student/help-cancel", {
    ...student,
    id: first.id,
  });
  assert.equal(cancelled.body.request.status, "cancelled");
  assert.ok(cancelled.body.request.cancelledAt);
  assert.equal(
    (await post("student/work:sync", student)).body.activeHelpRequestId,
    null,
  );
  assert.equal(
    (
      await post("dashboard/help-requests/start", {
        id: first.id,
        expectedRevision: first.revision,
      })
    ).status,
    409,
  );
  const second = (await post("student/help-request", student)).body.request;
  assert.notEqual(first.id, second.id);
  assert.equal(
    (await post("student/help-cancel", { ...student, id: first.id })).status,
    409,
  );
  await post("dashboard/help-requests/start", {
    id: second.id,
    expectedRevision: second.revision,
  });
  assert.equal(
    (await post("student/help-cancel", { ...student, id: second.id })).status,
    200,
  );
  assert.equal(
    (await post("dashboard/help-requests/complete", { id: second.id })).status,
    409,
  );
  assert.equal(
    (await get("dashboard/help-requests")).items.filter(
      (item) => item.status === "cancelled",
    ).length,
    2,
  );

  assert.equal(
    (await get("dashboard/logs")).filter(
      (item) => item.type === "help_cancelled",
    ).length,
    0,
  );
});
