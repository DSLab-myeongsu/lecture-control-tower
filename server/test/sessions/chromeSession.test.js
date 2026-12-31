import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import {
  createLectureServer,
  TEST_ACCESS_CODE,
} from "../../test-support/studentAuth.js";
import { post } from "../../../extension/chrome-extension/src/protocol.js";
import { makeClient } from "../../test-support/httpClient.js";

async function setup(t, options) {
  const server = createLectureServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const serverUrl = `http://127.0.0.1:${server.address().port}`;
  const request = (url, options) =>
    fetch(url, {
      ...options,
      headers: {
        ...options.headers,
        Origin: "chrome-extension://" + "a".repeat(32),
      },
    });
  const call = (session, action, body = {}) =>
    post(session, action, body, randomUUID(), undefined, request);
  const connect = async (mode, chromeOwner = false) => {
    const clientId = randomUUID();
    const result = await post(
      { serverUrl, clientId },
      "connect",
      { seatNumber: 1, attendanceMode: mode, chromeOwner },
      randomUUID(),
      TEST_ACCESS_CODE,
      chromeOwner ? request : fetch,
    );
    return { ...result, serverUrl, clientId };
  };
  return { serverUrl, call, connect };
}
test("Chrome pairing preserves VS Code seat and triggers server-issued capture", async (t) => {
  const { call, connect } = await setup(t);
  const owner = await connect("onsite");
  const native = (action, body = {}) => post(owner, action, body);
  await native("heartbeat", {
    workSharingAllowed: true,
    helpCaptureReady: true,
  });
  const { ticket } = await native("chrome/ticket");
  const pairing = { ...owner, sessionToken: undefined, ticket };
  const { sessionToken } = await call(pairing, "chrome/pair");
  await assert.rejects(call(pairing, "chrome/pair"), { status: 403 });
  const browser = { ...owner, sessionToken };
  await assert.rejects(call(browser, "heartbeat"), { status: 403 });
  await assert.rejects(post(browser, "work:sync"), { status: 403 });
  assert.deepEqual((await call(browser, "questions/list")).questions, []);
  const practice = await call(browser, "questions/send", {
    text: "실습",
    kind: "question",
  });
  assert.equal(practice.question.kind, "question");
  const professor = await call(browser, "questions/send", {
    text: "강의 질문",
    kind: "professor",
  });
  assert.equal(professor.question.kind, "professor");
  assert.equal(
    (await call(browser, "questions/list")).questions.some(
      (question) => question.id === professor.question.id,
    ),
    true,
  );
  const { request } = await call(browser, "help-request");
  const heartbeat = await native("heartbeat", {
    workSharingAllowed: true,
    helpCaptureReady: true,
  });
  assert.equal(heartbeat.helpCaptureId, request.captureSnapshotId);
  assert.equal(
    (await call(browser, "chrome/state")).activeHelpRequestId,
    request.id,
  );
  await call(browser, "help-cancel", { id: request.id });
  assert.equal((await call(browser, "chrome/state")).activeHelpRequestId, null);
  await call(browser, "chrome/disconnect");
  await assert.rejects(call(browser, "chrome/state"), { status: 403 });
  assert.equal((await native("heartbeat")).ok, true);
});
test("online Chrome standalone sends and reads only its questions", async (t) => {
  const { call, connect, serverUrl } = await setup(t);
  const browser = await connect("online", true);
  await assert.rejects(call(browser, "help-request"), { status: 403 });
  const id = randomUUID();
  const first = await call(browser, "questions/send", {
    text: "question",
    requestId: id,
  });
  const retry = await call(browser, "questions/send", {
    text: "question",
    requestId: id,
  });
  assert.equal(first.question.id, retry.question.id);
  const { post: dashboard } = makeClient(t, serverUrl);
  assert.equal(
    (
      await dashboard("dashboard/questions/answer", {
        id: first.question.id,
        text: "answer",
      })
    ).status,
    200,
  );
  assert.equal(
    (await call(browser, "questions/list")).questions[0].answer,
    "answer",
  );
  assert.equal((await call(browser, "chrome/state")).questionReplyCount, 1);
  await call(browser, "disconnect");
});

