import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLectureServer } from "../../src/app.js";
import { loadConfig, loadServerConfig } from "../../src/config.js";
import { createSeatLayoutStore } from "../../src/repositories/seatLayout.js";

const commonCode = "test-common-code-2026";

async function setup(t, options = {}) {
  const server = createLectureServer({
    studentAccessCode: commonCode,
    ...options,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  async function post(
    path,
    body,
    { runId, code, session, id = randomUUID() } = {},
  ) {
    const headers = { "Content-Type": "application/json" };
    if (code) headers["X-LCT-Access-Code"] = code;
    if (session)
      Object.assign(headers, {
        Authorization: `Bearer ${session.sessionToken}`,
        "X-LCT-Seat-Id": body.seatId,
        "X-LCT-Client-Id": body.clientId,
        "X-LCT-Run-Id": session.runId,
      });
    if (body.extensionHostId) headers["X-LCT-Host-Id"] = body.extensionHostId;
    const response = await fetch(base + path, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id,
        clientId: body.clientId ?? randomUUID(),
        runId: runId ?? session?.runId,
        body,
      }),
    });
    return { status: response.status, data: await response.json() };
  }
  async function get(path) {
    const response = await fetch(base + path);
    return response.json();
  }
  const runId = (await get("dashboard/logs?page=1")).run.id;
  return { post, get, runId, base };
}

function student(seatNumber, deviceId = randomUUID()) {
  return {
    seatNumber,
    attendanceMode: "onsite",
    clientId: randomUUID(),
    deviceId,
  };
}
const pause = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

// 실제 HTTP 요청 사이에 테스트 시각만 진행하고 서버의 정리 주기를 기다린다.
function controlSessionTime(t) {
  let currentTime = Date.now();
  t.mock.method(Date, "now", () => currentTime);
  return (milliseconds) => {
    currentTime += milliseconds;
  };
}
async function waitForState(readState, predicate) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const state = await readState();
    if (predicate(state)) return state;
    await pause(50);
  }
  assert.fail("Expected session state was not reached");
}
const waitForOffline = (get, seatId) =>
  waitForState(
    () => get(`dashboard/work-snapshots?view=list&seatId=${seatId}`),
    (state) => !state.sessionId,
  );

test("CLI uses only .env access codes; no fallback to environment or old credential files", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "lct-credentials-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const envFile = join(folder, ".env");
  const previousCode = join(folder, "common-code");
  writeFileSync(previousCode, "previous-code");
  const env = {
    STUDENT_ACCESS_CODE: "inherited",
    DASHBOARD_ACCESS_CODE: "inherited-ta",
    STUDENT_ACCESS_CODE_FILE: previousCode,
    STUDENT_SEAT_CODES: "1",
    LECTURE_ID: "old-id",
    LECTURE_ID_FILE: join(folder, "lecture-id"),
  };
  assert.throws(() => loadServerConfig(env, envFile), /STUDENT_ACCESS_CODE/);
  writeFileSync(envFile, "STUDENT_ACCESS_CODE=\nDASHBOARD_ACCESS_CODE=ta\n");
  assert.throws(() => loadServerConfig(env, envFile), /STUDENT_ACCESS_CODE/);
  writeFileSync(envFile, "STUDENT_ACCESS_CODE=a\n");
  assert.throws(() => loadServerConfig(env, envFile), /DASHBOARD_ACCESS_CODE/);
  writeFileSync(
    envFile,
    'STUDENT_ACCESS_CODE=" 한글 !@# "\nDASHBOARD_ACCESS_CODE=b\nLECTURE_NAME=AI_Agent\n',
  );
  const first = loadServerConfig(env, envFile);
  const second = loadServerConfig(env, envFile);
  assert.equal(first.studentAccessCode, " 한글 !@# ");
  assert.equal(first.dashboardAccessCode, "b");
  assert.equal(first.lectureId, second.lectureId);
  assert.equal(first.lectureId, "AI_Agent");
  assert.equal(first.lectureId, first.lectureName);
  assert.equal(existsSync(join(folder, "lecture-id")), false);
  assert.equal(readFileSync(previousCode, "utf8"), "previous-code");
  writeFileSync(envFile, "STUDENT_ACCESS_CODE=x\nDASHBOARD_ACCESS_CODE=y\n");
  assert.equal(loadServerConfig(env, envFile).studentAccessCode, "x");
  assert.equal(loadServerConfig(env, envFile).dashboardAccessCode, "y");
  assert.equal(
    loadConfig({ STUDENT_ACCESS_CODE: "x" }).dashboardAccessCode,
    null,
  );
});

