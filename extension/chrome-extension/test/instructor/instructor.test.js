import test from "node:test";
import assert from "node:assert/strict";
import { createInstructorSession } from "../../src/instructorSession.js";
import {
  instructorRequest,
  validSnapshot,
} from "../../src/instructorProtocol.js";

const serverUrl = "http://localhost:3000";
const token = "T".repeat(43);
const snapshot = {
  counts: { green: 2, yellow: 1, red: 0 },
  connected: 4,
  responded: 3,
};
function fixture(t, request) {
  const values = {};
  const messages = [];
  const sockets = [];
  let permission = true;
  class Socket {
    constructor(url, protocols) {
      Object.assign(this, { url, protocols });
      sockets.push(this);
    }
    close() {
      this.onclose?.();
    }
    receive(data) {
      this.onmessage?.({ data: JSON.stringify(data) });
    }
  }
  const controller = createInstructorSession({
    serverUrl,
    storage: {
      get: async (key) => ({ [key]: values[key] }),
      set: async (value) => Object.assign(values, value),
      remove: async (key) => {
        delete values[key];
      },
    },
    permissions: { contains: async () => permission },
    WebSocketClass: Socket,
    request,
  });
  controller.subscribe({
    postMessage: (message) => messages.push(message),
    onDisconnect: { addListener() {} },
  });
  t.after(() => controller.logout());
  return {
    controller,
    values,
    messages,
    sockets,
    permission: (value) => {
      permission = value;
    },
  };
}

test("instructor login starts an independent read-only socket and broadcasts only aggregate state", async (t) => {
  const { controller, values, messages, sockets } = fixture(
    t,
    async (url, path, body) => {
      assert.equal(url, serverUrl);
      assert.equal(path, "login");
      assert.deepEqual(body, { accessCode: "instructor-code" });
      return { token };
    },
  );
  assert.equal(controller.active, false);
  await controller.login("instructor-code");
  assert.deepEqual(values.instructorSession, { serverUrl, token });
  assert.equal(sockets[0].url, "ws://localhost:3000/api/instructor/socket");
  assert.deepEqual(sockets[0].protocols, ["lct-instructor", token]);
  sockets[0].receive(snapshot);
  assert.deepEqual(messages.at(-1), { status: "connected", snapshot });
  assert.equal(controller.view().role, "instructor");
  assert.equal(JSON.stringify(messages).includes(token), false);
  await controller.logout();
  assert.equal(values.instructorSession, undefined);
  assert.equal(controller.active, false);
  assert.deepEqual(messages.at(-1), { status: "signed-out", snapshot: null });
});

test("permission revocation hides data and preserves session for permission restoration", async (t) => {
  const { controller, values, messages, sockets, permission } = fixture(
    t,
    async () => ({ token }),
  );
  await controller.login("instructor-code");
  sockets[0].receive(snapshot);
  permission(false);
  await controller.wake();
  assert.deepEqual(messages.at(-1), {
    status: "permission-required",
    snapshot: null,
  });
  assert.equal(values.instructorSession.token, token);
  permission(true);
  await controller.wake();
  assert.equal(sockets.length, 2);
  sockets[0].receive(snapshot);
  assert.equal(messages.at(-1).status, "reconnecting");
  sockets[1].receive(snapshot);
  assert.equal(messages.at(-1).status, "connected");
});

test("instructor uses HTTP fallback without treating tunnel errors as sign-out", async (t) => {
  let authExpired = false;
  const { controller, messages, sockets } = fixture(t, async (_url, path) => {
    if (path === "login") return { token };
    if (authExpired)
      throw Object.assign(Error("expired"), {
        code: "INSTRUCTOR_AUTH_REQUIRED",
        status: 401,
      });
    return snapshot;
  });
  await controller.login("instructor-code");
  sockets[0].close();
  await new Promise(setImmediate);
  assert.deepEqual(messages.at(-1), { status: "fallback", snapshot });
  authExpired = true;
  // 저장된 인증을 다시 복원한 뒤 서버 실행 변경 응답을 확인
  await controller.logout();
  await controller.login("instructor-code");
  sockets[1].close();
  await new Promise(setImmediate);
  assert.equal(controller.active, false);
  assert.equal(messages.at(-1).status, "signed-out");
});