test("Chrome consent gates editor pairing and external AI analysis", async (t) => {
  const { call, serverUrl } = await setup(t);
  const registerBrowser = async (
    seatNumber,
    workSharingAllowed,
    aiAnalysisAllowed,
  ) => {
    const clientId = randomUUID();
    const result = await post(
      { serverUrl, clientId },
      "connect",
      {
        seatNumber,
        attendanceMode: "onsite",
        chromeOwner: true,
        workSharingAllowed,
        aiAnalysisAllowed,
      },
      randomUUID(),
      TEST_ACCESS_CODE,
    );
    return { ...result, serverUrl, clientId };
  };
  const declined = await registerBrowser(1, false, true);
  assert.equal(
    (await call(declined, "chrome/state")).editorLinkAvailable,
    true,
  );
  await assert.rejects(call(declined, "chrome/editor-ticket"), { status: 403 });
  await call(declined, "disconnect");

  const browser = await registerBrowser(1, false, false);
  assert.equal((await call(browser, "chrome/state")).editorLinkAvailable, true);
  const { ticket } = await call(browser, "chrome/editor-ticket", {
    workSharingAllowed: true,
    aiAnalysisAllowed: false,
  });
  const hostId = randomUUID();
  const editorRequest = (session, action, body = {}) =>
    post(session, action, body, randomUUID(), undefined, (url, init) =>
      fetch(url, {
        ...init,
        headers: { ...init.headers, "X-LCT-Host-Id": hostId },
      }),
    );
  const editorIdentity = { ...browser, sessionToken: ticket };
  const paired = await editorRequest(editorIdentity, "editor/pair");
  assert.equal(paired.workSharingAllowed, true);
  assert.equal(paired.aiAnalysisAllowed, false);
  await assert.rejects(editorRequest(editorIdentity, "editor/pair"), {
    status: 403,
  });
  const editor = { ...browser, sessionToken: paired.sessionToken };
  assert.equal((await call(browser, "chrome/state")).editorConnected, true);
  assert.equal(
    (await editorRequest(editor, "heartbeat", { workSharingAllowed: true })).ok,
    true,
  );
  await assert.rejects(
    editorRequest(editor, "work:sync", { aiAnalysisAllowed: true }),
    { status: 403 },
  );
  assert.equal(
    (await editorRequest(editor, "work:sync", { aiAnalysisAllowed: false })).ok,
    true,
  );
  await assert.rejects(call(browser, "work:sync"), { status: 403 });
  await assert.rejects(
    call(browser, "chrome/editor-ticket", {
      workSharingAllowed: true,
      aiAnalysisAllowed: false,
    }),
    { status: 409 },
  );
  const upgradedTicket = await call(browser, "chrome/editor-ticket", {
    workSharingAllowed: true,
    aiAnalysisAllowed: true,
  });
  await assert.rejects(editorRequest(editor, "heartbeat"), { status: 403 });
  const upgradedPair = await editorRequest(
    { ...browser, sessionToken: upgradedTicket.ticket },
    "editor/pair",
  );
  assert.equal(upgradedPair.aiAnalysisAllowed, true);
  await editorRequest(
    { ...browser, sessionToken: upgradedPair.sessionToken },
    "suspend",
  );

  assert.equal((await call(browser, "chrome/state")).editorConnected, false);
  await assert.rejects(editorRequest(editor, "heartbeat"), { status: 403 });
  await call(browser, "disconnect");

  const both = await registerBrowser(1, false, false);
  const bothTicket = await call(both, "chrome/editor-ticket", {
    workSharingAllowed: true,
    aiAnalysisAllowed: true,
  });
  const bothPair = await editorRequest(
    { ...both, sessionToken: bothTicket.ticket },
    "editor/pair",
  );
  assert.equal(bothPair.aiAnalysisAllowed, true);
  await call(both, "disconnect");
});