test("an installation cannot occupy two active or reserved seats, but explicit release permits a new seat", async (t) => {
  const advanceTime = controlSessionTime(t);
  const { post, get } = await setup(t, { sessionTimeoutMs: 100 });
  const first = student(1);
  const registration = await post("student/connect", first, {
    code: commonCode,
  });
  assert.equal(registration.status, 200);
  const second = student(2, first.deviceId);
  assert.equal(
    (await post("student/connect", second, { code: commonCode })).data.code,
    "DEVICE_ALREADY_CONNECTED",
  );
  advanceTime(101);
  await waitForOffline(get, registration.data.seatId);
  assert.equal(
    (await post("student/connect", second, { code: commonCode })).data.code,
    "DEVICE_ALREADY_CONNECTED",
  );
  const identity = { ...first, seatId: registration.data.seatId };
  assert.equal(
    (await post("student/disconnect", identity, { session: registration.data }))
      .status,
    200,
  );
  assert.equal(
    (await post("student/connect", second, { code: commonCode })).status,
    200,
  );
});

test("reloaded extension restores the original reserved session and invalidates previous AI consent", async (t) => {
  const advanceTime = controlSessionTime(t);
  const { post, get } = await setup(t, { sessionTimeoutMs: 100 });
  const first = student(1);
  const initial = (await post("student/connect", first, { code: commonCode }))
    .data;
  const identity = { ...first, seatId: initial.seatId, runId: initial.runId };
  await post(
    "student/work:sync",
    { ...identity, aiAnalysisAllowed: true },
    { session: initial },
  );
  const help = await post("student/help-request", identity, {
    session: initial,
  });
  assert.equal(help.status, 200);
  advanceTime(101);
  await waitForOffline(get, initial.seatId);
  const restored = await post(
    "student/connect",
    { ...identity, resetConsent: true },
    { code: commonCode, session: initial },
  );
  assert.equal(restored.status, 200);
  assert.equal(restored.data.sessionToken, initial.sessionToken);
  const heartbeat = await post("student/heartbeat", identity, {
    session: restored.data,
  });
  assert.equal(heartbeat.data.activeHelpRequestId, help.data.request.id);
  const work = await get("dashboard/work-snapshots?view=list&seatId=seat-1");
  assert.equal(work.aiAllowed, false);
});

test("common code works after seat layout changes; old seat code APIs are unavailable", async (t) => {
  const { post, runId } = await setup(t);
  const layout = createSeatLayoutStore().snapshot();
  assert.equal((await post("dashboard/seat-layout", layout)).status, 409);
  assert.equal(
    (
      await post(
        "dashboard/seat-layout",
        { ...layout, runId: "old-run" },
        { runId },
      )
    ).status,
    409,
  );
  assert.equal(
    (await post("dashboard/seat-access-code", { seatId: "seat-1" }, { runId }))
      .status,
    404,
  );
  assert.equal(
    (
      await post(
        "dashboard/seat-access-code/rotate",
        { seatId: "seat-1" },
        { runId },
      )
    ).status,
    404,
  );
  const candidate = {
    ...layout,
    gridRows: 8,
    nextSeatId: 62,
    seatPositions: [
      ...layout.seatPositions.filter((seat) => seat.id !== "seat-1"),
      { id: "seat-61", row: 6, column: 0 },
    ],
  };
  assert.equal(
    (await post("dashboard/seat-layout", candidate, { runId })).status,
    200,
  );
  assert.equal(
    (
      await post(
        "student/connect",
        { ...student(1), seatId: "seat-1" },
        { code: commonCode },
      )
    ).status,
    400,
  );
  const added = await post("student/connect", student(60), {
    code: commonCode,
  });
  assert.equal(added.status, 200);
  assert.equal(added.data.seatId, "seat-61");
});

test("server restart cannot silently map an old seat ID to a newly created seat with the same number", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "lct-seat-restart-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const layoutFile = join(folder, "layout.json");
  const firstServer = await setup(t, { layoutFile });
  const first = student(1);
  const session = (
    await firstServer.post("student/connect", first, { code: commonCode })
  ).data;
  await firstServer.post(
    "student/disconnect",
    { ...first, seatId: session.seatId },
    { session },
  );
  const layout = createSeatLayoutStore(layoutFile).snapshot();
  const candidate = {
    ...layout,
    nextSeatId: 62,
    seatPositions: [
      ...layout.seatPositions.filter((seat) => seat.id !== session.seatId),
      { id: "seat-61", row: 0, column: 0 },
    ],
  };
  assert.equal(
    (
      await firstServer.post("dashboard/seat-layout", candidate, {
        runId: firstServer.runId,
      })
    ).status,
    200,
  );
  const secondServer = await setup(t, { layoutFile });
  const result = await secondServer.post(
    "student/connect",
    { ...first, seatId: session.seatId, runId: session.runId },
    { code: commonCode, session },
  );
  assert.equal(result.status, 409);
  assert.ok(
    [
      "SEAT_LAYOUT_CHANGED",
      "REGISTRATION_RETIRED",
      "SERVER_RUN_CHANGED",
    ].includes(result.data.code),
  );
});

