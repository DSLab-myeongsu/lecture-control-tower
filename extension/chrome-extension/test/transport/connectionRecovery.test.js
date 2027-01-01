import test from "node:test";
import assert from "node:assert/strict";
import { initializeBackground } from "../../src/background.js";
import { closeRealtime, setRealtimeHandlers } from "../../src/protocol.js";

function setup(t, request) {
  const values = {};
  const transient = {};
  let now = 10000;
  let accessLevel;
  let permissionGranted = true;
  let alarmListener;
  const storageArea = (data) => ({
    get: async (key) => ({ [key]: data[key] }),
    set: async (update) => Object.assign(data, update),
    remove: async (keys) => {
      for (const key of [keys].flat()) delete data[key];
    },
  });
  const options = { clock: () => now };
  let listener;
  let alarmPeriod;
  const previousChrome = globalThis.chrome;
  const previousWebSocket = globalThis.WebSocket;
  const popupUrl = "chrome-extension://test/popup.html";
  const sender = { id: "test", url: popupUrl };
  // WebSocket 연결이 불가능한 상황에서도 상태 조회는 HTTP로 복구한다.
  globalThis.WebSocket = class {
    static OPEN = 1;
    constructor() {
      queueMicrotask(() => this.onerror());
    }
    close() {}
  };
  globalThis.chrome = {
    permissions: { contains: async () => permissionGranted },
    storage: {
      session: storageArea(transient),
      local: {
        ...storageArea(values),
        setAccessLevel: async (options) => (accessLevel = options.accessLevel),
      },
    },
    action: { setBadgeText: async () => {} },
    tabs: { create: async () => {} },
    alarms: {
      get: async () =>
        alarmPeriod ? { periodInMinutes: alarmPeriod } : undefined,
      create: async (_, options) => (alarmPeriod = options.periodInMinutes),
      clear: async () => (alarmPeriod = undefined),
      onAlarm: { addListener: (handler) => (alarmListener = handler) },
    },
    runtime: {
      id: "test",
      getURL: (path) => "chrome-extension://test/" + path,
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
      onMessage: { addListener: (handler) => (listener = handler) },
    },
  };
  t.mock.method(globalThis, "fetch", (url, init) => request(String(url), init));
  t.after(() => {
    closeRealtime();
    setRealtimeHandlers({});
    globalThis.chrome = previousChrome;
    globalThis.WebSocket = previousWebSocket;
  });
  initializeBackground(options);
  return {
    values,
    transient,
    setPermission: (granted) => (permissionGranted = granted),
    accessLevel: () => accessLevel,
    advance: (milliseconds = 4001) => (now += milliseconds),
    restart: () => {
      for (const key of Object.keys(transient)) delete transient[key];
      alarmPeriod = undefined;
      initializeBackground(options);
    },
    alarm: () => alarmListener({ name: "lecture-state" }),
    alarmPeriod: () => alarmPeriod,
    dispatch: (message, page = "popup.html") =>
      new Promise((resolve) => {
        assert.equal(
          listener(
            message,
            { ...sender, url: "chrome-extension://test/" + page },
            resolve,
          ),
          true,
        );
      }),
    dispatchUntrusted: (message, untrustedSender, respond) =>
      listener(message, untrustedSender, respond),
  };
}

const registration = {
  type: "connect",
  seatNumber: "0001",
  mode: "online",
  code: "test-code",
};
const sessionResponse = {
  seatId: "online-1",
  seatNumber: 1,
  runId: `2026-12-22T13-00-00-000Z_${crypto.randomUUID()}`,
  sessionToken: "A".repeat(43),
  surveyPath: "/surveys/ai-agents/survey",
};
const stateResponse = { seatNumber: 1, questionReplyCount: 0 };

test("student and instructor actions reject messages from untrusted sender pages", async (t) => {
  const { dispatchUntrusted, values, transient } = setup(t, async () => {
    assert.fail("신뢰하지 않는 페이지의 접속 요청은 서버로 전송하면 안 된다.");
  });
  const instructorLogin = {
    type: "connect",
    mode: "instructor",
    code: "instructor-code",
  };
  for (const sender of [
    { id: "another-extension", url: "chrome-extension://test/popup.html" },
    { id: "test", url: "https://untrusted.example/" },
    { id: "test", url: "chrome-extension://test/share.html" },
  ]) {
    for (const message of [
      registration,
      instructorLogin,
      { type: "disconnect" },
    ]) {
      assert.equal(
        dispatchUntrusted(message, sender, () =>
          assert.fail("Unexpected response"),
        ),
        false,
      );
    }
  }
  assert.equal(values.session, undefined);
  assert.equal(transient.instructorSession, undefined);
});

