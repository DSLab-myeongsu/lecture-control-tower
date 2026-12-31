import test from "node:test";
import assert from "node:assert/strict";
import { mountFloatingPanel } from "../../src/floating.js";

test("mascot opens and collapses an existing iframe without recreating it", () => {
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attributes = {};
      this.listeners = {};
      this.style = {};
      this.classes = new Set();
      this.classList = {
        toggle: (name, enabled) =>
          enabled ? this.classes.add(name) : this.classes.delete(name),
      };
    }
    append(...children) {
      this.children.push(...children);
    }
    attachShadow() {
      this.shadow = new Element("shadow");
      return this.shadow;
    }
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
    addEventListener(name, listener) {
      this.listeners[name] = listener;
    }
    removeEventListener(name, listener) {
      assert.equal(this.listeners[name], listener);
      delete this.listeners[name];
    }
    focus() {
      this.focused = true;
    }
    remove() {
      this.removed = true;
    }
  }
  const documentListeners = new Map();
  const document = {
    addEventListener(type, handler, capture) {
      assert.equal(capture, true);
      documentListeners.set(type, handler);
    },
    removeEventListener(type, handler, capture) {
      assert.equal(capture, true);
      assert.equal(documentListeners.get(type), handler);
      documentListeners.delete(type);
    },
    documentElement: new Element("html"),
    getElementById: () => null,
    createElement: (tag) => new Element(tag),
  };
  let messageListener;
  let captureListener;
  const frames = [];
  let onTimeout;
  const runtime = {
    id: "test",
    onMessage: {
      addListener(handler) {
        captureListener = handler;
      },
      removeListener(handler) {
        assert.equal(handler, captureListener);
        captureListener = undefined;
      },
    },
  };
  const window = {
    requestAnimationFrame: (callback) => frames.push(callback),
    setTimeout(callback) {
      onTimeout = callback;
      return 1;
    },
    clearTimeout() {
      onTimeout = undefined;
    },
    location: { origin: "https://example.com" },
    CSSStyleSheet: class {
      replaceSync() {}
    },
    addEventListener(type, handler) {
      if (type === "message") messageListener = handler;
    },
    removeEventListener() {},
  };
  const dispose = mountFloatingPanel(
    document,
    window,
    "chrome-extension://test/popup.html",
    "assistant.webp",
    undefined,
    runtime,
  );
  const host = document.documentElement.children[0];
  host.style.setProperty = (name, value) => {
    host.style[name] = value;
  };
  host.style.removeProperty = (name) => {
    delete host.style[name];
  };
  const [panel, actions, backdrop] = host.shadow.children;
  const [quickHelp, launcher] = actions.children;
  assert.equal(quickHelp.hidden, true);
  const frame = panel.children[1];
  assert.equal(frame.referrerPolicy, "no-referrer");
  assert.equal(
    new URLSearchParams(new URL(frame.src).hash.slice(1)).get("parentOrigin"),
    "https://example.com",
  );
  const sentMessages = [];
  frame.contentWindow = {
    postMessage(message, origin) {
      sentMessages.push({ message, origin });
    },
  };
  const status = panel.children[0].children[2];
  const report = (connectionStatus) =>
    messageListener({
      origin: "chrome-extension://test",
      source: frame.contentWindow,
      data: { connectionStatus },
    });
  const reportQuestions = (
    questionsExpanded,
    origin = "chrome-extension://test",
  ) =>
    messageListener({
      origin,
      source: frame.contentWindow,
      data: { questionsExpanded },
    });
  const reportReady = (
    origin = "chrome-extension://test",
    source = frame.contentWindow,
  ) => messageListener({ origin, source, data: { popupReady: true } });
  // 초기 iframe의 부모 문서 Origin 및 잘못된 발신 Window는 준비 신호로 인정하지 않는다.
  launcher.listeners.click();
  launcher.listeners.click();
  assert.equal(sentMessages.length, 0);
  reportReady("https://example.com");
  reportReady("chrome-extension://test", {});
  reportQuestions(true);
  assert.equal(panel.classes.has("questions-expanded"), false);
  assert.equal(sentMessages.length, 0);
  reportReady();
  assert.equal(
    sentMessages.length,
    0,
    "load 이전의 준비 신호도 전송하지 않는다",
  );
  frame.listeners.load();
  assert.deepEqual(sentMessages.pop(), {
    message: { popupReadyAck: true, panelExpanded: false },
    origin: "chrome-extension://test",
  });
  reportQuestions(true, "https://example.com");
  assert.equal(panel.classes.has("questions-expanded"), false);
  assert.equal(backdrop.hidden, true);
  reportQuestions(true);
  assert.equal(panel.classes.has("questions-expanded"), true);
  assert.equal(backdrop.hidden, true);
  launcher.listeners.click();
  assert.equal(backdrop.hidden, false);
  backdrop.listeners.click();
  assert.equal(panel.hidden, true);
  assert.deepEqual(sentMessages, [
    { message: { panelExpanded: true }, origin: "chrome-extension://test" },
    { message: { closeModal: true }, origin: "chrome-extension://test" },
    { message: { panelExpanded: false }, origin: "chrome-extension://test" },
  ]);
  panel.children[0].children[1].listeners.click();
  assert.equal(backdrop.hidden, true);
  reportQuestions(false);
  assert.equal(panel.classes.has("questions-expanded"), false);
  assert.equal(backdrop.hidden, true);
  messageListener({
    origin: "chrome-extension://test",
    source: frame.contentWindow,
    data: { quickHelp: { available: true, captureAllowed: false } },
  });
  assert.equal(quickHelp.hidden, false);
  assert.match(quickHelp.children[1].textContent, /동의/);
  quickHelp.listeners.click({ isTrusted: false });
  assert.equal(panel.hidden, true);
  quickHelp.listeners.click({ isTrusted: true });
  // 미동의 상태에서는 플로팅 창을 먼저 띄우지 않고 iframe 응답 후 바로 모달로 연다.
  assert.equal(panel.hidden, true);
  assert.equal(backdrop.hidden, true);
  assert.deepEqual(sentMessages.at(-1).message, { showHelp: true });
  const reportHelp = (origin, helpExpanded = true) =>
    messageListener({
      origin,
      source: frame.contentWindow,
      data: { helpExpanded },
    });
  reportHelp("https://example.com");
  assert.equal(panel.hidden, true);
  assert.equal(panel.classes.has("help-expanded"), false);
  reportHelp("chrome-extension://test");
  assert.equal(panel.hidden, false);
  assert.equal(panel.classes.has("help-expanded"), true);
  assert.equal(backdrop.hidden, false);
  assert.deepEqual(sentMessages.at(-1).message, { focusHelp: true });
  const responses = [];
  const capture = (hidden) =>
    captureListener(
      { type: "capture-overlay", hidden },
      { id: runtime.id },
      (ready) => responses.push(ready),
    );
  assert.equal(capture(true), true);
  assert.equal(host.style.opacity, "0");
  frames.shift()();
  assert.deepEqual(responses, []);
  frames.shift()();
  assert.deepEqual(responses, [true]);
  capture(false);
  assert.equal(host.style.opacity, undefined);
  assert.equal(panel.hidden, false);
  assert.equal(backdrop.hidden, false);
  assert.equal(panel.children[1], frame);
  capture(true);
  onTimeout();
  assert.equal(host.style.opacity, undefined);
  assert.equal(responses.at(-1), false);
  frames.shift()();
  frames.shift()();
  assert.equal(responses.at(-1), false);
  panel.children[0].children[1].listeners.click();
  assert.equal(panel.hidden, true);
  assert.equal(panel.classes.has("help-expanded"), false);
  assert.equal(backdrop.hidden, true);
  assert.deepEqual(sentMessages.at(-1).message, { closeHelp: true });
  // 패널이 닫힌 상태에서 요청 없는 helpExpanded는 무시하고 닫기를 알린다.
  reportHelp("chrome-extension://test", true);
  assert.equal(panel.hidden, true);
  assert.equal(panel.classes.has("help-expanded"), false);
  assert.deepEqual(sentMessages.at(-1).message, { closeHelp: true });
  // 빠른 호출 중 이미 동의된 상태 등으로 helpExpanded: false가 돌아오면 일반 패널을 연다.
  quickHelp.listeners.click({ isTrusted: true });
  assert.equal(panel.hidden, true);
  reportHelp("chrome-extension://test", false);
  assert.equal(panel.hidden, false);
  assert.equal(panel.classes.has("help-expanded"), false);
  assert.equal(backdrop.hidden, true);
  panel.children[0].children[1].listeners.click();
  assert.equal(panel.hidden, true);
  messageListener({
    origin: "chrome-extension://test",
    source: frame.contentWindow,
    data: { quickHelp: { available: false } },
  });
  assert.equal(quickHelp.hidden, true);
  report("온라인 1번");
  assert.equal(status.attributes["data-connected"], "true");
  report("온라인 1번 · 확인 중");
  assert.equal(status.textContent, "온라인 1번 · 확인 중");
  assert.equal(status.attributes["data-connected"], "false");
  report("접속 확인 대기 중");
  assert.equal(status.textContent, "접속 확인 대기 중");
  assert.equal(status.attributes["data-connected"], "false");
  report("연결 해제 대기 중");
  assert.equal(status.textContent, "연결 해제 대기 중");
  assert.equal(status.attributes["data-connected"], "false");
  report("미접속");
  assert.equal(status.textContent, "미접속");
  assert.equal(panel.hidden, true);
  assert.match(
    host.style.cssText,
    /right:16px!important;bottom:16px!important/,
  );
  assert.equal(panel.children[0].children[0].listeners.pointerdown, undefined);
  assert.equal(launcher.children[0].draggable, false);
  assert.equal(launcher.children[0].src, "assistant.webp");
  launcher.listeners.click();
  assert.equal(launcher.attributes["aria-expanded"], "true");
  assert.equal(panel.hidden, false);
  panel.children[0].children[1].listeners.click();
  assert.equal(panel.hidden, true);
  assert.equal(launcher.focused, true);
  launcher.listeners.click();
  assert.equal(panel.children[1], frame);
  const outsideClick = documentListeners.get("click");
  outsideClick({ composedPath: () => [host, document] });
  assert.equal(panel.hidden, false);
  outsideClick({ composedPath: () => [document.documentElement, document] });
  assert.equal(panel.hidden, true);
  assert.equal(launcher.attributes["aria-expanded"], "false");
  launcher.listeners.click();
  assert.equal(panel.children[1], frame);
  // iframe이 탐색을 다시 시작하면 메시지 전송을 중지하고 마지막 표시 상태를 복구한다.
  frame.listeners.load();
  sentMessages.length = 0;
  launcher.listeners.click();
  launcher.listeners.click();
  reportReady("https://example.com");
  assert.equal(sentMessages.length, 0);
  reportReady();
  assert.deepEqual(sentMessages, [
    {
      message: { popupReadyAck: true, panelExpanded: true },
      origin: "chrome-extension://test",
    },
  ]);
  dispose();
  assert.equal(captureListener, undefined);
  assert.equal(frame.listeners.load, undefined);
  assert.equal(documentListeners.has("click"), false);
  assert.equal(host.removed, true);
});