test("recovery expiry cancels only unfinished support and keeps its reason in history", async (t) => {
  const advanceTime = controlSessionTime(t);
  const { post, get } = await setup(t, {
    sessionTimeoutMs: 100,
    sessionRecoveryMs: 100,
  });
  const first = student(1);
  const session = (await post("student/connect", first, { code: commonCode }))
    .data;
  const identity = { ...first, seatId: session.seatId };
  const request = (await post("student/help-request", identity, { session }))
    .data.request;
  advanceTime(101);
  await waitForOffline(get, session.seatId);
  assert.equal(
    (await get("dashboard/help-requests")).items.find(
      (item) => item.id === request.id,
    ).status,
    "pending",
  );
  advanceTime(101);
  const closed = await waitForState(
    async () =>
      (await get("dashboard/help-requests")).items.find(
        (item) => item.id === request.id,
      ),
    (item) => item?.status === "cancelled",
  );
  assert.equal(closed.status, "cancelled");
  assert.equal(closed.cancelReason, "재접속 대기 시간 만료");
});

test("a saved connection cannot silently enter a different explicitly configured lecture", async (t) => {
  const { post } = await setup(t, { lectureId: "second-lecture" });
  const first = student(1);
  const result = await post(
    "student/connect",
    { ...first, lectureId: "first-lecture" },
    { code: commonCode },
  );
  assert.equal(result.status, 409);
  assert.equal(result.data.code, "LECTURE_CHANGED");
});

test("a second extension host cannot share the live session; suspend permits safe transfer and preserves support", async (t) => {
  const { post, get } = await setup(t);
  const originalHost = { ...student(1), extensionHostId: randomUUID() };
  const initial = (
    await post("student/connect", originalHost, { code: commonCode })
  ).data;
  const identity = {
    ...originalHost,
    seatId: initial.seatId,
    runId: initial.runId,
  };
  const secondHost = { ...identity, extensionHostId: randomUUID() };
  const support = await post("student/help-request", identity, {
    session: initial,
  });
  assert.equal(support.status, 200);

  const conflict = await post(
    "student/connect",
    { ...secondHost, resetConsent: true },
    { code: commonCode, session: initial },
  );
  assert.equal(conflict.data.code, "HOST_ALREADY_ACTIVE");
  assert.equal(
    (await post("student/disconnect", secondHost, { session: initial })).data
      .code,
    "HOST_ALREADY_ACTIVE",
  );
  assert.equal(
    (await post("student/heartbeat", identity, { session: initial })).status,
    200,
  );
  assert.equal(
    (await post("student/suspend", identity, { session: initial })).status,
    200,
  );
  assert.equal(
    (await post("student/suspend", identity, { session: initial })).status,
    200,
  );
  assert.equal(
    (await post("student/connect", student(1), { code: commonCode })).data.code,
    "SEAT_RESERVED",
  );
  const restored = await post("student/connect", secondHost, {
    code: commonCode,
    session: initial,
  });
  assert.equal(restored.status, 200);
  assert.notEqual(restored.data.sessionToken, initial.sessionToken);
  const heartbeat = await post("student/heartbeat", secondHost, {
    session: restored.data,
  });
  assert.equal(heartbeat.data.activeHelpRequestId, support.data.request.id);
  const oldDisconnect = await post("student/disconnect", identity, {
    session: initial,
  });
  assert.equal(oldDisconnect.status, 403);
  assert.equal(
    (await post("student/heartbeat", secondHost, { session: restored.data }))
      .status,
    200,
  );
  assert.equal(
    (await post("student/disconnect", secondHost, { session: restored.data }))
      .status,
    200,
  );
  const closed = (await get("dashboard/help-requests")).items.find(
    (item) => item.id === support.data.request.id,
  );
  assert.equal(closed.status, "cancelled");
});

test("changing the shared code rejects the previous code on all seats", async (t) => {
  const newCode = "replacement-common-code";
  const { post } = await setup(t, { studentAccessCode: newCode });
  for (const attendanceMode of ["onsite", "online"]) {
    const identity = { ...student(1), attendanceMode };
    assert.equal(
      (await post("student/connect", identity, { code: commonCode })).data.code,
      "ACCESS_CODE_INVALID",
    );
    assert.equal(
      (await post("student/connect", identity, { code: newCode })).status,
      200,
    );
  }
});