test("online registration sends the typed four digits and rejects other input", async (t) => {
  const sent = [];
  const { dispatch } = setup(t, async (url, { body } = {}) => {
    if (url.endsWith("/connect")) {
      sent.push(Number(/"seatNumber":(\d+)/.exec(body)[1]));
      return Response.json(sessionResponse);
    }
    return Response.json(stateResponse);
  });
  for (const seatNumber of ["", "12", "12345", "12a4", "1234-2"]) {
    const answer = await dispatch({ ...registration, seatNumber });
    assert.equal(answer.ok, false);
    assert.match(answer.error, /끝 4자리/);
  }
  assert.equal(
    (await dispatch({ ...registration, seatNumber: "0012" })).ok,
    true,
  );
  assert.deepEqual(sent, [12]);
});

test("successful seat registration is retained despite failed state and question reads", async (t) => {
  let registrationCount = 0;
  let stateAvailable = false;
  let questionsAvailable = false;
  let sessionEnded = false;
  const { values, dispatch, alarmPeriod, advance } = setup(t, async (url) => {
    if (url.endsWith("/connect")) {
      registrationCount++;
      return Response.json(sessionResponse);
    }
    if (url.endsWith("/chrome/state")) {
      if (sessionEnded)
        return Response.json(
          { error: "Server restarted", code: "SERVER_RUN_CHANGED" },
          { status: 409 },
        );
      if (!stateAvailable) throw Error("network unavailable");
      return Response.json(stateResponse);
    }
    if (url.endsWith("/questions/list")) {
      if (!questionsAvailable) throw Error("network unavailable");
      return Response.json({ questions: [] });
    }
    throw Error("Unexpected request");
  });
  const first = await dispatch(
    registration,
    "popup.html#parentOrigin=https%3A%2F%2Fexample.com",
  );
  assert.equal(first.ok, true);
  assert.equal(first.result.connected, true);
  assert.equal(first.result.state, null);
  assert.equal(first.result.seatNumber, 1);
  assert.ok(first.result.warning);
  assert.equal(values.session.sessionToken, sessionResponse.sessionToken);
  assert.equal(values.pendingRegistration, undefined);
  assert.equal(alarmPeriod(), 0.5);

  stateAvailable = true;
  advance();
  const partial = await dispatch({ type: "state" });
  assert.equal(partial.ok, true);
  assert.deepEqual(partial.result.state, stateResponse);
  assert.equal(partial.result.questions, undefined);
  assert.ok(partial.result.warning);

  questionsAvailable = true;
  advance();
  const restored = await dispatch({ type: "state" });
  assert.deepEqual(restored.result.questions, []);
  assert.equal(restored.result.surveyPending, true);
  assert.equal(restored.result.warning, undefined);
  assert.equal(registrationCount, 1);

  sessionEnded = true;
  advance();
  const ended = await dispatch({ type: "state" });
  assert.equal(ended.disconnected, true);
  assert.equal(values.session, undefined);
  assert.equal(alarmPeriod(), undefined);
});

test("lost registration response preserves request ID and retired registration permits fresh login", async (t) => {
  const packets = [];
  const { values, dispatch } = setup(t, async (url, init) => {
    assert.ok(url.endsWith("/connect"));
    packets.push(JSON.parse(init.body));
    if (packets.length === 1) throw Error("response lost");
    if (packets.length === 2)
      return Response.json(
        { error: "Registration retired", code: "REGISTRATION_RETIRED" },
        { status: 409 },
      );
    return Response.json({ error: "occupied" }, { status: 409 });
  });
  assert.equal((await dispatch(registration)).ok, false);
  assert.ok(values.pendingRegistration);
  assert.equal((await dispatch(registration)).ok, false);
  assert.equal(packets[0].id, packets[1].id);
  assert.equal(packets[0].clientId, packets[1].clientId);
  assert.equal(values.pendingRegistration, undefined);
  assert.equal((await dispatch(registration)).ok, false);
  assert.notEqual(packets[1].id, packets[2].id);
  assert.notEqual(packets[1].clientId, packets[2].clientId);
});

