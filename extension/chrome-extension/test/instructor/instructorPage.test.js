import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

async function setupInstructorSurveyPage(t, scenario) {
  class Element {
    children = [];
    attributes = {};
    dataset = {};
    textContent = "";
    append(...children) {
      this.children.push(...children);
    }
    replaceChildren(...children) {
      this.children = children;
    }
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
    querySelector(selector) {
      return elements.get(selector) ?? new Element();
    }
  }

  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const requests = [];
  let receiveState;
  const mockGlobal = (name, value) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  };
  mockGlobal("document", {
    getElementById: element,
    createElement: () => new Element(),
    createElementNS: () => new Element(),
  });
  mockGlobal("location", { hash: "#surveys" });
  mockGlobal("window", { addEventListener() {} });
  mockGlobal("chrome", {
    storage: {
      local: { get: async () => ({ lectureEnvironment: "development" }) },
      onChanged: { addListener() {} },
    },
    runtime: {
      connect: () => ({
        onMessage: { addListener: (callback) => (receiveState = callback) },
        onDisconnect: { addListener() {} },
      }),
      sendMessage(message) {
        if (message.type === "instructor-questions-list")
          return Promise.resolve({ ok: true, result: { questions: [] } });
        return new Promise((resolve) => requests.push({ message, resolve }));
      },
    },
  });
  // 각 테스트에서 페이지 모듈의 상태를 새로 초기화한다.
  await import(`../../src/instructorPage.js?scenario=${scenario}`);
  receiveState({ status: "connected", snapshot: { surveyRevision: 1 } });
  const response = (evaluation) => ({
    ok: true,
    result: {
      current: true,
      courseTitle: "AI 에이전트",
      count: 0,
      evaluation,
      questions: [],
      comments: [],
    },
  });
  return { element, elements, requests, receiveState, response };
}

test("instructor survey tab keeps the previous results until the requested phase arrives", async (t) => {
  const { element, elements, requests, receiveState, response } =
    await setupInstructorSurveyPage(t, "phase");
  assert.equal(requests[0].message.phase, "survey");
  assert.equal(Object.hasOwn(requests[0].message, "course"), false);
  requests[0].resolve(response(false));
  await setImmediate();
  const before = element("survey-results").children;
  assert.ok(before.length > 0);

  element("post-results").onclick();
  assert.equal(requests[1].message.phase, "evaluation");
  assert.equal(element("survey-results").children, before);
  assert.equal(element("survey-results").attributes["aria-busy"], "true");
  requests[1].resolve(response(true));
  await setImmediate();
  assert.notEqual(element("survey-results").children, before);
  assert.equal(
    element("survey-status").textContent,
    "AI 에이전트 · 강의 후 설문",
  );
  assert.equal(element("survey-results").attributes["aria-busy"], "false");
  assert.equal(elements.has("survey-course"), false);

  // 동일 응답의 실시간 갱신은 결과 DOM을 다시 만들지 않는다.
  const after = element("survey-results").children;
  receiveState({ status: "connected", snapshot: { surveyRevision: 2 } });
  requests[2].resolve(response(true));
  await setImmediate();
  assert.equal(element("survey-results").children, after);
});

test("rapid survey phase changes discard stale results and display only the final selection", async (t) => {
  const { element, requests, response } = await setupInstructorSurveyPage(
    t,
    "rapid-selection",
  );
  requests[0].resolve(response(false));
  await setImmediate();
  const previousResults = element("survey-results").children;

  element("post-results").onclick();
  element("pre-results").onclick();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].message.phase, "evaluation");

  // 전환 중 도착한 이전 요청의 결과는 DOM에 적용하지 않는다.
  requests[1].resolve(response(true));
  await setImmediate();
  assert.equal(element("survey-results").children, previousResults);
  assert.equal(requests[2].message.phase, "survey");
  requests[2].resolve(response(false));
  await setImmediate();
  assert.equal(element("survey-results").children, previousResults);
  assert.equal(
    element("survey-status").textContent,
    "AI 에이전트 · 강의 전 설문",
  );
  assert.equal(element("survey-results").attributes["aria-busy"], "false");
});

test("survey refresh rejects another phase and clears results on sign-out", async (t) => {
  const { element, requests, receiveState, response } =
    await setupInstructorSurveyPage(t, "invalid-response");
  requests[0].resolve(response(false));
  await setImmediate();
  const previousResults = element("survey-results").children;

  element("survey-refresh").onclick();
  requests[1].resolve(response(true));
  await setImmediate();
  assert.equal(element("survey-results").children, previousResults);
  assert.match(element("survey-status").textContent, /갱신 실패/);

  // 로그아웃 이전에 시작된 조회 응답이 나중에 도착해도 결과가 노출되지 않는다.
  element("survey-refresh").onclick();
  receiveState({ status: "signed-out" });
  requests[2].resolve(response(false));
  await setImmediate();
  assert.deepEqual(element("survey-results").children, []);
  assert.equal(element("survey-status").textContent, "");
  assert.equal(element("survey-results").attributes["aria-busy"], "false");
});
