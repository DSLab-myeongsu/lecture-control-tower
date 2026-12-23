import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { createLectureServer } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";

const accessCode = "test-auth-code-2026";
async function setup(t, options = {}) {
  const server = createLectureServer({
    studentAccessCode: accessCode,
    ...options,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}/api/student/`;
}
const identity = (seatId = "seat-1") => ({ seatId, clientId: randomUUID() });
const connectHeaders = { "X-LCT-Access-Code": accessCode };
const sessionHeaders = (student, session) => ({
  Authorization: `Bearer ${session.sessionToken}`,
  "X-LCT-Run-Id": session.runId,
  "X-LCT-Seat-Id": student.seatId,
  "X-LCT-Client-Id": student.clientId,
});
async function post(
  base,
  action,
  student,
  headers = {},
  runId,
  id = randomUUID(),
) {
  const response = await fetch(base + action, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({
      id,
      clientId: student.clientId,
      runId,
      body: student,
    }),
  });
  return { status: response.status, data: await response.json() };
}
test("configuration requires an explicit nonempty code without length or character limits", () => {
  assert.throws(() => loadConfig({}), /STUDENT_ACCESS_CODE/);
  assert.throws(
    () => loadConfig({ STUDENT_ACCESS_CODE: "" }),
    /STUDENT_ACCESS_CODE/,
  );
  assert.throws(() => createLectureServer(), /STUDENT_ACCESS_CODE/);
  for (const code of ["1", "  수강생 !#  ", "x".repeat(300)]) {
    assert.equal(
      loadConfig({ STUDENT_ACCESS_CODE: code }).studentAccessCode,
      code,
    );
  }
});
test("student authenticator compares configured codes without trimming or length restrictions", async (t) => {
  for (const code of ["x", "  한글 !#  ", "long!".repeat(100)]) {
    const base = await setup(t, { studentAccessCode: code });
    const student = identity();
    const encode = (value) => ({
      "X-LCT-Access-Code-Base64": Buffer.from(value, "utf8").toString("base64"),
    });
    assert.equal(
      (await post(base, "connect", student, encode(code + " "))).status,
      401,
    );
    assert.equal(
      (
        await post(base, "connect", student, {
          "X-LCT-Access-Code-Base64": "invalid!!!!",
        })
      ).status,
      401,
    );
    assert.equal(
      (await post(base, "connect", student, encode(code))).status,
      200,
    );
  }
});

test("connect requires code; every student action requires matching token, run and envelope", async (t) => {
  const base = await setup(t);
  const student = identity();
  assert.equal((await post(base, "connect", student)).status, 401);
  assert.equal(
    (
      await post(base, "connect", student, {
        "X-LCT-Access-Code": "wrong-code-123",
      })
    ).status,
    401,
  );
  const connectId = randomUUID();
  const registration = await post(
    base,
    "connect",
    student,
    connectHeaders,
    undefined,
    connectId,
  );
  assert.equal(registration.status, 200);
  const session = registration.data;
  assert.match(session.sessionToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(
    (await post(base, "connect", student, connectHeaders)).status,
    403,
  );

  assert.equal(
    (await post(base, "connect", student, connectHeaders, undefined, connectId))
      .data.sessionToken,
    session.sessionToken,
  );
  const headers = sessionHeaders(student, session);
  for (const action of [
    "heartbeat",
    "disconnect",
    "help-request",
    "help-cancel",
    "agent:result",
    "work:sync",
    "work:chunk",
    "questions/send",
    "questions/list",
    "screen-share/start",
    "screen-share/stop",
    "screen-share/dismiss",
    "screen-share/frame",
  ]) {
    assert.equal((await post(base, action, student)).status, 401, action);
    assert.equal(
      (
        await post(
          base,
          action,
          student,
          { ...headers, Authorization: `Bearer ${"Z".repeat(43)}` },
          session.runId,
        )
      ).status,
      403,
      action,
    );
  }
  assert.equal((await post(base, "heartbeat", student, headers)).status, 400);
  assert.equal(
    (
      await post(
        base,
        "heartbeat",
        student,
        { ...headers, "X-LCT-Run-Id": randomUUID() },
        session.runId,
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await post(
        base,
        "heartbeat",
        { ...student, seatId: "seat-2" },
        headers,
        session.runId,
      )
    ).status,
    400,
  );
  assert.equal(
    (await post(base, "heartbeat", student, headers, session.runId)).status,
    200,
  );
});
test("unauthenticated stalled JSON and binary uploads do not reserve upload capacity", async (t) => {
  const base = await setup(t, { maxConcurrentUploads: 1 });
  const student = identity();
  const { data: session } = await post(
    base,
    "connect",
    student,
    connectHeaders,
  );
  const headers = sessionHeaders(student, session);
  for (const [action, contentType] of [
    ["work:sync", "application/json"],
    ["work:chunk", "application/octet-stream"],
  ]) {
    const status = await new Promise((resolve, reject) => {
      const upload = request(
        base + action,
        {
          method: "POST",
          headers: { "Content-Type": contentType, "Content-Length": 1000000 },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      upload.on("error", reject);
      t.after(() => upload.destroy());
      upload.flushHeaders();
    });
    assert.equal(status, 401);
    assert.equal(
      (await post(base, "work:sync", student, headers, session.runId)).status,
      200,
    );
  }
});
test("explicit disconnect rotates token and rejects delayed requests from the previous session", async (t) => {
  const base = await setup(t);
  const student = identity();
  const { data: first } = await post(base, "connect", student, connectHeaders);
  const previousHeaders = sessionHeaders(student, first);
  assert.equal(
    (await post(base, "disconnect", student, previousHeaders, first.runId))
      .status,
    200,
  );
  const { data: second } = await post(base, "connect", student, connectHeaders);
  assert.notEqual(first.sessionToken, second.sessionToken);
  assert.equal(
    (await post(base, "heartbeat", student, previousHeaders, first.runId))
      .status,
    403,
  );
  assert.equal(
    (
      await post(
        base,
        "heartbeat",
        student,
        sessionHeaders(student, second),
        second.runId,
      )
    ).status,
    200,
  );
  const restarted = await setup(t);
  assert.equal(
    (await post(restarted, "heartbeat", student, previousHeaders, first.runId))
      .status,
    409,
  );
});

test("all onsite and online students authenticate with the same code but have independent sessions", async (t) => {
  const base = await setup(t);
  const onsite = identity("seat-1");
  const otherOnsite = identity("seat-2");
  const online = identity("online-1");
  for (const student of [onsite, otherOnsite, online]) {
    assert.equal(
      (
        await post(base, "connect", student, {
          "X-LCT-Access-Code": "previous-seat-code",
        })
      ).data.code,
      "ACCESS_CODE_INVALID",
    );
  }
  const first = await post(base, "connect", onsite, connectHeaders);
  const second = await post(base, "connect", otherOnsite, connectHeaders);
  const third = await post(base, "connect", online, connectHeaders);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(third.status, 200);
  assert.equal(
    new Set([
      first.data.sessionToken,
      second.data.sessionToken,
      third.data.sessionToken,
    ]).size,
    3,
  );
  assert.equal(
    (await post(base, "connect", identity("seat-1"), connectHeaders)).data.code,
    "SEAT_OCCUPIED",
  );
  assert.equal(
    (
      await post(
        base,
        "connect",
        { ...identity("seat-3"), attendanceMode: "online" },
        connectHeaders,
      )
    ).status,
    400,
  );

  assert.equal(
    (
      await post(
        base,
        "heartbeat",
        otherOnsite,
        sessionHeaders(otherOnsite, first.data),
        first.data.runId,
      )
    ).status,
    403,
  );
  assert.equal(
    (await post(base, "heartbeat", online, connectHeaders, third.data.runId))
      .status,
    401,
  );
});

test("seat layout changes remain available when a student upload slot is occupied", async (t) => {
  const base = await setup(t, { maxConcurrentUploads: 1 });
  const student = identity();
  const { data: session } = await post(
    base,
    "connect",
    student,
    connectHeaders,
  );
  const upload = request(base + "work:sync", {
    method: "POST",
    headers: {
      ...sessionHeaders(student, session),
      "Content-Type": "application/json",
      "Content-Length": 1000000,
    },
  });
  upload.on("error", () => {});
  t.after(() => upload.destroy());
  upload.flushHeaders();

  let busy = false;
  for (let attempt = 0; attempt < 20 && !busy; attempt++) {
    busy =
      (
        await post(
          base,
          "work:sync",
          student,
          sessionHeaders(student, session),
          session.runId,
        )
      ).status === 429;
    if (!busy) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(busy, true);
  const { createSeatLayoutStore } =
    await import("../../src/repositories/seatLayout.js");
  const candidate = createSeatLayoutStore().snapshot();
  const response = await fetch(
    base.replace("/student/", "/dashboard/") + "seat-layout",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: randomUUID(),
        clientId: randomUUID(),
        runId: session.runId,
        body: { ...candidate, runId: session.runId },
      }),
    },
  );
  assert.equal(response.status, 200);
});