test("changing seat retires the unresolved registration before creating a new identity", async (t) => {
  const calls = [];
  const { values, dispatch } = setup(t, async (url, init) => {
    const action = url.split("/api/student/")[1];
    const packet = JSON.parse(init.body);
    calls.push({ action, packet });
    if (calls.length === 1) throw Error("response lost");
    if (action === "chrome/cancel-registration") {
      assert.ok(init.headers["X-LCT-Access-Code-Base64"]);
      return Response.json({ ok: true });
    }
    if (action === "connect")
      return Response.json({
        ...sessionResponse,
        seatId: "online-2",
        seatNumber: 2,
      });
    if (action === "chrome/state")
      return Response.json({ ...stateResponse, seatNumber: 2 });
    return Response.json({ questions: [] });
  });
  assert.equal((await dispatch(registration)).ok, false);
  assert.ok(values.pendingRegistration);
  const next = await dispatch({ ...registration, seatNumber: "0002" });
  assert.equal(next.ok, true);
  assert.equal(next.result.seatNumber, 2);
  assert.deepEqual(
    calls.slice(0, 3).map(({ action }) => action),
    ["connect", "chrome/cancel-registration", "connect"],
  );
  assert.equal(calls[0].packet.id, calls[1].packet.id);
  assert.equal(calls[0].packet.clientId, calls[1].packet.clientId);
  assert.notEqual(calls[0].packet.clientId, calls[2].packet.clientId);
  assert.equal(calls[0].packet.body.deviceId, calls[2].packet.body.deviceId);
});

test("failed cancellation preserves the original pending registration", async (t) => {
  let calls = 0;
  const { values, dispatch } = setup(t, async () => {
    calls++;
    throw Error("network unavailable");
  });
  await dispatch(registration);
  const original = values.pendingRegistration;
  assert.equal(
    (await dispatch({ ...registration, seatNumber: "0002" })).ok,
    false,
  );
  assert.deepEqual(values.pendingRegistration, original);
  assert.equal(calls, 2);
});

test("browser restart restores the same server run and recreates a missing alarm", async (t) => {
  let connects = 0;
  let restarted = false;
  const { values, transient, dispatch, restart, alarmPeriod, accessLevel } =
    setup(t, async (url, init) => {
      if (url.endsWith("/connect")) {
        connects++;
        return Response.json(sessionResponse);
      }
      assert.equal(
        init.headers.Authorization,
        "Bearer " + sessionResponse.sessionToken,
      );
      if (restarted)
        return Response.json(
          { error: "Server restarted", code: "SERVER_RUN_CHANGED" },
          { status: 409 },
        );
      if (url.endsWith("/chrome/state")) return Response.json(stateResponse);
      return Response.json({ questions: [] });
    });
  await dispatch(registration);
  assert.equal(accessLevel(), "TRUSTED_CONTEXTS");
  assert.equal(transient.session, undefined);
  assert.equal(values.code, undefined);
  restart();
  assert.equal((await dispatch({ type: "state" })).result.connected, true);
  assert.equal(alarmPeriod(), 0.5);
  assert.equal(connects, 1);
  restarted = true;
  restart();
  assert.equal((await dispatch({ type: "state" })).disconnected, true);
  assert.equal(values.session, undefined);
});

test("multiple popup state requests share a worker snapshot including degraded status", async (t) => {
  let stateReads = 0;
  let questionReads = 0;
  let networkDown = false;
  const { dispatch, advance } = setup(t, async (url) => {
    if (url.endsWith("/api/health")) return Response.json({ ok: true });
    if (url.endsWith("/connect")) return Response.json(sessionResponse);
    if (url.endsWith("/chrome/state")) {
      stateReads++;
      if (networkDown)
        return Response.json(
          { error: "Tunnel access denied" },
          { status: 403 },
        );
      return Response.json(stateResponse);
    }
    questionReads++;
    return Response.json({ questions: [] });
  });
  await dispatch(registration);
  advance();
  const read = () => dispatch({ type: "state" });
  const results = await Promise.all([read(), read(), read()]);
  assert.ok(results.every(({ result }) => result.state.seatNumber === 1));
  assert.equal(stateReads, 2);
  assert.equal(questionReads, 2);
  advance();
  networkDown = true;
  const degraded = await Promise.all([read(), read(), read()]);
  assert.ok(
    degraded.every(({ result }) => result.connected && result.state === null),
  );
  assert.equal(stateReads, 3);
  advance();
  networkDown = false;
  assert.ok((await read()).result.state);
  assert.equal(stateReads, 4);
});