for (const attendanceMode of ["onsite", "online"]) {
  test(`Chrome ${attendanceMode} lecture signals reach instructor only`, async (t) => {
    const { call, connect, serverUrl } = await setup(t, {
      instructorAccessCode: "instructor-test-code",
    });
    const origin = "chrome-extension://" + "a".repeat(32);
    const login = (accessCode) =>
      fetch(serverUrl + "/api/instructor/login", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ accessCode }),
      });
    assert.equal((await login(TEST_ACCESS_CODE)).status, 401);
    const { token } = await (await login("instructor-test-code")).json();
    const readSignals = (secret = token) =>
      fetch(serverUrl + "/api/instructor/signals", {
        headers: { Authorization: "Bearer " + secret, Origin: origin },
      });
    assert.equal((await readSignals("A".repeat(43))).status, 401);
    const browser = await connect(attendanceMode, true);
    const dashboard = await makeClient(t, serverUrl).dashboard();
    const socket = new WebSocket(
      serverUrl.replace(/^http/, "ws") + "/api/instructor/socket",
      ["lct-instructor", token],
      { origin },
    );
    t.after(() => socket.terminate());
    // 최초 연결, 변경, 취소, 연결 해제를 실제 소켓으로 검증
    const next = async () =>
      JSON.parse(
        (
          await once(socket, "message", {
            signal: AbortSignal.timeout(3000),
          })
        )[0],
      );
    assert.deepEqual(await next(), {
      counts: { green: 0, yellow: 0, red: 0 },
      connected: 1,
      responded: 0,
      questions: [],
    });
    let dashboardSignalLeaked = false;
    dashboard.on("students", (students) => {
      if (students.some((student) => Object.hasOwn(student, "signal")))
        dashboardSignalLeaked = true;
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const signal of ["green", "yellow", "red", null]) {
      const received = next();
      await call(browser, "chrome/signal", { signal });
      const expected = {
        counts: {
          green: Number(signal === "green"),
          yellow: Number(signal === "yellow"),
          red: Number(signal === "red"),
        },
        connected: 1,
        responded: Number(signal !== null),
        questions: [],
      };
      assert.deepEqual(await received, expected);
      assert.deepEqual(await (await readSignals()).json(), expected);
      assert.equal((await call(browser, "chrome/state")).signal, signal);
      const dashboardState = await (
        await fetch(serverUrl + "/api/dashboard/snapshot")
      ).json();
      assert.equal(JSON.stringify(dashboardState).includes('"signal":'), false);
      if (signal === "green" || signal === "yellow") {
        t.mock.timers.tick(19_999);
        assert.equal((await call(browser, "chrome/state")).signal, signal);
        const expired = next();
        t.mock.timers.tick(1);
        assert.equal((await expired).responded, 0);
        assert.equal((await call(browser, "chrome/state")).signal, null);
      }
    }
    t.mock.timers.reset();
    const disconnected = next();
    await call(browser, "disconnect");
    assert.equal((await disconnected).connected, 0);
    assert.equal(dashboardSignalLeaked, false);
  });
}

test("changing a lecture signal restarts its 20-second lifetime", async (t) => {
  const { call, connect } = await setup(t);
  const browser = await connect("onsite", true);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await call(browser, "chrome/signal", { signal: "green" });
  t.mock.timers.tick(15_000);
  await call(browser, "chrome/signal", { signal: "red" });
  t.mock.timers.tick(5_000);
  assert.equal((await call(browser, "chrome/state")).signal, "red");
  t.mock.timers.tick(15_000);
  assert.equal((await call(browser, "chrome/state")).signal, null);
});