test("quick help button shows loading state, prevents duplicate clicks, and clears loading on completion or failure", async () => {
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attributes = {};
      this.listeners = {};
      this.style = { setProperty() {} };
      this.classes = new Set();
      this.classList = {
        toggle: (name, enabled) =>
          enabled ? this.classes.add(name) : this.classes.delete(name),
      };
    }
    append(...children) {
      this.children.push(...children);
    }
    attachShadow() {
      this.shadow = new Element("shadow");
      return this.shadow;
    }
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
    addEventListener(name, listener) {
      this.listeners[name] = listener;
    }
    removeEventListener(name) {
      delete this.listeners[name];
    }
    focus() {}
    remove() {}
  }
  const document = {
    addEventListener() {},
    removeEventListener() {},
    documentElement: new Element("html"),
    getElementById: () => null,
    createElement: (tag) => new Element(tag),
  };
  let messageListener;
  const window = {
    location: { origin: "https://example.com" },
    CSSStyleSheet: class {
      replaceSync() {}
    },
    addEventListener(type, handler) {
      if (type === "message") messageListener = handler;
    },
    removeEventListener() {},
  };
  let resolveHelp;
  let calls = 0;
  let failNext = false;
  const dispose = mountFloatingPanel(
    document,
    window,
    "chrome-extension://test/popup.html",
    "assistant.webp",
    () => {
      calls++;
      return new Promise((resolve, reject) => {
        resolveHelp = failNext ? reject : resolve;
      });
    },
  );
  const host = document.documentElement.children[0];
  const [panel, actions] = host.shadow.children;
  const [quickHelp] = actions.children;
  const frame = panel.children[1];
  frame.contentWindow = { postMessage() {} };
  messageListener({
    origin: "chrome-extension://test",
    source: frame.contentWindow,
    data: { popupReady: true },
  });
  frame.listeners.load();
  messageListener({
    origin: "chrome-extension://test",
    source: frame.contentWindow,
    data: {
      quickHelp: {
        available: true,
        active: false,
        captureAllowed: true,
        serverUrl: "https://dslab-teaching-assistant.com",
      },
    },
  });

  const firstClick = quickHelp.listeners.click({ isTrusted: true });
  assert.equal(quickHelp.disabled, true);
  assert.equal(quickHelp.attributes["data-loading"], "true");
  assert.equal(quickHelp.attributes["aria-busy"], "true");
  // 진행 중 중복 클릭 차단
  await quickHelp.listeners.click({ isTrusted: true });
  assert.equal(calls, 1);

  resolveHelp({
    ok: true,
    result: { state: { activeHelpRequestId: "req-1" } },
  });
  await firstClick;
  assert.equal(quickHelp.disabled, false);
  assert.equal(quickHelp.attributes["data-loading"], "false");
  assert.equal(quickHelp.attributes["aria-busy"], "false");

  // 실패 시에도 로딩 해제
  failNext = true;
  const failedClick = quickHelp.listeners.click({ isTrusted: true });
  assert.equal(quickHelp.disabled, true);
  assert.equal(quickHelp.attributes["data-loading"], "true");
  resolveHelp(new Error("network failed"));
  await failedClick;
  assert.equal(quickHelp.disabled, false);
  assert.equal(quickHelp.attributes["data-loading"], "false");
  assert.equal(quickHelp.attributes["aria-busy"], "false");
  dispose();
});