test("offline disconnect persists intent, stops state traffic, and releases the seat after recovery", async (t) => {
  const disconnectPackets = [];
  let networkDown = false;
  let stateReads = 0;
  let connects = 0;
  const { values, dispatch, advance, restart, alarm, alarmPeriod, transient } =
    setup(t, async (url, init) => {
      if (url.endsWith("/connect")) {
        connects++;
        return Response.json(sessionResponse);
      }
      if (url.endsWith("/disconnect")) {
        disconnectPackets.push(JSON.parse(init.body));
        assert.equal(
          init.headers.Authorization,
          "Bearer " + sessionResponse.sessionToken,
        );
        if (networkDown) throw Error("network unavailable");
        return Response.json({ ok: true });
      }
      if (url.endsWith("/chrome/state")) {
        stateReads++;
        return Response.json(stateResponse);
      }
      return Response.json({ questions: [] });
    });
  await dispatch(registration);
  transient.capture = "pending capture";
  networkDown = true;
  const pending = await dispatch({ type: "disconnect" });
  assert.equal(pending.ok, true);
  assert.equal(pending.result.connected, false);
  assert.equal(pending.result.disconnectPending, true);
  assert.ok(pending.result.warning);
  assert.ok(values.session.pendingDisconnect.id);
  assert.equal(transient.capture, undefined);
  assert.equal(alarmPeriod(), 0.5);

  assert.equal((await dispatch(registration)).ok, false);
  assert.equal((await dispatch({ type: "signal", signal: "green" })).ok, false);
  advance();
  assert.equal(
    (await dispatch({ type: "state" })).result.disconnectPending,
    true,
  );
  assert.equal(disconnectPackets.length, 1);
  assert.equal(stateReads, 1);
  assert.equal(connects, 1);

  restart();
  assert.equal(
    (await dispatch({ type: "state" })).result.disconnectPending,
    true,
  );
  assert.equal(alarmPeriod(), 0.5);
  networkDown = false;
  advance(30_000);
  alarm();
  assert.deepEqual((await dispatch({ type: "state" })).result, {
    connected: false,
  });
  assert.equal(disconnectPackets.length, 2);
  assert.deepEqual(disconnectPackets[0], disconnectPackets[1]);
  assert.equal(stateReads, 1);
  assert.equal(values.session, undefined);
  assert.equal(alarmPeriod(), undefined);
  await dispatch(registration);
  assert.equal(connects, 2);
});

test("lost disconnect response is reconciled without renewing a released session", async (t) => {
  let released = false;
  let stateReads = 0;
  const packets = [];
  const { values, dispatch } = setup(t, async (url, init) => {
    if (url.endsWith("/connect")) return Response.json(sessionResponse);
    if (url.endsWith("/chrome/state")) {
      stateReads++;
      return Response.json(stateResponse);
    }
    if (url.endsWith("/disconnect")) {
      packets.push(JSON.parse(init.body));
      if (!released) {
        released = true;
        throw Error("response lost");
      }
      return Response.json(
        { error: "Session not found", code: "SESSION_NOT_FOUND" },
        { status: 404 },
      );
    }
    return Response.json({ questions: [] });
  });
  await dispatch(registration);
  assert.equal(
    (await dispatch({ type: "disconnect" })).result.disconnectPending,
    true,
  );
  assert.deepEqual((await dispatch({ type: "disconnect" })).result, {
    connected: false,
  });
  assert.deepEqual(packets[0], packets[1]);
  assert.equal(stateReads, 1);
  assert.equal(values.session, undefined);
});

test("edge error responses do not confirm release; a changed server run does", async (t) => {
  let confirmsNewRun = false;
  const { values, dispatch, restart } = setup(t, async (url) => {
    if (url.endsWith("/connect")) return Response.json(sessionResponse);
    if (url.endsWith("/chrome/state")) return Response.json(stateResponse);
    if (url.endsWith("/disconnect")) {
      return confirmsNewRun
        ? Response.json(
            { error: "Server restarted", code: "SERVER_RUN_CHANGED" },
            { status: 409 },
          )
        : Response.json({ error: "Tunnel access denied" }, { status: 403 });
    }
    return Response.json({ questions: [] });
  });
  await dispatch(registration);
  assert.equal(
    (await dispatch({ type: "disconnect" })).result.disconnectPending,
    true,
  );
  assert.ok(values.session.pendingDisconnect);
  restart();
  confirmsNewRun = true;
  assert.deepEqual((await dispatch({ type: "disconnect" })).result, {
    connected: false,
  });
  assert.equal(values.session, undefined);
});

test("a successful disconnect immediately clears local state and alarm", async (t) => {
  const { values, dispatch, alarmPeriod } = setup(t, async (url) => {
    if (url.endsWith("/connect")) return Response.json(sessionResponse);
    if (url.endsWith("/chrome/state")) return Response.json(stateResponse);
    if (url.endsWith("/disconnect")) return Response.json({ ok: true });
    return Response.json({ questions: [] });
  });
  await dispatch(registration);
  assert.deepEqual((await dispatch({ type: "disconnect" })).result, {
    connected: false,
  });
  assert.equal(values.session, undefined);
  assert.equal(alarmPeriod(), undefined);
});