test("TA-revoked connection stays revoked after restarting the same lecture", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "lct-revocation-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const layoutFile = join(folder, "layout.json");
  const options = { layoutFile, lectureId: "same-lecture" };
  const first = await setup(t, options);
  const identity = student(1);
  const registration = (
    await first.post("student/connect", identity, { code: commonCode })
  ).data;
  const work = await first.get(
    "dashboard/work-snapshots?seatId=seat-1&view=list",
  );
  const disconnected = await first.post(
    "dashboard/student-disconnect",
    {
      seatId: registration.seatId,
      sessionId: work.sessionId,
      runId: registration.runId,
    },
    { runId: first.runId },
  );
  assert.equal(disconnected.status, 200);
  const restarted = await setup(t, options);
  const previous = {
    ...identity,
    seatId: registration.seatId,
    lectureId: registration.lectureId,
    runId: registration.runId,
    layoutGeneration: registration.layoutGeneration,
  };
  assert.equal(
    (
      await restarted.post("student/connect", previous, {
        code: commonCode,
        session: registration,
      })
    ).data.code,
    "SESSION_REVOKED",
  );
  assert.equal(
    (
      await restarted.post(
        "student/connect",
        { ...identity, clientId: randomUUID() },
        { code: commonCode },
      )
    ).status,
    200,
  );
  const newLecture = await setup(t, {
    ...options,
    lectureId: "different-lecture",
  });
  assert.equal(
    (await newLecture.post("student/connect", identity, { code: commonCode }))
      .status,
    200,
  );
});

test("reset changes layout generation without changing the shared access code", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "lct-auth-reset-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const layoutFile = join(folder, "layout.json");
  const options = { layoutFile, lectureId: "reset-lecture" };
  const first = await setup(t, options);
  const identity = student(1);
  const registration = (
    await first.post("student/connect", identity, { code: commonCode })
  ).data;
  const previous = {
    ...identity,
    seatId: registration.seatId,
    runId: registration.runId,
    lectureId: registration.lectureId,
    layoutGeneration: registration.layoutGeneration,
  };
  assert.equal(
    (await first.post("student/suspend", previous, { session: registration }))
      .status,
    200,
  );
  const restarted = await setup(t, options);
  assert.equal(
    (
      await restarted.post("student/connect", previous, {
        code: commonCode,
        session: registration,
      })
    ).data.code,
    "SERVER_RUN_CHANGED",
  );
  const reset = await setup(t, { ...options, resetSeatLayout: true });
  assert.equal(
    (
      await reset.post("student/connect", previous, {
        code: commonCode,
        session: registration,
      })
    ).data.code,
    "SEAT_LAYOUT_CHANGED",
  );
  const fresh = await reset.post("student/connect", student(1), {
    code: commonCode,
  });
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.data.layoutGeneration, registration.layoutGeneration);
});

test("legacy security files preserve revoked sessions but discard seat code rotations", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "lct-security-migration-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const layoutFile = join(folder, "layout.json");
  const options = { layoutFile, lectureId: "migration-lecture" };
  const first = await setup(t, options);
  const identity = student(1);
  const registration = (
    await first.post("student/connect", identity, { code: commonCode })
  ).data;
  const work = await first.get(
    "dashboard/work-snapshots?seatId=seat-1&view=list",
  );
  assert.equal(
    (
      await first.post(
        "dashboard/student-disconnect",
        {
          seatId: registration.seatId,
          sessionId: work.sessionId,
          runId: registration.runId,
        },
        { runId: first.runId },
      )
    ).status,
    200,
  );
  const securityFile = layoutFile + ".revocations.json";
  const previousSecurity = JSON.parse(readFileSync(securityFile, "utf8"));
  writeFileSync(
    securityFile,
    JSON.stringify({
      ...previousSecurity,
      rotations: { "seat-1": randomUUID() },
      allowConfiguredCodes: false,
    }),
  );
  const restarted = await setup(t, options);
  const migrated = JSON.parse(readFileSync(securityFile, "utf8"));
  assert.deepEqual(
    migrated.revokedClientHashes,
    previousSecurity.revokedClientHashes,
  );
  assert.deepEqual(
    migrated.closedRegistrationHashes,
    previousSecurity.closedRegistrationHashes,
  );
  assert.equal(Object.hasOwn(migrated, "rotations"), false);
  assert.equal(Object.hasOwn(migrated, "allowConfiguredCodes"), false);
  assert.equal(
    (await restarted.post("student/connect", identity, { code: commonCode }))
      .data.code,
    "SESSION_REVOKED",
  );
  assert.equal(
    (await restarted.post("student/connect", student(1), { code: commonCode }))
      .status,
    200,
  );
});