test("invalid lecture signals and cross-role tokens cannot modify instructor counts", async (t) => {
  const { call, connect, serverUrl } = await setup(t, {
    instructorAccessCode: "instructor-test-code",
  });
  const origin = "chrome-extension://" + "a".repeat(32);
  const login = await fetch(serverUrl + "/api/instructor/login", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ accessCode: "instructor-test-code" }),
  });
  assert.equal(login.status, 200);
  const { token } = await login.json();
  const browser = await connect("online", true);
  const native = await connect("onsite");
  await call(browser, "chrome/signal", { signal: "green" });
  for (const signal of ["blue", {}, true, undefined]) {
    await assert.rejects(call(browser, "chrome/signal", { signal }), {
      status: 400,
    });
  }
  await assert.rejects(call(native, "chrome/signal", { signal: "red" }), {
    status: 403,
  });
  await assert.rejects(
    call({ ...browser, sessionToken: token }, "chrome/signal", {
      signal: "red",
    }),
    { status: 403 },
  );
  const readSignals = (secret) =>
    fetch(serverUrl + "/api/instructor/signals", {
      headers: { Origin: origin, Authorization: "Bearer " + secret },
    });
  assert.equal((await readSignals(browser.sessionToken)).status, 401);
  assert.deepEqual(await (await readSignals(token)).json(), {
    counts: { green: 1, yellow: 0, red: 0 },
    connected: 2,
    responded: 1,
    questions: [],
  });
});

test("instructor WebSocket rejects unauthorized origins and closes on write attempts", async (t) => {
  const { serverUrl } = await setup(t, {
    instructorAccessCode: "instructor-test-code",
  });
  const origin = "chrome-extension://" + "a".repeat(32);
  const response = await fetch(serverUrl + "/api/instructor/login", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ accessCode: "instructor-test-code" }),
  });
  assert.equal(response.status, 200);
  const { token } = await response.json();
  const socketUrl = serverUrl.replace(/^http/, "ws") + "/api/instructor/socket";
  for (const [secret, socketOrigin] of [
    ["A".repeat(43), origin],
    [token, "https://untrusted.example"],
  ]) {
    const rejected = new WebSocket(socketUrl, ["lct-instructor", secret], {
      origin: socketOrigin,
    });
    rejected.on("error", () => {});
    t.after(() => rejected.terminate());
    const [, upgradeResponse] = await once(rejected, "unexpected-response", {
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(upgradeResponse.statusCode, 403);
    upgradeResponse.resume();
    rejected.terminate();
  }
  const socket = new WebSocket(socketUrl, ["lct-instructor", token], {
    origin,
  });
  t.after(() => socket.terminate());
  const [initialMessage] = await once(socket, "message", {
    signal: AbortSignal.timeout(3000),
  });
  assert.deepEqual(JSON.parse(initialMessage), {
    counts: { green: 0, yellow: 0, red: 0 },
    connected: 0,
    responded: 0,
    questions: [],
  });
  const closed = once(socket, "close", { signal: AbortSignal.timeout(3000) });
  socket.send(
    JSON.stringify({ action: "dashboard/ping", body: { seatId: "seat-1" } }),
  );
  const [closeCode] = await closed;
  assert.equal(closeCode, 1008);
});

for (const mode of ["online", "onsite"]) {
  test(`Chrome captures reach the authenticated dashboard and expire on answer: ${mode}`, async (t) => {
    const { call, connect, serverUrl } = await setup(t);
    const browser = await connect(mode, true);
    const image =
      "data:image/jpeg;base64," +
      Buffer.from([255, 216, 255, 217]).toString("base64");
    const { question } = await call(browser, "questions/send", {
      text: "화면 캡처",
      kind: "question",
      image,
    });
    assert.equal(question.attached, true);
    const { post: dashboard } = makeClient(t, serverUrl);
    const attachment = await dashboard("dashboard/attachment", {
      id: question.id,
    });
    assert.equal(attachment.status, 200);
    assert.equal(attachment.body.image, image);
    await dashboard("dashboard/questions/answer", {
      id: question.id,
      text: "확인",
    });
    assert.equal(
      (await dashboard("dashboard/attachment", { id: question.id })).status,
      404,
    );
  });
}