test("revoked host permission preserves the session without network requests and resumes after approval", async (t) => {
  const calls = [];
  const { values, dispatch, setPermission } = setup(t, async (url) => {
    calls.push(url);
    if (url.endsWith("/connect")) return Response.json(sessionResponse);
    if (url.endsWith("/chrome/state")) return Response.json(stateResponse);
    return Response.json({ questions: [] });
  });
  await dispatch(registration);
  const session = values.session;
  const initialCalls = calls.length;
  setPermission(false);
  const blocked = await dispatch({ type: "state" });
  assert.equal(blocked.result.permissionRequired, true);
  assert.equal(blocked.result.connected, true);
  assert.equal(blocked.result.state, null);
  assert.equal(values.session, session);
  assert.equal(calls.length, initialCalls);
  const blockedAction = await dispatch({ type: "question", text: "draft" });
  assert.equal(blockedAction.ok, false);
  assert.equal(calls.length, initialCalls);

  setPermission(true);
  const restored = await dispatch({ type: "permission-restored" });
  assert.equal(restored.result.connected, true);
  assert.equal(restored.result.permissionRequired, undefined);
  assert.deepEqual(restored.result.state, stateResponse);
  assert.equal(calls.filter((url) => url.endsWith("/connect")).length, 1);
});

test("disconnect while permission is revoked preserves intent and releases immediately after approval", async (t) => {
  const calls = [];
  const { values, dispatch, setPermission } = setup(t, async (url) => {
    calls.push(url);
    if (url.endsWith("/connect")) return Response.json(sessionResponse);
    if (url.endsWith("/chrome/state")) return Response.json(stateResponse);
    if (url.endsWith("/disconnect")) return Response.json({ ok: true });
    return Response.json({ questions: [] });
  });
  await dispatch(registration);
  const initialCalls = calls.length;
  setPermission(false);
  const blocked = await dispatch({ type: "disconnect" });
  assert.equal(blocked.result.permissionRequired, true);
  assert.equal(blocked.result.disconnectPending, true);
  assert.ok(values.session.pendingDisconnect.id);
  assert.equal(calls.length, initialCalls);
  assert.equal(
    (await dispatch({ type: "state" })).result.permissionRequired,
    true,
  );
  setPermission(true);
  assert.deepEqual((await dispatch({ type: "permission-restored" })).result, {
    connected: false,
  });
  assert.equal(values.session, undefined);
  assert.equal(calls.length, initialCalls + 1);
  assert.ok(calls.at(-1).endsWith("/disconnect"));
});

test("unconfirmed registration can be explicitly cancelled after a worker restart", async (t) => {
  const packets = [];
  const { values, dispatch, restart } = setup(t, async (url, init) => {
    packets.push(JSON.parse(init.body));
    if (url.endsWith("/connect")) throw Error("response lost");
    assert.ok(url.endsWith("/chrome/cancel-registration"));
    return Response.json({ ok: true });
  });
  const initial = await dispatch(registration);
  assert.equal(initial.ok, false);
  assert.equal(initial.result.registrationPending, true);
  assert.ok(values.pendingRegistration);
  restart();
  const pending = await dispatch({ type: "state" });
  assert.equal(pending.result.registrationPending, true);
  assert.equal(packets.length, 1);
  const cancelled = await dispatch({
    type: "cancel-registration",
    code: registration.code,
  });
  assert.equal(cancelled.result.connected, false);
  assert.equal(values.pendingRegistration, undefined);
  assert.equal(packets[0].id, packets[1].id);
  assert.equal(packets[0].clientId, packets[1].clientId);
});

test("definitive authentication rejection does not create a pending seat", async (t) => {
  const { dispatch, values } = setup(t, async () =>
    Response.json(
      { code: "ACCESS_CODE_INVALID", error: "invalid code" },
      { status: 401 },
    ),
  );
  const response = await dispatch(registration);
  assert.equal(response.ok, false);
  assert.equal(values.pendingRegistration, undefined);
});

test("invalid registration clears only a newly created pending request", async (t) => {
  let loseResponse = false;
  const { dispatch, values } = setup(t, async () => {
    if (loseResponse) throw Error("response lost");
    return Response.json(
      { code: "REGISTRATION_INVALID", error: "invalid seat" },
      { status: 400 },
    );
  });
  assert.equal((await dispatch(registration)).ok, false);
  assert.equal(values.pendingRegistration, undefined);
  loseResponse = true;
  await dispatch(registration);
  const pending = values.pendingRegistration;
  assert.ok(pending);
  loseResponse = false;
  await dispatch(registration);
  assert.deepEqual(values.pendingRegistration, pending);
});

