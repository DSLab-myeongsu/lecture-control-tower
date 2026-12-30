import test from "node:test";
import assert from "node:assert/strict";
import {
  mountInstructorSignals,
  mountInstructorPanel,
} from "../../src/instructorFloating.js";

test("instructor overlay switches the existing launcher off and shows only aggregate counts", (t) => {
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attributes = {};
      this.dataset = {};
      this.style = {
        setProperty: (key, value) => {
          this.style[key] = value;
        },
      };
    }
    append(...children) {
      this.children.push(...children);
    }
    replaceChildren(...children) {
      this.children = children;
    }
    attachShadow() {
      this.shadow = new Element("shadow");
      return this.shadow;
    }
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
    remove() {
      this.removed = true;
    }
  }
  const events = {};
  const document = {
    documentElement: new Element("html"),
    getElementById: () => null,
    createElement: (tag) => new Element(tag),
    createElementNS: (_ns, tag) => new Element(tag),
    addEventListener: (name, listener) => {
      events[name] = listener;
    },
    removeEventListener: (name) => {
      delete events[name];
    },
  };
  const window = {
    CSSStyleSheet: class {
      replaceSync() {}
    },
    setTimeout,
    clearTimeout,
  };
  let receive;
  let disconnected = false;
  const previousChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      getURL: (path) => "chrome-extension://test/" + path,
      connect: () => ({
        onMessage: {
          addListener: (handler) => {
            receive = handler;
          },
        },
        onDisconnect: { addListener() {} },
        disconnect: () => {
          disconnected = true;
        },
      }),
    },
  };
  t.after(() => {
    globalThis.chrome = previousChrome;
  });
  const roleChanges = [];
  const dispose = mountInstructorSignals(document, window, (active) =>
    roleChanges.push(active),
  );
  const host = document.documentElement.children[0];
  const card = host.shadow.children[0];
  const launcher = host.shadow.children[1];
  assert.equal(card.hidden, true);
  launcher.onclick();
  assert.equal(card.hidden, false);
  assert.equal(launcher.attributes["aria-expanded"], "true");
  launcher.onclick();
  assert.equal(card.hidden, true);
  receive({ status: "signed-out", snapshot: null });
  assert.equal(host.style.display, "none");
  receive({
    status: "connected",
    snapshot: {
      counts: { green: 2, yellow: 1, red: 0 },
      connected: 4,
      responded: 3,
    },
  });
  assert.equal(host.style.display, "block");
  assert.equal(roleChanges.at(-1), true);
  const [progress, total] = card.children[1].children;
  assert.equal(progress.value, 3);
  assert.equal(progress.max, 4);
  assert.equal(total.textContent, "3명 응답 · 접속 4명");
  assert.deepEqual(
    card.children.slice(2, 5).map((item) => item.children[2].textContent),
    ["2명", "1명", "0명"],
  );
  const surveys = card.children.at(-2);
  assert.equal(surveys.textContent, "실시간 설문 결과");
  assert.equal(surveys.disabled, false);
  const questions = card.children.at(-1);
  assert.equal(questions.hidden, false);
  assert.match(questions.children[0].textContent, /대기 질문 0개/);
  receive({
    status: "connected",
    snapshot: {
      counts: { green: 2, yellow: 1, red: 0 },
      connected: 4,
      responded: 3,
      questions: [
        {
          id: "question",
          text: "<img onerror=alert(1)>\n질문 본문",
          presentedAt: "2026-12-24T01:00:00Z",
        },
      ],
    },
  });
  assert.equal(questions.hidden, false);
  assert.equal(
    questions.children[0].textContent,
    "대기 질문 1개 · 전체 보기 →",
  );
  assert.equal(
    questions.children[1].textContent,
    "<img onerror=alert(1)>\n질문 본문",
  );
  receive({
    status: "connected",
    snapshot: {
      counts: { green: 2, yellow: 1, red: 0 },
      connected: 4,
      responded: 3,
      questions: [
        { id: "old", text: "이전 질문", presentedAt: "2026-12-24T01:00:00Z" },
        {
          id: "latest",
          text: "최신 질문",
          presentedAt: "2026-12-24T01:01:00Z",
        },
      ],
    },
  });
  assert.equal(questions.children.length, 2);
  assert.equal(
    questions.children[0].textContent,
    "대기 질문 2개 · 전체 보기 →",
  );
  assert.equal(questions.children[1].textContent, "최신 질문");
  receive({ status: "reconnecting", snapshot: null });
  assert.equal(questions.disabled, true);
  assert.equal(card.children[2].children[2].textContent, "—");
  receive({ status: "signed-out", snapshot: null });
  assert.equal(roleChanges.at(-1), false);
  assert.equal(host.style.display, "none");
  dispose();
  assert.equal(disconnected, true);
  assert.equal(host.removed, true);
  const popup = new Element("section");
  const closePanel = mountInstructorPanel(
    document,
    window,
    popup,
    async () => ({ ok: true }),
  );
  receive({
    status: "connected",
    snapshot: {
      counts: { green: 3, yellow: 0, red: 1 },
      connected: 4,
      responded: 4,
    },
  });
  const popupCard = popup.shadow.children[0];
  assert.deepEqual(
    popupCard.children.slice(2, 5).map((item) => item.children[2].textContent),
    ["3명", "0명", "1명"],
  );
  assert.equal(popupCard.children.at(-2).textContent, "실시간 설문 결과");
  closePanel();
  assert.equal(popup.shadow.children.length, 0);
});

