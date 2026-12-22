import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import {
  createLectureServer,
  TEST_ACCESS_CODE,
} from "../../test-support/studentAuth.js";
import { post } from "../../../../extension/chrome-extension/src/protocol.js";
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
  await assert.rejects(
    call(browser, "questions/send", { text: "실습", kind: "question" }),
    { status: 403 },
  );
  const professor = await call(browser, "questions/send", {
    text: "강의 질문",
    kind: "professor",
  });
  assert.equal(professor.question.kind, "professor");
  assert.equal(
    (await call(browser, "questions/list")).questions[0].id,
    professor.question.id,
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
  await editorRequest(editor, "suspend");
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
  test(`Chrome ${attendanceMode} lecture signals reach dashboard without editor consent`, async (t) => {
    const { call, connect, serverUrl } = await setup(t);
    const browser = await connect(attendanceMode, true);
    const dashboard = await makeClient(t, serverUrl).dashboard();
    for (const signal of ["green", "yellow", "red", null]) {
      // 변경된 수강생 상태가 실제 대시보드 소켓으로 전달되는지 검증한다.
      const received = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          dashboard.off("students", onStudents);
          reject(Error("Lecture signal not delivered"));
        }, 3000);
        function onStudents(students) {
          const student = students.find(
            (entry) => entry.seatId === browser.seatId,
          );
          if (!student || student.signal !== signal) return;
          clearTimeout(timeout);
          dashboard.off("students", onStudents);
          resolve(student);
        }
        dashboard.on("students", onStudents);
      });
      await call(browser, "chrome/signal", { signal });
      assert.equal((await received).signal, signal);
      assert.equal((await call(browser, "chrome/state")).signal, signal);
    }
  });
}

test("Chrome captures reach the authenticated dashboard and expire on answer", async (t) => {
  const { call, connect, serverUrl } = await setup(t);
  const browser = await connect("online", true);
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
  const developmentLaunchToken = randomUUID();
  const { serverUrl, call, connect } = await setup(t, {
    developmentLaunchToken,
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
    serverUrl: "http://localhost:3000",
    seatId: browser.seatId,
    clientId: browser.clientId,
    runId: browser.runId,
    ticket,
  };
  const launch = (changes = {}, token = developmentLaunchToken) =>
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
    { serverUrl: "https://other.trycloudflare.com" },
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