test("restored instructor session checks host and permission", async (t) => {
  const { controller, values, sockets } = fixture(t, async () => {
    throw Error("unexpected login");
  });
  values.instructorSession = { serverUrl, token };
  await controller.restore();
  assert.equal(sockets.length, 1);
  assert.equal(controller.active, true);
});

test("invalid aggregate and non-auth gateway response are rejected safely", async () => {
  assert.equal(validSnapshot(snapshot), true);
  assert.equal(validSnapshot({ ...snapshot, responded: 1 }), false);
  assert.equal(validSnapshot({ ...snapshot, connected: 2 }), false);
  await assert.rejects(
    instructorRequest(serverUrl, "signals", { token }, async (_, options) => {
      assert.equal(options.headers.Authorization, "Bearer " + token);
      assert.equal(options.credentials, "omit");
      return new Response("gateway", { status: 403 });
    }),
    { status: 403, code: undefined },
  );
});

test("instructor rejects stored credentials for another server or malformed token", async (t) => {
  const { controller, values, sockets } = fixture(t, async () => {
    assert.fail("유효하지 않은 저장 세션은 서버에 전송하면 안 된다.");
  });
  for (const stored of [
    { serverUrl: "https://previous.trycloudflare.com", token },
    { serverUrl, token: "invalid-token" },
  ]) {
    values.instructorSession = stored;
    await controller.restore();
    assert.equal(values.instructorSession, undefined);
    assert.equal(controller.active, false);
    assert.equal(sockets.length, 0);
  }
});

test("instructor publishes only whitelisted aggregate fields from received messages", async (t) => {
  const { controller, messages, sockets } = fixture(t, async () => ({ token }));
  await controller.login("instructor-code");
  sockets[0].receive({
    ...snapshot,
    counts: { ...snapshot.counts, privateValue: "seat-1" },
    studentName: "private student",
    token,
  });
  assert.deepEqual(messages.at(-1), { status: "connected", snapshot });
});

test("pending HTTP fallback cannot publish data after instructor logout", async (t) => {
  let finishFallback;
  const fallbackStarted = new Promise((resolve) => {
    finishFallback = resolve;
  });
  let resolveResponse;
  const fallbackResponse = new Promise((resolve) => {
    resolveResponse = resolve;
  });
  const { controller, messages, sockets, values } = fixture(
    t,
    async (_url, path) => {
      if (path === "login") return { token };
      finishFallback();
      return fallbackResponse;
    },
  );
  await controller.login("instructor-code");
  sockets[0].close();
  await fallbackStarted;
  await controller.logout();
  resolveResponse(snapshot);
  await new Promise(setImmediate);
  assert.equal(values.instructorSession, undefined);
  assert.equal(controller.active, false);
  assert.deepEqual(messages.at(-1), { status: "signed-out", snapshot: null });
});

test("selected questions survive transport while student identities and unrelated fields are stripped", async (t) => {
  const { controller, messages, sockets } = fixture(t, async () => ({ token }));
  await controller.login("instructor-code");
  const selected = {
    id: "question",
    text: "전달한 질문",
    presentedAt: "2026-12-24T01:00:00Z",
  };
  sockets[0].receive({
    ...snapshot,
    questions: [
      {
        ...selected,
        seatId: "seat-12",
        clientId: "private",
        tags: ["조교 전용"],
      },
    ],
  });
  assert.deepEqual(messages.at(-1).snapshot.questions, [selected]);
  assert.equal(
    validSnapshot({ ...snapshot, questions: [{ ...selected, text: "" }] }),
    false,
  );
  assert.equal(
    validSnapshot({ ...snapshot, questions: [selected, selected] }),
    false,
  );
  assert.equal(validSnapshot({ ...snapshot, questions: "invalid" }), false);
  sockets[0].receive({ ...snapshot, questions: [] });
  assert.deepEqual(messages.at(-1).snapshot.questions, []);
});