test("Chrome student share request reaches dashboard; approval gates browser sharing", async (t) => {
  const { call, connect, serverUrl } = await setup(t);
  const browser = await connect("online", true);
  const client = makeClient(t, serverUrl);
  const dashboard = await client.dashboard();
  const received = new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(Error("Share request not delivered")),
      3000,
    );
    dashboard.on("students", (students) => {
      const student = students.find(
        ({ seatId, screenShareRequestState }) =>
          seatId === browser.seatId &&
          screenShareRequestState === "student_pending",
      );
      if (student) {
        clearTimeout(timeout);
        resolve(student);
      }
    });
  });
  await call(browser, "chrome/screen-share/request");
  const student = await received;
  assert.equal(student.screenShareAvailable, true);
  const state = await call(browser, "chrome/state");
  assert.equal(state.screenShareRequestState, "student_pending");
  await call(browser, "chrome/screen-share/request");
  assert.equal(
    (await call(browser, "chrome/state")).screenShareInvite,
    state.screenShareInvite,
  );
  await assert.rejects(
    call(browser, "chrome/screen-share/start", {
      invite: state.screenShareInvite,
    }),
    { status: 409 },
  );
  const identity = { seatId: browser.seatId, sessionId: student.sessionId };
  assert.equal(
    (
      await client.post("dashboard/screen-share/request", {
        ...identity,
        accept: true,
      })
    ).status,
    200,
  );
  assert.equal(
    (await call(browser, "chrome/state")).screenShareRequestState,
    "accepted",
  );
  const { shareId } = await call(browser, "chrome/screen-share/start", {
    invite: state.screenShareInvite,
  });
  assert.ok(shareId);
  assert.equal(
    (await call(browser, "chrome/state")).screenShareRequestState,
    "active",
  );
  assert.equal(
    (await client.post("dashboard/screen-share/signal", identity)).body.shareId,
    shareId,
  );
  assert.deepEqual(
    (await call(browser, "chrome/screen-share/signal", { shareId })).viewers,
    [],
  );
  await call(browser, "chrome/screen-share/stop", { shareId });
  assert.equal(
    (await client.post("dashboard/screen-share/signal", identity)).body.shareId,
    null,
  );
  await call(browser, "disconnect");
  const onsite = await connect("onsite", true);
  await assert.rejects(call(onsite, "chrome/screen-share/request"), {
    status: 404,
  });
});

test("development launch accepts only a current seat and unused editor ticket", async (t) => {
  const launches = [];
  let launchFails = true;
  const { serverUrl, call, connect } = await setup(t, {
    developmentMode: true,
    developmentLaunch: (identity) => {
      if (launchFails) throw Error("VS Code not installed");
      launches.push(identity);
    },
  });
  const browser = await connect("online", true);
  const { ticket } = await call(browser, "chrome/editor-ticket", {
    workSharingAllowed: true,
    aiAnalysisAllowed: false,
  });
  const identity = {
    serverUrl: "http://127.0.0.1:3000",
    seatId: browser.seatId,
    clientId: browser.clientId,
    runId: browser.runId,
    ticket,
  };
  const launch = (changes = {}, token = ticket) =>
    fetch(serverUrl + "/dashboard/dev-editor", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ...identity, ...changes }),
    });
  assert.equal((await launch({}, "wrong-token")).status, 403);
  for (const changes of [
    { serverUrl: "https://dslab-teaching-assistant.com" },
    { seatId: "online-999" },
    { clientId: randomUUID() },
    { runId: randomUUID() },
    { ticket: "A".repeat(43) },
  ])
    assert.equal((await launch(changes)).status, 400);
  assert.deepEqual(launches, []);
  assert.equal((await launch()).status, 503);
  assert.deepEqual(launches, []);
  launchFails = false;
  assert.equal(
    (await launch({ sessionToken: browser.sessionToken })).status,
    204,
  );
  assert.deepEqual(launches, [identity]);
  await post(
    { ...browser, sessionToken: ticket },
    "editor/pair",
    {},
    randomUUID(),
    undefined,
    (url, init) =>
      fetch(url, {
        ...init,
        headers: { ...init.headers, "X-LCT-Host-Id": randomUUID() },
      }),
  );
  assert.equal((await launch()).status, 400);
});