test("capture permission guidance renders at webpage top-right and hides automatically on completion or reset", () => {
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attributes = {};
      this.listeners = {};
      this.style = { setProperty() {} };
      this.classes = new Set();
      this.classList = {
        toggle: (name, enabled) =>
          enabled ? this.classes.add(name) : this.classes.delete(name),
      };
    }
    append(...children) {
      this.children.push(...children);
    }
    attachShadow() {
      this.shadow = new Element("shadow");
      return this.shadow;
    }
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
    addEventListener(name, listener) {
      this.listeners[name] = listener;
    }
    removeEventListener(name) {
      delete this.listeners[name];
    }
    focus() {}
    remove() {}
  }
  const document = {
    addEventListener() {},
    removeEventListener() {},
    documentElement: new Element("html"),
    getElementById: () => null,
    createElement: (tag) => new Element(tag),
  };
  let messageListener;
  let adoptedCss = "";
  const window = {
    location: { origin: "https://example.com" },
    CSSStyleSheet: class {
      replaceSync(css) {
        adoptedCss = css;
      }
    },
    addEventListener(type, handler) {
      if (type === "message") messageListener = handler;
    },
    removeEventListener() {},
  };
  const dispose = mountFloatingPanel(
    document,
    window,
    "chrome-extension://test/popup.html",
    "assistant.webp",
  );
  const host = document.documentElement.children[0];
  const [panel, actions, backdrop, permissionNotice] = host.shadow.children;
  const frame = panel.children[1];
  frame.contentWindow = { postMessage() {} };
  assert.equal(permissionNotice.hidden, true);
  const noticeStyle = adoptedCss.match(/\.permission-notice\s*\{([^}]*)\}/)[1];
  const backdropStyle = adoptedCss.match(/\.backdrop\s*\{([^}]*)\}/)[1];
  assert.match(noticeStyle, /position:fixed;\s*top:12px;\s*right:16px;/);
  assert.ok(
    Number(noticeStyle.match(/z-index:(\d+)/)[1]) >
      Number(backdropStyle.match(/z-index:(\d+)/)[1]),
  );
  assert.match(noticeStyle, /background:#fff;/);
  assert.match(noticeStyle, /font:500 15px\/1\.65/);
  assert.match(noticeStyle, /color:#172135;/);
  assert.match(
    adoptedCss,
    /\.permission-notice p:first-child\s*\{[^}]*font-weight:750;/,
  );
  assert.doesNotMatch(
    adoptedCss.match(/\.permission-notice p \+ p\s*\{([^}]*)\}/)[1],
    /color:/,
  );
  assert.equal(
    permissionNotice.children[0].textContent,
    "Chrome 화면 캡처 추가 권한 안내",
  );
  assert.equal(
    permissionNotice.children[1].textContent,
    "현재 탭 화면 캡처에 필요한 선택 권한입니다. Chrome 권한 창에서 거부해도 화면 캡처 외 모든 기능을 이용할 수 있습니다.",
  );
  messageListener({
    origin: "chrome-extension://test",
    source: frame.contentWindow,
    data: { popupReady: true },
  });
  frame.listeners.load();

  // 외부 오리진 메시지는 무시한다.
  messageListener({
    origin: "https://example.com",
    source: frame.contentWindow,
    data: { capturePermissionNotice: true },
  });
  assert.equal(permissionNotice.hidden, true);

  // 모달 배경막이 표시되는 경우에도 권한 안내는 별도 상위 레이어에 유지한다.
  actions.children[1].listeners.click();
  messageListener({
    origin: "chrome-extension://test",
    source: frame.contentWindow,
    data: { helpExpanded: true },
  });
  assert.equal(backdrop.hidden, false);

  // 권한 요청 시작 시 표시되고 승인·거부 완료 시 자동 제거된다.
  messageListener({
    origin: "chrome-extension://test",
    source: frame.contentWindow,
    data: { capturePermissionNotice: true },
  });
  assert.equal(permissionNotice.hidden, false);
  assert.equal(backdrop.hidden, false);
  messageListener({
    origin: "chrome-extension://test",
    source: frame.contentWindow,
    data: { capturePermissionNotice: false },
  });
  assert.equal(permissionNotice.hidden, true);

  // iframe이 초기화되거나 숨겨져도 안내 UI가 남지 않는다.
  messageListener({
    origin: "chrome-extension://test",
    source: frame.contentWindow,
    data: { capturePermissionNotice: true },
  });
  assert.equal(permissionNotice.hidden, false);
  frame.listeners.load();
  assert.equal(permissionNotice.hidden, true);
  dispose();
});
