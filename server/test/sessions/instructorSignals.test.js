import test from "node:test";
import assert from "node:assert/strict";
import {
  createInstructorSignals,
  summarizeLectureSignals,
} from "../../src/services/instructorSignals.js";
import { createLectureServer } from "../../src/app.js";

test("instructor aggregate excludes identities and counts only valid active responses", () => {
  const students = new Map([
    ["seat-1", { signal: "green", studentName: "private" }],
    ["seat-2", { signal: "green" }],
    ["online-1", { signal: "red" }],
    ["online-2", { signal: null }],
  ]);
  assert.deepEqual(summarizeLectureSignals(students), {
    counts: { green: 2, yellow: 0, red: 1 },
    connected: 4,
    responded: 3,
  });
  students.delete("seat-1");
  assert.deepEqual(summarizeLectureSignals(students), {
    counts: { green: 1, yellow: 0, red: 1 },
    connected: 3,
    responded: 2,
  });
});

test("instructor code cannot be reused from other roles", () => {
  assert.throws(
    () =>
      createLectureServer({
        studentAccessCode: "same",
        instructorAccessCode: "same",
      }),
    /must differ/,
  );
  assert.throws(
    () =>
      createLectureServer({
        studentAccessCode: "student",
        dashboardAccessCode: "same",
        instructorAccessCode: "same",
      }),
    /must differ/,
  );
});

test("instructor token cannot authorize another server run or a website socket", async () => {
  const first = createInstructorSignals(new Map(), "instructor");
  const next = createInstructorSignals(new Map(), "instructor");
  const origin = "chrome-extension://" + "a".repeat(32);
  const { Readable } = await import("node:stream");
  const request = Readable.from([
    Buffer.from(JSON.stringify({ accessCode: "instructor" })),
  ]);
  Object.assign(request, {
    method: "POST",
    headers: { origin },
    socket: { remoteAddress: "127.0.0.1" },
  });
  let token;
  await first.handle(
    request,
    {
      writeHead(status) {
        assert.equal(status, 200);
      },
      end(body) {
        token = JSON.parse(body).token;
      },
    },
    "/api/instructor/login",
    "main",
  );
  const upgrade = {
    headers: { origin, "sec-websocket-protocol": "lct-instructor, " + token },
  };
  assert.equal(first.authorizeSocket(upgrade), true);
  assert.equal(next.authorizeSocket(upgrade), false);
  assert.equal(
    first.authorizeSocket({
      headers: { ...upgrade.headers, origin: "https://example.com" },
    }),
    false,
  );
});