test("instructor card buttons show loading state, prevent duplicate clicks, and clear loading on completion or failure", async (t) => {
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attributes = {};
      this.dataset = {};
      this.style = { setProperty() {} };
    }
    append(...children) {
      this.children.push(...children);
    }
    replaceChildren(...children) {
      this.children = children;
    }
    attachShadow() {
      this.shadow = new Element("shadow");
      return this.shadow;
    }
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
    remove() {}
  }
  const document = {
    documentElement: new Element("html"),
    getElementById: () => null,
    createElement: (tag) => new Element(tag),
    createElementNS: (_ns, tag) => new Element(tag),
    addEventListener() {},
    removeEventListener() {},
  };
  const window = {
    CSSStyleSheet: class {
      replaceSync() {}
    },
    setTimeout,
    clearTimeout,
  };
  let receive;
  const previousChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      connect: () => ({
        onMessage: {
          addListener: (handler) => {
            receive = handler;
          },
        },
        onDisconnect: { addListener() {} },
        disconnect() {},
      }),
    },
  };
  t.after(() => {
    globalThis.chrome = previousChrome;
  });
  let resolveMessage;
  let calls = [];
  const popup = new Element("section");
  const closePanel = mountInstructorPanel(document, window, popup, (message) => {
    calls.push(message.type);
    return new Promise((resolve) => {
      resolveMessage = resolve;
    });
  });
  const statePayload = {
    status: "connected",
    snapshot: {
      counts: { green: 1, yellow: 0, red: 0 },
      connected: 1,
      responded: 1,
      questions: [],
    },
  };
  receive(statePayload);
  const card = popup.shadow.children[0];
  const surveys = card.children.at(-2);
  const questions = card.children.at(-1);

  const surveyClick = surveys.onclick();
  assert.equal(surveys.disabled, true);
  assert.equal(surveys.attributes["data-loading"], "true");
  assert.equal(surveys.attributes["aria-busy"], "true");
  // 상태 갱신 중에도 로딩 버튼은 계속 비활성화 유지
  receive(statePayload);
  assert.equal(surveys.disabled, true);
  // 중복 클릭 차단
  await surveys.onclick();
  assert.deepEqual(calls, ["instructor-surveys-open"]);
  resolveMessage({ ok: true });
  await surveyClick;
  assert.equal(surveys.disabled, false);
  assert.equal(surveys.attributes["data-loading"], "false");
  assert.equal(surveys.attributes["aria-busy"], "false");

  const questionClick = questions.onclick();
  assert.equal(questions.disabled, true);
  assert.equal(questions.attributes["data-loading"], "true");
  await questions.onclick();
  assert.deepEqual(calls, ["instructor-surveys-open", "instructor-questions-open"]);
  resolveMessage({ ok: false, error: "열기 실패" });
  await questionClick;
  assert.equal(questions.disabled, false);
  assert.equal(questions.attributes["data-loading"], "false");
  assert.equal(questions.attributes["aria-busy"], "false");
  closePanel();
});
