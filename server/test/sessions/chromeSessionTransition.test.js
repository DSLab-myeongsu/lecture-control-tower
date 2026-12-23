import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createActionRoutes } from "../../src/http/actionRoutes.js";
import { issueSession } from "../../src/services/studentAuth.js";

for (const action of ["chrome/state", "disconnect"]) {
  for (const transition of [
    "active-to-reserved",
    "reserved-to-active",
    "replaced",
    "expired",
  ]) {
    test(`Chrome ${action}: ${transition} during request body reception`, async (t) => {
      const seatId = "online-1";
      const clientId = randomUUID();
      const runId = randomUUID();
      const student = { seatId, clientId, chromeOwner: true, seatNumber: 1 };
      const token = issueSession(student, randomUUID());
      const students = new Map();
      const recoverableStudents = new Map();
      const reserve = () => {
        students.delete(seatId);
        recoverableStudents.set(seatId, {
          student,
          expiresAt: Date.now() + 300_000,
        });
      };
      const activate = () => {
        recoverableStudents.delete(seatId);
        students.set(seatId, student);
      };
      if (transition === "reserved-to-active" || transition === "expired")
        reserve();
      else activate();

      const replacement = { seatId, clientId: randomUUID(), chromeOwner: true };
      let released = false;
      const route = createActionRoutes({
        studentAccessCode: "test",
        students,
        recoverableStudents,
        activityLogs: { run: { id: runId } },
        seatLayout: { numberFor: () => 1 },
        helpRequests: { activeFor: () => null },
        onlineQuestions: { replyCount: () => 0 },
        log: () => {},
        releaseRecovery: (releasedSeat, releasedStudent) => {
          assert.equal(releasedStudent, student);
          recoverableStudents.delete(releasedSeat);
          released = true;
        },
        handleAction: async ({
          action: requestedAction,
          recoveringStudent,
        }) => {
          if (requestedAction === "connect") {
            assert.equal(recoveringStudent, student);
            activate();
          } else {
            assert.equal(requestedAction, "disconnect");
            assert.equal(students.get(seatId), student);
            students.delete(seatId);
            released = true;
          }
          return { status: 200, data: { ok: true } };
        },
      });
      t.after(() => route.close());

      const bytes = Buffer.from(
        JSON.stringify({
          id: randomUUID(),
          clientId,
          runId,
          body: { seatId, clientId },
        }),
      );
      const request = {
        method: "POST",
        url: "/api/student/" + action,
        complete: true,
        headers: {
          origin: "chrome-extension://" + "a".repeat(32),
          host: "localhost:3000",
          authorization: "Bearer " + token,
          "x-lct-seat-id": seatId,
          "x-lct-client-id": clientId,
          "x-lct-run-id": runId,
          "content-length": bytes.length,
        },
        socket: { remoteAddress: "127.0.0.1" },
        async *iterator() {
          // 헤더 인증 후 본문 수신 전에 좌석 상태가 바뀌는 상황을 재현한다.
          if (transition === "active-to-reserved") reserve();
          else if (transition === "reserved-to-active") activate();
          else if (transition === "replaced") students.set(seatId, replacement);
          else recoverableStudents.get(seatId).expiresAt = Date.now() - 1;
          yield bytes;
        },
      };
      let status, result;
      await route(
        request,
        {
          writeHead(value) {
            status = value;
          },
          end(body) {
            result = JSON.parse(body);
          },
          setHeader() {},
        },
        "main",
      );

      if (transition === "replaced" || transition === "expired") {
        assert.equal(status, 404);
        assert.equal(result.code, "SESSION_CHANGED");
        assert.equal(released, false);
        if (transition === "replaced")
          assert.equal(students.get(seatId), replacement);
        return;
      }
      assert.equal(status, 200);
      assert.equal(recoverableStudents.has(seatId), false);
      if (action === "disconnect") {
        assert.equal(released, true);
        assert.equal(students.has(seatId), false);
      } else {
        assert.equal(students.get(seatId), student);
        assert.equal(result.seatNumber, 1);
      }
    });
  }
}