test("unified Chrome instructor uses no student seat, rejects student actions and can sign out", async (t) => {
  let requests = 0;
  const { dispatch, values, transient } = setup(t, async (url, init) => {
    requests++;
    assert.equal(
      url,
      "https://dslab-teaching-assistant.com/api/instructor/login",
    );
    assert.deepEqual(JSON.parse(init.body), { accessCode: "instructor-code" });
    return Response.json({ token: "T".repeat(43) });
  });
  const joined = await dispatch({
    type: "connect",
    mode: "instructor",
    code: "instructor-code",
  });
  assert.equal(joined.ok, true);
  assert.equal(joined.result.role, "instructor");
  assert.equal(values.session, undefined);
  assert.equal(transient.instructorSession.token, "T".repeat(43));
  assert.equal((await dispatch(registration)).ok, false);
  assert.equal((await dispatch({ type: "signal", signal: "green" })).ok, false);
  assert.equal((await dispatch({ type: "editor-ticket" })).ok, false);
  assert.equal((await dispatch({ type: "state" })).result.role, "instructor");
  assert.equal(
    (await dispatch({ type: "disconnect" })).result.connected,
    false,
  );
  assert.equal(transient.instructorSession, undefined);
  assert.equal(requests, 1);
});

test("instructor login is blocked while a student session or pending registration exists", async (t) => {
  const { dispatch, values } = setup(t, async () => {
    throw Error("unexpected request");
  });
  values.pendingRegistration = {
    serverUrl: "https://dslab-teaching-assistant.com",
    id: "pending",
  };
  const instructor = {
    type: "connect",
    mode: "instructor",
    code: "instructor-code",
  };
  assert.equal((await dispatch(instructor)).ok, false);
  delete values.pendingRegistration;
  values.session = {
    serverUrl: "https://dslab-teaching-assistant.com",
    seatId: "online-1",
    sessionToken: "A".repeat(43),
  };
  assert.equal((await dispatch(instructor)).ok, false);
});

const onsiteRegistration = {
  ...registration,
  seatNumber: 1,
  mode: "onsite",
};
const onsiteSessionResponse = { ...sessionResponse, seatId: "seat-1" };