test("lost takeover response can be recovered with the same saved request ID even after another extension host restarts", async (t) => {
  const advanceTime = controlSessionTime(t);
  const { post, get } = await setup(t, { sessionTimeoutMs: 100 });
  const originalHost = { ...student(1), extensionHostId: randomUUID() };
  const initial = (
    await post("student/connect", originalHost, { code: commonCode })
  ).data;
  const identity = {
    ...originalHost,
    seatId: initial.seatId,
    runId: initial.runId,
  };
  assert.equal(
    (await post("student/heartbeat", identity, { session: initial })).status,
    200,
  );
  assert.equal(
    (await post("student/suspend", identity, { session: initial })).status,
    200,
  );

  // 새 호스트가 서버의 새 토큰을 받지 못했다고 가정한다.
  const recoveryRequestId = randomUUID();
  const secondHost = { ...identity, extensionHostId: randomUUID() };
  const takeover = await post("student/connect", secondHost, {
    code: commonCode,
    session: initial,
    id: recoveryRequestId,
  });
  assert.equal(takeover.status, 200);
  assert.notEqual(takeover.data.sessionToken, initial.sessionToken);
  const retry = await post("student/connect", secondHost, {
    code: commonCode,
    session: initial,
    id: recoveryRequestId,
  });
  assert.equal(retry.data.sessionToken, takeover.data.sessionToken);

  // 다른 창에서 새 요청 ID를 생성하면 복구할 수 없지만, 저장된 동일 ID는 기존 인수를 식별한다.
  const thirdHost = { ...identity, extensionHostId: randomUUID() };
  assert.equal(
    (
      await post("student/connect", thirdHost, {
        code: commonCode,
        session: initial,
      })
    ).data.code,
    "SESSION_AUTH_FAILED",
  );
  assert.equal(
    (
      await post("student/connect", thirdHost, {
        code: commonCode,
        session: initial,
        id: recoveryRequestId,
      })
    ).data.code,
    "HOST_ALREADY_ACTIVE",
  );
  advanceTime(101);
  await waitForOffline(get, initial.seatId);
  const restored = await post("student/connect", thirdHost, {
    code: commonCode,
    session: initial,
    id: recoveryRequestId,
  });
  assert.equal(restored.status, 200);
  assert.notEqual(restored.data.sessionToken, takeover.data.sessionToken);
  assert.equal(
    (await post("student/heartbeat", thirdHost, { session: restored.data }))
      .status,
    200,
  );
  assert.equal(
    (await post("student/heartbeat", secondHost, { session: takeover.data }))
      .status,
    403,
  );
  assert.equal(
    (
      await post("student/connect", thirdHost, {
        code: commonCode,
        session: initial,
        id: recoveryRequestId,
      })
    ).data.code,
    "SESSION_AUTH_FAILED",
  );
});

test("explicit seat release retires all accepted connect IDs and old tokens, including after server restart", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "lct-retired-registration-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const layoutFile = join(folder, "layout.json");
  const options = { layoutFile, lectureId: "replay-test-lecture" };
  const firstServer = await setup(t, options);
  const originalHost = { ...student(1), extensionHostId: randomUUID() };
  const originalRequestId = randomUUID();
  const initial = (
    await firstServer.post("student/connect", originalHost, {
      code: commonCode,
      id: originalRequestId,
    })
  ).data;
  const identity = {
    ...originalHost,
    seatId: initial.seatId,
    runId: initial.runId,
    lectureId: initial.lectureId,
    layoutGeneration: initial.layoutGeneration,
  };
  const reconnectId = randomUUID();
  assert.equal(
    (
      await firstServer.post("student/connect", identity, {
        code: commonCode,
        session: initial,
        id: reconnectId,
      })
    ).status,
    200,
  );
  assert.equal(
    (await firstServer.post("student/suspend", identity, { session: initial }))
      .status,
    200,
  );

  const takeoverId = randomUUID();
  const nextHost = { ...identity, extensionHostId: randomUUID() };
  const takeover = await firstServer.post("student/connect", nextHost, {
    code: commonCode,
    session: initial,
    id: takeoverId,
  });
  assert.equal(takeover.status, 200);
  assert.equal(
    (
      await firstServer.post("student/disconnect", nextHost, {
        session: takeover.data,
      })
    ).status,
    200,
  );
  const storedSecurity = readFileSync(layoutFile + ".revocations.json", "utf8");
  for (const sensitiveValue of [
    originalRequestId,
    reconnectId,
    takeoverId,
    initial.sessionToken,
    takeover.data.sessionToken,
  ])
    assert.equal(storedSecurity.includes(sensitiveValue), false);

  for (const server of [firstServer, await setup(t, options)]) {
    for (const id of [originalRequestId, reconnectId, takeoverId]) {
      const replay = await server.post("student/connect", originalHost, {
        code: commonCode,
        id,
      });
      assert.equal(replay.status, 409);
      assert.equal(replay.data.code, "REGISTRATION_RETIRED");
    }
    // 등록 요청이 뒤늦게 수신되었더라도 폐기한 토큰을 제출하면 거부한다.
    for (const session of [initial, takeover.data]) {
      const replay = await server.post("student/connect", originalHost, {
        code: commonCode,
        session,
      });
      assert.equal(replay.data.code, "REGISTRATION_RETIRED");
    }
  }
  // 새로운 ID로 접속 코드를 사용한 명시적 등록은 같은 기기에서도 허용한다.
  const freshServer = await setup(t, options);
  const fresh = await freshServer.post("student/connect", originalHost, {
    code: commonCode,
  });
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.data.sessionToken, takeover.data.sessionToken);
});

