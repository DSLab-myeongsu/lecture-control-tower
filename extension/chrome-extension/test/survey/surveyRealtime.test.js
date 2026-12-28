import test from "node:test";
import assert from "node:assert/strict";
import { initializeBackground } from "../../src/background.js";
import { closeRealtime, setRealtimeHandlers } from "../../src/protocol.js";

const SERVER = "http://localhost:3000";
const PRE_ID = "s".repeat(32);
const POST_ID = "e".repeat(32);

function setupRealtimeExtension(t, { completedOnHttp = false } = {}) {
  const values = {
    lectureEnvironment: "development",
    "development:session": {
      serverUrl: SERVER,
      clientId: "client-1",
      seatId: "online-1",
      seatNumber: 1,
      runId: "run-1",
      sessionToken: "A".repeat(43),
      surveyPath: "/surveys/ai-agents/survey",
      surveyDismissed: false,
      surveyCompleted: false,
      surveySubmissionId: PRE_ID,
      postSurveySubmissionId: POST_ID,
      postSurveyCompleted: false,
    },
  };
  const storage = {
    get: async (key) => ({ [key]: values[key] }),
    set: async (update) => Object.assign(values, update),
    remove: async (keys) => {
      for (const key of [keys].flat()) delete values[key];
    },
    setAccessLevel: async () => {},
  };
  const event = { addListener() {} };
  const sockets = [];
  const sentRpc = [];
  const statusFetches = [];
  const popupNotifications = [];
  let listener;

  const { chrome, WebSocket } = globalThis;
  globalThis.WebSocket = class FakeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(text) {
      const msg = JSON.parse(text);
      sentRpc.push(msg);
      const data =
        msg.action === "questions/list"
          ? { questions: [] }
          : { seatNumber: 1, questionReplyCount: 0 };
      queueMicrotask(() =>
        this.onmessage?.({
          data: JSON.stringify({
            event: "rpc:result",
            requestId: msg.requestId,
            status: 200,
            data,
          }),
        }),
      );
    }
    close() {
      this.readyState = 3;
    }
  };
  globalThis.chrome = {
    permissions: { contains: async () => true },
    storage: { session: storage, local: storage },
    action: { setBadgeText: async () => {} },
    tabs: { create: async () => {} },
    alarms: { get: async () => ({}), clear: async () => {}, onAlarm: event },
    runtime: {
      id: "test",
      getURL: (path) => `chrome-extension://test/${path}`,
      sendMessage: async (message) => {
        popupNotifications.push(message);
      },
      onStartup: event,
      onInstalled: event,
      onMessage: { addListener: (handler) => (listener = handler) },
    },
  };
  t.after(() => {
    closeRealtime();
    setRealtimeHandlers({});
    Object.assign(globalThis, { chrome, WebSocket });
  });
  t.mock.method(globalThis, "fetch", async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/status")) {
      statusFetches.push(parsed.pathname + parsed.search);
      return Response.json({ completed: completedOnHttp });
    }
    return Response.json({ seatNumber: 1, questionReplyCount: 0 });
  });

  initializeBackground();
  const sender = { id: "test", url: "chrome-extension://test/popup.html" };
  const request = (message) =>
    new Promise((resolve) => listener(message, sender, resolve));
  return {
    request,
    sockets,
    sentRpc,
    statusFetches,
    popupNotifications,
    values,
  };
}

async function flushAsync(turns = 4) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function waitFor(predicate, timeoutMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("survey completion updates via WebSocket push without periodic HTTP status polling", async (t) => {
  const { request, sockets, sentRpc, statusFetches, popupNotifications } =
    setupRealtimeExtension(t);

  // 최초 상태 조회 시 기존 WebSocket이 열리고 제출 식별자를 서버에 등록한다.
  const initial = await request({ type: "state" });
  assert.equal(initial.ok, true);
  assert.equal(initial.result.surveyCompleted, false);
  assert.equal(sockets.length, 1);

  // 최초 연결(onOpen) 시 1회 HTTP 동기화가 수행된다.
  await waitFor(() => statusFetches.length >= 1);
  const initialStatusFetches = statusFetches.length;
  assert.ok(initialStatusFetches >= 1);

  const stateRpc = sentRpc.find((m) => m.action === "chrome/state");
  assert.equal(stateRpc.packet.body.surveySubmissionId, PRE_ID);
  assert.equal(stateRpc.packet.body.postSurveySubmissionId, POST_ID);

  // WebSocket 연결이 유지되는 동안 추가 state 조회는 /status HTTP 폴링을 하지 않는다.
  await request({ type: "state" });
  await flushAsync();
  assert.equal(statusFetches.length, initialStatusFetches);

  // 다른 제출 식별자 이벤트는 무시한다.
  sockets[0].onmessage({
    data: JSON.stringify({
      event: "survey:completed",
      payload: {
        kind: "survey",
        course: "ai-agents",
        submissionId: "x".repeat(32),
      },
    }),
  });
  await flushAsync();
  assert.equal(
    (await request({ type: "state" })).result.surveyCompleted,
    false,
  );

  // 본인 제출 식별자 이벤트 수신 시 즉시 완료로 반영하고 팝업에 알린다.
  sockets[0].onmessage({
    data: JSON.stringify({
      event: "survey:completed",
      payload: { kind: "survey", course: "ai-agents", submissionId: PRE_ID },
    }),
  });
  await waitFor(() =>
    popupNotifications.some((m) => m.type === "survey-updated"),
  );
  const updated = await request({ type: "state" });
  assert.equal(updated.result.surveyCompleted, true);
  assert.equal(updated.result.postSurveyCompleted, false);
  assert.ok(popupNotifications.some((m) => m.type === "survey-updated"));
});

test("companion socket wake event invalidates cached state and notifies popup immediately", async (t) => {
  const { request, sockets, sentRpc, popupNotifications } =
    setupRealtimeExtension(t);

  const initial = await request({ type: "state" });
  assert.equal(initial.ok, true);
  assert.equal(sockets.length, 1);
  // 초기 상태 조회와 소켓 onOpen의 설문 추적 등록 RPC가 모두 완료된 후 캐시를 검증한다.
  await waitFor(
    () => sentRpc.filter((msg) => msg.action === "chrome/state").length >= 2,
  );
  await flushAsync();
  const rpcCountAfterFirstState = sentRpc.filter(
    (msg) => msg.action === "chrome/state",
  ).length;
  // 캐시 유효 시간 내 재조회는 추가 RPC 없이 캐시를 반환한다.
  await request({ type: "state" });
  assert.equal(
    sentRpc.filter((msg) => msg.action === "chrome/state").length,
    rpcCountAfterFirstState,
  );

  // 서버 wake 이벤트 수신 시 캐시를 무효화하고 팝업에 즉시 갱신을 알린다.
  sockets[0].onmessage({
    data: JSON.stringify({ event: "wake" }),
  });
  assert.ok(popupNotifications.some((m) => m.type === "state-updated"));

  await request({ type: "state" });
  assert.equal(
    sentRpc.filter((msg) => msg.action === "chrome/state").length,
    rpcCountAfterFirstState + 1,
  );
});