for (const surveyAction of ["survey-open", "survey-skip"]) {
  test(`${surveyAction} keeps onboarding visible until next`, async (t) => {
    let completed = false;
    const { dispatch, values, advance } = setup(t, async (url) => {
      if (url.endsWith("/connect")) return Response.json(onsiteSessionResponse);
      if (url.endsWith("/chrome/state")) return Response.json(stateResponse);
      if (url.endsWith("/questions/list"))
        return Response.json({ questions: [] });
      if (url.includes("/survey/status?")) return Response.json({ completed });
      throw Error("Unexpected request: " + url);
    });
    assert.equal(
      (await dispatch(onsiteRegistration)).result.surveyPending,
      true,
    );
    assert.equal((await dispatch({ type: "survey-next" })).ok, false);
    const selected = await dispatch({ type: surveyAction });
    assert.equal(selected.result.surveyPending, true);
    completed = true;
    advance();
    const refreshed = await dispatch({ type: "state" });
    assert.equal(refreshed.result.surveyPending, true);
    assert.equal(
      refreshed.result.surveyCompleted,
      surveyAction === "survey-open",
    );
    assert.equal(
      refreshed.result.surveySkipped,
      surveyAction === "survey-skip",
    );
    assert.equal(values.session.editorConsent, undefined);
    const next = await dispatch({
      type: "survey-next",
      consents: {
        workSharingAllowed: true,
        aiAnalysisAllowed: true,
        captureConsent: false,
      },
    });
    assert.equal(next.ok, true);
    assert.equal(next.result.surveyPending, false);
    assert.equal(next.result.editorConsent.aiAnalysisAllowed, true);
    assert.equal(next.result.helpCaptureConsent, false);
    const saved = await dispatch({
      type: "save-consents",
      consents: { captureConsent: true },
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.result.helpCaptureConsent, true);
    assert.equal(saved.result.editorConsent.aiAnalysisAllowed, true);
  });
}

test("completed survey survives disconnect and reconnect", async (t) => {
  let completed = false;
  const { dispatch, values, restart } = setup(t, async (url) => {
    if (url.endsWith("/disconnect")) return Response.json({ ok: true });
    if (url.endsWith("/connect")) return Response.json(sessionResponse);
    if (url.endsWith("/chrome/state")) return Response.json(stateResponse);
    if (url.endsWith("/questions/list"))
      return Response.json({ questions: [] });
    if (url.includes("/survey/status?")) return Response.json({ completed });
    throw Error("Unexpected request: " + url);
  });
  await dispatch(registration);
  await dispatch({ type: "survey-open" });
  const submissionId = values.session.surveySubmissionId;
  completed = true;
  assert.equal(
    (await dispatch({ type: "disconnect" })).result.connected,
    false,
  );
  restart();
  const reconnected = await dispatch(registration);
  assert.equal(reconnected.ok, true);
  assert.equal(reconnected.result.surveyCompleted, true);
  assert.equal(reconnected.result.surveyPending, false);
  assert.equal(values.session.surveySubmissionId, submissionId);
  assert.equal((await dispatch({ type: "survey-open" })).ok, false);
});

test("consents survive disconnect and reconnect after skipping survey", async (t) => {
  const { dispatch, restart } = setup(t, async (url) => {
    if (url.endsWith("/disconnect")) return Response.json({ ok: true });
    if (url.endsWith("/connect")) return Response.json(onsiteSessionResponse);
    if (url.endsWith("/chrome/state")) return Response.json(stateResponse);
    if (url.endsWith("/questions/list"))
      return Response.json({ questions: [] });
    throw Error("Unexpected request: " + url);
  });
  await dispatch(onsiteRegistration);
  await dispatch({ type: "survey-skip" });
  await dispatch({
    type: "survey-next",
    consents: {
      workSharingAllowed: true,
      aiAnalysisAllowed: true,
      captureConsent: true,
    },
  });
  assert.equal(
    (await dispatch({ type: "disconnect" })).result.connected,
    false,
  );
  restart();
  const reconnected = await dispatch(onsiteRegistration);
  assert.deepEqual(reconnected.result.editorConsent, {
    workSharingAllowed: true,
    aiAnalysisAllowed: true,
  });
  assert.equal(reconnected.result.helpCaptureConsent, true);
  await dispatch({ type: "survey-skip" });
  const next = await dispatch({ type: "survey-next", consents: {} });
  assert.equal(next.result.editorConsent.aiAnalysisAllowed, true);
  assert.equal(next.result.helpCaptureConsent, true);
});

test("development-only rejection ends a production disconnect retry and clears its alarm", async (t) => {
  let disconnects = 0;
  const { values, dispatch, advance, alarm, alarmPeriod } = setup(
    t,
    async (url) => {
      if (url.endsWith("/connect")) return Response.json(sessionResponse);
      if (url.endsWith("/chrome/state")) return Response.json(stateResponse);
      if (url.endsWith("/disconnect")) {
        disconnects++;
        return Response.json(
          { error: "Local development only", code: "LOCAL_DEVELOPMENT_ONLY" },
          { status: 403 },
        );
      }
      return Response.json({ questions: [] });
    },
  );
  await dispatch(registration);
  assert.deepEqual((await dispatch({ type: "disconnect" })).result, {
    connected: false,
  });
  assert.equal(values.session, undefined);
  assert.equal(alarmPeriod(), undefined);
  advance(30_000);
  alarm();
  await dispatch({ type: "state" });
  assert.equal(disconnects, 1);
});

test("development-only rejection ends production state polling", async (t) => {
  let denied = false;
  let requests = 0;
  const { values, dispatch, advance, alarmPeriod } = setup(t, async (url) => {
    if (url.endsWith("/connect")) return Response.json(sessionResponse);
    if (url.endsWith("/chrome/state")) {
      requests++;
      return denied
        ? Response.json(
            { error: "Local development only", code: "LOCAL_DEVELOPMENT_ONLY" },
            { status: 403 },
          )
        : Response.json(stateResponse);
    }
    return Response.json({ questions: [] });
  });
  await dispatch(registration);
  denied = true;
  advance();
  assert.equal((await dispatch({ type: "state" })).disconnected, true);
  assert.equal(values.session, undefined);
  assert.equal(alarmPeriod(), undefined);
  const previous = requests;
  advance();
  await dispatch({ type: "state" });
  assert.equal(requests, previous);
});

test("a first production registration rejected by the development server does not leave a pending seat", async (t) => {
  const { values, dispatch, alarmPeriod } = setup(t, async (url) => {
    assert.ok(url.endsWith("/connect"));
    return Response.json(
      { error: "Local development only", code: "LOCAL_DEVELOPMENT_ONLY" },
      { status: 403 },
    );
  });
  const result = await dispatch(registration);
  assert.equal(result.ok, false);
  assert.match(result.error, /강의 운영 상태를 확인/);
  assert.equal(values.pendingRegistration, undefined);
  assert.equal(values.session, undefined);
  assert.equal(alarmPeriod(), undefined);
  assert.deepEqual((await dispatch({ type: "state" })).result, {
    connected: false,
  });
});

test("a stale popup cannot send a request to a different server", async (t) => {
  const { dispatch, values } = setup(t, async () => {
    assert.fail("Requests for an unrelated server must be blocked");
  });
  const result = await dispatch({
    ...registration,
    serverUrl: "http://127.0.0.1:3000",
  });
  assert.equal(result.ok, false);
  assert.equal(values.session, undefined);
});

test("proxy 502 and 503 preserve the seat until the server confirms a new run", async (t) => {
  let outageStatus = 502;
  let runChanged = false;
  const { values, dispatch, advance } = setup(t, async (url) => {
    if (url.endsWith("/connect")) return Response.json(sessionResponse);
    if (url.endsWith("/chrome/state")) {
      if (outageStatus)
        return new Response("<html>Bad Gateway</html>", {
          status: outageStatus,
        });
      if (runChanged)
        return Response.json(
          { code: "SERVER_RUN_CHANGED", error: "Server restarted" },
          { status: 409 },
        );
      return Response.json(stateResponse);
    }
    return Response.json({ questions: [] });
  });
  const result = await dispatch(registration);
  assert.equal(result.result.connected, true);
  assert.equal(result.result.state, null);
  assert.equal(values.session.sessionToken, sessionResponse.sessionToken);
  outageStatus = 503;
  advance();
  assert.equal((await dispatch({ type: "state" })).result.state, null);
  assert.equal(values.session.sessionToken, sessionResponse.sessionToken);

  outageStatus = 0;
  advance();
  assert.deepEqual(
    (await dispatch({ type: "state" })).result.state,
    stateResponse,
  );

  runChanged = true;
  advance();
  assert.equal((await dispatch({ type: "state" })).disconnected, true);
  assert.equal(values.session, undefined);
});

test("background enters offline standby on 4001 SERVER_SHUTDOWN, avoids WebSocket 502 while server is down, and reconnects on alarm when server returns", async (t) => {
  let serverOnline = true;
  let healthChecks = 0;
  const sockets = [];
  const { dispatch, alarm, advance } = setup(t, async (url) => {
    if (url.endsWith("/api/health")) {
      healthChecks += 1;
      return serverOnline
        ? Response.json({ ok: true, service: "lecture-control-tower" })
        : new Response("<html>Bad Gateway</html>", { status: 502 });
    }
    if (url.endsWith("/connect")) return Response.json(sessionResponse);
    if (url.endsWith("/chrome/state")) return Response.json(stateResponse);
    if (url.endsWith("/questions/list"))
      return Response.json({ questions: [] });
    return Response.json({ ok: true });
  });

  // 실제 WebSocket 연결이 성공하는 시나리오를 시뮬레이션한다.
  globalThis.WebSocket = class ControllableSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor() {
      this.readyState = 0;
      sockets.push(this);
      queueMicrotask(() => {
        if (this.readyState === 0) {
          this.readyState = 1;
          this.onopen?.();
        }
      });
    }
    send(text) {
      const msg = JSON.parse(text);
      queueMicrotask(() =>
        this.onmessage?.({
          data: JSON.stringify({
            event: "rpc:result",
            requestId: msg.requestId,
            status: 200,
            data: stateResponse,
          }),
        }),
      );
    }
    close() {
      this.readyState = 3;
    }
  };

  const connected = await dispatch(registration);
  assert.equal(connected.ok, true);
  assert.equal(sockets.length, 1);
  assert.equal(healthChecks, 1);

  // 서버가 SIGINT/SIGTERM으로 종료되며 4001 SERVER_SHUTDOWN을 전송한다.
  serverOnline = false;
  sockets[0].readyState = 3;
  sockets[0].onclose({ code: 4001, reason: "SERVER_SHUTDOWN" });

  // 팝업 상태 조회 시 오프라인/대기 상태를 반환하며 추가 WebSocket 연결을 시도하지 않는다.
  const offlineState = await dispatch({ type: "state" });
  assert.equal(offlineState.ok, true);
  assert.equal(offlineState.result.serverOffline, true);
  assert.equal(offlineState.result.state, null);
  assert.equal(sockets.length, 1);

  // 서버가 꺼진 상태에서 알람이 울리면 헬스체크(502)만 수행하고 WebSocket은 생성하지 않는다.
  alarm();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(healthChecks, 2);
  assert.equal(
    sockets.length,
    1,
    "서버 종료 중에는 WebSocket 502 연결을 시도하지 않는다",
  );

  // 서버를 다시 켠 뒤 알람이 울리면 헬스체크(200) 통과 후 정상 재연결된다.
  serverOnline = true;
  alarm();
  for (let i = 0; i < 6; i++) await new Promise(setImmediate);
  assert.equal(healthChecks, 3);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].readyState, 1);

  advance(5000);
  const recovered = await dispatch({ type: "state" });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.result.serverOffline, undefined);
  assert.deepEqual(recovered.result.state, stateResponse);
});
