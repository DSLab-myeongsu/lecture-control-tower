import test from "node:test";
import assert from "node:assert/strict";
import { initializeBackground } from "../../src/background.js";

const SERVER = "http://localhost:3000";
const EVALUATION = "e".repeat(32);

// 강의 후 설문조사까지 참여한 수강생의 확장 프로그램을 준비한다.
function setup(t, answer, changes = {}) {
  const values = {
    lectureEnvironment: "development",
    "development:session": {
      serverUrl: SERVER,
      seatId: "online-1",
      seatNumber: 1,
      runId: "run",
      sessionToken: "A".repeat(43),
      surveyPath: "/surveys/ai-agents/survey",
      surveyDismissed: true,
      surveyCompleted: true,
      surveySubmissionId: "s".repeat(32),
      postSurveySubmissionId: EVALUATION,
      postSurveyCompleted: true,
      ...changes,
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
  const opened = [];
  const sent = [];
  let listener;
  const { chrome, WebSocket } = globalThis;
  globalThis.WebSocket = class {
    static OPEN = 1;
    constructor() {
      queueMicrotask(() => this.onerror());
    }
    close() {}
  };
  globalThis.chrome = {
    permissions: { contains: async () => true },
    storage: { session: storage, local: storage },
    action: { setBadgeText: async () => {} },
    tabs: { create: async ({ url }) => opened.push(url) },
    alarms: { get: async () => ({}), clear: async () => {}, onAlarm: event },
    runtime: {
      id: "test",
      getURL: (path) => `chrome-extension://test/${path}`,
      onStartup: event,
      onInstalled: event,
      onMessage: { addListener: (handler) => (listener = handler) },
    },
  };
  t.after(() => Object.assign(globalThis, { chrome, WebSocket }));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).pathname !== "/handouts")
      return Response.json({ seatNumber: 1, questionReplyCount: 0 });
    sent.push(JSON.parse(init.body));
    return answer();
  });
  initializeBackground();
  const sender = { id: "test", url: "chrome-extension://test/popup.html" };
  const press = () =>
    new Promise((resolve) =>
      listener({ type: "handout-open" }, sender, resolve),
    );
  return { press, opened, sent };
}

test("the handout opens through an address without submission numbers", async (t) => {
  const path = `/handouts/${"k".repeat(43)}`;
  const { press, opened, sent } = setup(t, () => Response.json({ path }));
  assert.equal((await press()).ok, true);
  assert.deepEqual(opened, [SERVER + path]);
  assert.deepEqual(sent, [
    { submission: "s".repeat(32), evaluation: EVALUATION },
  ]);
});

test("the handout needs a submitted post survey", async (t) => {
  const { press, sent } = setup(t, () => assert.fail(), {
    postSurveyCompleted: false,
  });
  assert.match((await press()).error, /먼저 참여/);
  assert.equal(sent.length, 0);
});

test("a refused or broken answer does not open a tab", async (t) => {
  const answers = [
    [
      () => Response.json({ error: "기간이 지났습니다." }, { status: 403 }),
      /기간이 지났습니다/,
    ],
    [() => new Response("<html>"), /잠시 후 다시/],
    [
      () => Response.json({ path: "//evil.example/handouts/a" }),
      /주소가 올바르지/,
    ],
  ];
  let current;
  const { press, opened } = setup(t, () => current());
  for (const [answer, message] of answers) {
    current = answer;
    const result = await press();
    assert.equal(result.ok, false);
    assert.match(result.error, message);
  }
  assert.deepEqual(opened, []);
});
