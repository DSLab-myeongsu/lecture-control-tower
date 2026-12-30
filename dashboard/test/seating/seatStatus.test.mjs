import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getSeatTone,
  getSeatHelpStatuses,
} from "../../src/features/seating/utils/seatStatus.ts";

const studentWithError = {
  isConnected: true,
  hasError: true,
  hasHelpRequest: true,
  activeHelpRequestId: "request-1",
};

test("help request appearance takes priority over an existing error", () => {
  assert.equal(getSeatTone(studentWithError, "pending"), "help");
  assert.equal(getSeatTone(studentWithError, "in_progress"), "in_progress");
  assert.equal(getSeatTone(studentWithError), "error");
  assert.equal(getSeatTone({ isConnected: true, hasError: false }), "normal");
  assert.equal(getSeatTone(), "offline");
});

test("active help request remains visible with an error and disappears after cancellation", () => {
  const request = { id: "request-1", seatId: "seat-1", status: "pending" };
  const students = { "seat-1": studentWithError };
  assert.equal(
    getSeatHelpStatuses([request], students).get("seat-1"),
    "pending",
  );
  assert.equal(
    getSeatHelpStatuses([{ ...request, status: "cancelled" }], students).get(
      "seat-1",
    ),
    undefined,
  );
});

test("previous student support never overrides the current seat connection", () => {
  const oldRequest = {
    id: "old-request",
    seatId: "seat-1",
    status: "in_progress",
  };
  const students = {
    "seat-1": { isConnected: true, activeHelpRequestId: null },
  };
  assert.equal(
    getSeatHelpStatuses([oldRequest], students).get("seat-1"),
    undefined,
  );
  assert.equal(getSeatTone(students["seat-1"]), "normal");
  const current = { ...oldRequest, id: "current-request" };
  students["seat-1"].activeHelpRequestId = current.id;
  assert.equal(
    getSeatHelpStatuses([oldRequest, current], students).get("seat-1"),
    "in_progress",
  );
});

test("recovering seats remain visibly distinct from genuinely vacant seats", async () => {
  const { isSeatProtected } =
    await import("../../src/features/seating/utils/seatStatus.ts");
  const recovering = { isConnected: false, isRecovering: true };
  assert.equal(getSeatTone(recovering), "recovering");
  assert.equal(isSeatProtected(recovering), true);
  assert.equal(isSeatProtected({ isConnected: false }), false);
});

test("dashboard transport failure shows unconfirmed instead of vacant or connected seats", async () => {
  const { getSeatConnectionLabel } =
    await import("../../src/features/seating/utils/seatStatus.ts");
  for (const status of [
    undefined,
    { isConnected: true },
    { isConnected: false, isRecovering: true },
  ]) {
    assert.equal(getSeatTone(status, undefined, false), "unknown");
    assert.equal(getSeatConnectionLabel(status, false), "확인 불가");
  }
  assert.equal(getSeatConnectionLabel(undefined), "미접속");
});

test("seat screen share indicator stays active from request through active sharing and clears on end or disconnect", async () => {
  const { getSeatScreenShareState, getSeatScreenShareLabel } =
    await import("../../src/features/seating/utils/seatStatus.ts");

  assert.equal(
    getSeatScreenShareState({ isConnected: true, screenShareRequestState: "student_pending" }, true),
    "student_pending",
  );
  assert.equal(getSeatScreenShareLabel("student_pending"), "화면 공유 요청");

  assert.equal(
    getSeatScreenShareState({ isConnected: true, screenShareRequestState: "accepted" }, true),
    "accepted",
  );
  assert.equal(getSeatScreenShareLabel("accepted"), "화면 공유 대기");

  assert.equal(
    getSeatScreenShareState({ isConnected: true, screenShareRequestState: "active" }, true),
    "active",
  );
  assert.equal(getSeatScreenShareLabel("active"), "화면 공유 중");

  for (const endedState of ["cancelled", "declined", "expired", null, undefined]) {
    assert.equal(
      getSeatScreenShareState({ isConnected: true, screenShareRequestState: endedState }, true),
      null,
    );
  }
  assert.equal(
    getSeatScreenShareState({ isConnected: false, screenShareRequestState: "active" }, true),
    null,
  );
  assert.equal(
    getSeatScreenShareState({ isConnected: true, screenShareRequestState: "active" }, false),
    null,
  );
  assert.equal(getSeatScreenShareLabel(null), null);
});