test("explicit release from a reserved seat also rejects a delayed registration without reserving the seat again", async (t) => {
  const { post, get } = await setup(t);
  const identity = student(1);
  const connectId = randomUUID();
  const initial = (
    await post("student/connect", identity, { code: commonCode, id: connectId })
  ).data;
  const connected = { ...identity, seatId: initial.seatId };
  assert.equal(
    (await post("student/suspend", connected, { session: initial })).status,
    200,
  );
  assert.equal(
    (await post("student/disconnect", connected, { session: initial })).status,
    200,
  );
  assert.equal(
    (
      await post("student/connect", identity, {
        code: commonCode,
        id: connectId,
      })
    ).data.code,
    "REGISTRATION_RETIRED",
  );
  assert.equal(
    (await get("dashboard/work-snapshots?seatId=seat-1&view=list")).sessionId,
    null,
  );
  assert.equal(
    (await post("student/connect", student(1), { code: commonCode })).status,
    200,
  );
});

test("reserved call stays visible but cannot start until original student returns", async (t) => {
  const { post, get } = await setup(t);
  const first = student(1);
  const registration = (
    await post("student/connect", first, { code: commonCode })
  ).data;
  const identity = { ...first, seatId: registration.seatId };
  const pending = (
    await post("student/help-request", identity, { session: registration })
  ).data.request;
  await post("student/suspend", identity, { session: registration });
  const rejected = await post("dashboard/help-requests/start", {
    id: pending.id,
    expectedRevision: pending.revision,
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.data.code, "HELP_STUDENT_UNAVAILABLE");
  assert.equal(
    (await get("dashboard/help-requests")).items[0].status,
    "pending",
  );
  const restored = await post(
    "student/connect",
    { ...identity, runId: registration.runId },
    { code: commonCode, session: registration },
  );
  assert.equal(restored.status, 200);
  assert.equal(
    (
      await post("dashboard/help-requests/start", {
        id: pending.id,
        expectedRevision: pending.revision,
      })
    ).status,
    200,
  );
});

test("same-lecture restart requires fresh authentication and blocks historical calls", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-help-restoration-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const options = {
    historyFile: join(directory, "help.json"),
    activityLogFile: join(directory, "activity.json"),
    layoutFile: join(directory, "layout.json"),
    lectureId: "lecture-help-test",
  };
  const firstServer = await setup(t, options);
  const first = student(1);
  const registration = (
    await firstServer.post("student/connect", first, { code: commonCode })
  ).data;
  const identity = {
    ...first,
    seatId: registration.seatId,
    seatNumber: registration.seatNumber,
    lectureId: registration.lectureId,
    layoutGeneration: registration.layoutGeneration,
    runId: registration.runId,
  };
  const pending = (
    await firstServer.post("student/help-request", identity, {
      session: registration,
    })
  ).data.request;
  await firstServer.post("dashboard/help-requests/start", {
    id: pending.id,
    expectedRevision: pending.revision,
  });
  const secondServer = await setup(t, options);
  const rejected = await secondServer.post("student/connect", identity, {
    code: commonCode,
    session: registration,
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.data.code, "SERVER_RUN_CHANGED");
  const fresh = await secondServer.post(
    "student/connect",
    student(1, first.deviceId),
    { code: commonCode },
  );
  assert.equal(fresh.status, 200);
  assert.deepEqual(
    (await secondServer.get("dashboard/help-requests")).items,
    [],
  );
  const historicalCalls = await fetch(
    `${secondServer.base}dashboard/help-requests?runId=${registration.runId}`,
  );
  assert.equal(historicalCalls.status, 404);
  await historicalCalls.json();
  const helpRuns = await secondServer.get("dashboard/help-requests/runs");
  assert.equal(helpRuns.currentRun.id, secondServer.runId);
  assert.deepEqual(
    helpRuns.runs.map((run) => run.id),
    [secondServer.runId],
  );
  // 활동 로그는 이전 실행 이력도 대시보드에서 조회 및 내보내기할 수 있다.
  const historicalLogs = await fetch(
    `${secondServer.base}dashboard/logs?runId=${registration.runId}`,
  );
  assert.equal(historicalLogs.status, 200);
  await historicalLogs.json();
  const logRuns = await secondServer.get("dashboard/logs/runs");
  assert.equal(logRuns.currentRun.id, secondServer.runId);
  assert.ok(logRuns.runs.some((run) => run.id === registration.runId));
  const currentCalls = await secondServer.get(
    `dashboard/help-requests?runId=${secondServer.runId}`,
  );
  assert.deepEqual(currentCalls.items, []);
});

test("restart cannot restore a previous call without the matching session token", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-help-not-restored-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const options = {
    historyFile: join(directory, "help.json"),
    layoutFile: join(directory, "layout.json"),
    lectureId: "lecture-help-test",
  };
  const firstServer = await setup(t, options);
  const first = student(1);
  const registration = (
    await firstServer.post("student/connect", first, { code: commonCode })
  ).data;
  const identity = {
    ...first,
    seatId: registration.seatId,
    seatNumber: registration.seatNumber,
    lectureId: registration.lectureId,
    layoutGeneration: registration.layoutGeneration,
    runId: registration.runId,
  };
  await firstServer.post("student/help-request", identity, {
    session: registration,
  });
  const secondServer = await setup(t, options);
  const wrongToken = { ...registration, sessionToken: "A".repeat(43) };
  assert.equal(
    (
      await secondServer.post("student/connect", identity, {
        code: commonCode,
        session: wrongToken,
      })
    ).status,
    409,
  );
  assert.deepEqual(
    (await secondServer.get("dashboard/help-requests")).items,
    [],
  );
});