test("Chrome registration cancellation releases an acquired seat and rejects delayed retries", async (t) => {
  const { serverUrl, call } = await setup(t);
  const original = { serverUrl, clientId: randomUUID() };
  const registrationId = randomUUID();
  const deviceId = randomUUID();
  const body = {
    seatNumber: 1,
    attendanceMode: "online",
    chromeOwner: true,
    deviceId,
  };
  const register = () =>
    post(original, "connect", body, registrationId, TEST_ACCESS_CODE);
  const cancel = (id = registrationId, code = TEST_ACCESS_CODE) =>
    post(original, "chrome/cancel-registration", {}, id, code);
  const session = { ...original, ...(await register()) };
  await assert.rejects(cancel(registrationId, "wrong-code"), { status: 401 });
  await assert.rejects(cancel(randomUUID()), { status: 403 });
  await call(session, "chrome/state");
  await cancel();
  await cancel();
  await assert.rejects(call(session, "chrome/state"), { status: 404 });
  await assert.rejects(register(), {
    status: 409,
    code: "REGISTRATION_RETIRED",
  });
  const replacement = await post(
    { serverUrl, clientId: randomUUID() },
    "connect",
    body,
    randomUUID(),
    TEST_ACCESS_CODE,
  );
  assert.equal(replacement.seatId, session.seatId);
});

test("Chrome cancellation arriving before registration prevents a ghost seat", async (t) => {
  const { serverUrl } = await setup(t);
  const original = { serverUrl, clientId: randomUUID() };
  const registrationId = randomUUID();
  const body = { seatNumber: 1, attendanceMode: "online", chromeOwner: true };
  await post(
    original,
    "chrome/cancel-registration",
    {},
    registrationId,
    TEST_ACCESS_CODE,
  );
  await assert.rejects(
    post(original, "connect", body, registrationId, TEST_ACCESS_CODE),
    { status: 409, code: "REGISTRATION_RETIRED" },
  );
  const next = await post(
    { serverUrl, clientId: randomUUID() },
    "connect",
    body,
    randomUUID(),
    TEST_ACCESS_CODE,
  );
  assert.equal(next.seatId, "online-1");
});

test("Chrome authentication limits isolate devices behind a shared IP without disabling the IP cap", async (t) => {
  const { serverUrl } = await setup(t);
  const blocked = { serverUrl, clientId: randomUUID() };
  const deviceId = randomUUID();
  const register = (client, device, code) =>
    post(
      client,
      "connect",
      {
        seatNumber: 1,
        attendanceMode: "online",
        chromeOwner: true,
        deviceId: device,
      },
      randomUUID(),
      code,
    );
  for (let attempt = 0; attempt < 5; attempt++)
    await assert.rejects(register(blocked, deviceId, "wrong-code"), {
      status: 401,
    });
  await assert.rejects(register(blocked, deviceId, TEST_ACCESS_CODE), {
    status: 429,
  });
  const differentClient = { serverUrl, clientId: randomUUID() };
  await assert.rejects(register(differentClient, deviceId, TEST_ACCESS_CODE), {
    status: 429,
  });
  // 다른 기기는 동일한 IP에서도 정상적으로 접속할 수 있다.
  const other = await register(differentClient, randomUUID(), TEST_ACCESS_CODE);
  assert.equal(other.seatId, "online-1");
  for (let attempt = 5; attempt < 100; attempt++)
    await assert.rejects(register(blocked, randomUUID(), "wrong-code"), {
      status: 401,
    });
  await assert.rejects(register(blocked, randomUUID(), TEST_ACCESS_CODE), {
    status: 429,
  });
});

test("invalid browser disconnect credentials are terminal without disconnecting the valid owner", async (t) => {
  const { call, connect } = await setup(t);
  const browser = await connect("onsite", true);
  const invalid = { ...browser, sessionToken: "A".repeat(43) };
  await assert.rejects(call(invalid, "disconnect"), {
    status: 403,
    code: "SESSION_AUTH_FAILED",
  });
  assert.equal((await call(browser, "chrome/state")).seatNumber, 1);
  assert.equal((await call(browser, "disconnect")).ok, true);
});