test("instructor completion uses the instructor endpoint and preserves the private session token", async (t) => {
  const calls = [];
  const { controller, messages } = fixture(t, async (_url, path, body) => {
    calls.push({ path, body });
    return path === "login"
      ? { token }
      : path === "questions"
        ? { questions: [] }
        : { ok: true };
  });
  await controller.login("instructor-code");
  assert.deepEqual(await controller.questions(), { questions: [] });
  assert.deepEqual(await controller.completeQuestion("question-id", 3), {
    ok: true,
  });
  assert.deepEqual(calls.at(-1), {
    path: "questions/complete",
    body: { token, body: { id: "question-id", expectedRevision: 3 } },
  });
  assert.equal(JSON.stringify(messages).includes(token), false);
  let sent;
  await instructorRequest(
    serverUrl,
    "questions/complete",
    { token, body: { id: "question-id", expectedRevision: 3 } },
    async (_url, init) => {
      sent = init;
      return Response.json({ ok: true });
    },
  );
  assert.equal(sent.method, "POST");
  assert.deepEqual(JSON.parse(sent.body), {
    id: "question-id",
    expectedRevision: 3,
  });
  assert.equal(sent.headers.Authorization, "Bearer " + token);
});

test("instructor preserves last valid snapshot while reconnecting and recovers cleanly to WebSocket", async (t) => {
  const snapshot1 = {
    counts: { green: 2, yellow: 1, red: 0 },
    connected: 3,
    responded: 3,
    questions: [
      { id: "q-1", text: "첫 질문", presentedAt: "2026-01-01T00:00:00.000Z" },
    ],
  };
  const snapshot2 = {
    counts: { green: 3, yellow: 0, red: 0 },
    connected: 3,
    responded: 3,
    questions: [],
  };
  const { controller, messages, sockets } = fixture(t, async (_url, path) => {
    if (path === "login") return { token };
    if (path === "signals") return snapshot1;
    throw Error("unexpected");
  });
  await controller.login("code");
  sockets[0].receive(snapshot1);
  assert.deepEqual(messages.at(-1), {
    status: "connected",
    snapshot: snapshot1,
  });

  // WebSocket 연결 해제 시 reconnecting 전환 과정에서도 직전 스냅샷을 유실하지 않는다.
  sockets[0].onclose();
  assert.deepEqual(messages.at(-1), {
    status: "reconnecting",
    snapshot: snapshot1,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(messages.at(-1), {
    status: "fallback",
    snapshot: snapshot1,
  });

  await controller.logout();
  assert.deepEqual(messages.at(-1), { status: "signed-out", snapshot: null });
});

test("instructor survey results are requested for the current run with a private token", async (t) => {
  const { controller, messages, sockets } = fixture(
    t,
    async (url, path, body) => {
      assert.equal(url, serverUrl);
      if (path === "login") return { token };
      assert.equal(path, "survey-results?phase=evaluation");
      assert.deepEqual(body, { token });
      return { selectedRunId: "run-one", count: 2 };
    },
  );
  await controller.login("instructor-code");
  sockets[0].receive({ ...snapshot, surveyRevision: 3 });
  assert.equal(messages.at(-1).snapshot.surveyRevision, 3);
  const result = await controller.surveyResults({
    phase: "evaluation",
    runId: "run-one",
    course: "ai-agents",
  });
  assert.equal(result.count, 2);
  await controller.logout();
  await assert.rejects(controller.surveyResults({}), /강사 접속/);
});