test("CLI uses the fixed origin port and keeps the listener local", () => {
  const folder = mkdtempSync(join(tmpdir(), "lct-port-"));
  try {
    const envFile = join(folder, ".env");
    writeFileSync(
      envFile,
      "STUDENT_ACCESS_CODE=a\nDASHBOARD_ACCESS_CODE=b\nPORT=3100\n",
    );
    const config = loadServerConfig({ PORT: "9999", HOST: "0.0.0.0" }, envFile);
    assert.equal(config.port, 3000);
    assert.equal(config.host, "127.0.0.1");
    writeFileSync(
      envFile,
      "STUDENT_ACCESS_CODE=a\nDASHBOARD_ACCESS_CODE=b\nPORT=0\n",
    );
    assert.equal(loadServerConfig({}, envFile).port, 3000);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("Chrome state restores only the authenticated reserved session without the access code", async (t) => {
  const advanceTime = controlSessionTime(t);
  const { post, get } = await setup(t);
  const first = { ...student(1), chromeOwner: true };
  const initial = (await post("student/connect", first, { code: commonCode }))
    .data;
  const identity = { seatId: initial.seatId, clientId: first.clientId };
  const state = (session = initial) =>
    post("student/chrome/state", identity, { session });
  const workUrl = "dashboard/work-snapshots?view=list&seatId=" + initial.seatId;
  const originalSessionId = (await get(workUrl)).sessionId;
  assert.ok(originalSessionId);
  assert.equal((await state()).status, 200);
  advanceTime(90_001);
  await waitForOffline(get, initial.seatId);
  assert.equal(
    (
      await post(
        "student/connect",
        { ...student(1), chromeOwner: true },
        {
          code: commonCode,
        },
      )
    ).data.code,
    "SEAT_RESERVED",
  );
  assert.equal(
    (await state({ ...initial, sessionToken: "A".repeat(43) })).status,
    403,
  );
  assert.equal(
    (await state({ ...initial, runId: randomUUID() })).data.code,
    "SERVER_RUN_CHANGED",
  );
  assert.equal((await get(workUrl)).sessionId, null);
  assert.equal((await state()).status, 200);
  assert.equal((await get(workUrl)).sessionId, originalSessionId);
  assert.equal((await state()).status, 200);

  // 명시적 해제는 유예 기간 없이 기존 토큰을 폐기한다.
  assert.equal(
    (await post("student/disconnect", identity, { session: initial })).status,
    200,
  );
  assert.equal((await state()).status, 404);
});

for (const reason of ["expired", "forced", "explicit", "cancelled"]) {
  test(`Chrome recovery cannot restore a reserved seat after ${reason} release`, async (t) => {
    const advanceTime = controlSessionTime(t);
    const { post, get, runId } = await setup(t, { sessionRecoveryMs: 5_000 });
    const first = { ...student(1), chromeOwner: true };
    const connectId = randomUUID();
    const initial = (
      await post("student/connect", first, { code: commonCode, id: connectId })
    ).data;
    const identity = { seatId: initial.seatId, clientId: first.clientId };
    const sessionId = (
      await get("dashboard/work-snapshots?view=list&seatId=" + initial.seatId)
    ).sessionId;
    assert.equal(
      (await post("student/chrome/state", identity, { session: initial }))
        .status,
      200,
    );
    advanceTime(90_001);
    await waitForOffline(get, initial.seatId);
    if (reason === "expired") advanceTime(5_001);
    if (reason === "forced") {
      assert.equal(
        (
          await post(
            "dashboard/student-disconnect",
            {
              seatId: initial.seatId,
              sessionId,
              runId,
            },
            { runId },
          )
        ).status,
        200,
      );
    }
    if (reason === "explicit") {
      assert.equal(
        (await post("student/disconnect", identity, { session: initial }))
          .status,
        200,
      );
    }
    if (reason === "cancelled") {
      assert.equal(
        (
          await post(
            "student/chrome/cancel-registration",
            { clientId: first.clientId },
            {
              code: commonCode,
              id: connectId,
            },
          )
        ).status,
        200,
      );
    }
    const result = await post("student/chrome/state", identity, {
      session: initial,
    });
    assert.equal(result.status, reason === "forced" ? 403 : 404);
    const replay = await post("student/connect", first, {
      code: commonCode,
      id: connectId,
    });
    assert.equal(
      replay.data.code,
      reason === "forced" ? "SESSION_REVOKED" : "REGISTRATION_RETIRED",
    );
    assert.equal(
      (
        await post(
          "student/connect",
          { ...student(1), chromeOwner: true },
          { code: commonCode },
        )
      ).status,
      200,
    );
  });
}

test("a repeated Chrome disconnect cannot release a replacement session", async (t) => {
  const { post } = await setup(t);
  const first = { ...student(1), chromeOwner: true };
  const original = (await post("student/connect", first, { code: commonCode }))
    .data;
  const oldIdentity = { seatId: original.seatId, clientId: first.clientId };
  const disconnectId = randomUUID();
  const disconnect = () =>
    post("student/disconnect", oldIdentity, {
      session: original,
      id: disconnectId,
    });
  assert.equal((await disconnect()).status, 200);
  const missing = await disconnect();
  assert.equal(missing.status, 404);
  assert.equal(missing.data.code, "SESSION_NOT_FOUND");

  const second = { ...student(1), chromeOwner: true };
  const replacement = await post("student/connect", second, {
    code: commonCode,
  });
  assert.equal(replacement.status, 200);
  const stale = await disconnect();
  assert.equal(stale.status, 403);
  assert.equal(stale.data.code, "SESSION_AUTH_FAILED");
  assert.equal(
    (
      await post(
        "student/chrome/state",
        {
          seatId: replacement.data.seatId,
          clientId: second.clientId,
        },
        { session: replacement.data },
      )
    ).status,
    200,
  );
});

test("unconfirmed Chrome registration expires without reserving the seat", async (t) => {
  const advanceTime = controlSessionTime(t);
  const { post, get } = await setup(t);
  const first = { ...student(1), chromeOwner: true };
  const id = randomUUID();
  const registered = (
    await post("student/connect", first, { code: commonCode, id })
  ).data;
  advanceTime(30_000);
  const retry = await post("student/connect", first, { code: commonCode, id });
  assert.equal(retry.data.sessionToken, registered.sessionToken);
  advanceTime(15_001);
  await waitForOffline(get, registered.seatId);
  assert.equal(
    (await post("student/connect", first, { code: commonCode, id })).data.code,
    "REGISTRATION_RETIRED",
  );
  assert.equal(
    (
      await post(
        "student/connect",
        { ...student(1), chromeOwner: true },
        { code: commonCode },
      )
    ).status,
    200,
  );
});
