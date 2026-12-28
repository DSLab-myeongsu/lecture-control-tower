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
  const window = {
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
  );
  const host = document.documentElement.children[0];
  const [panel, actions, backdrop] = host.shadow.children;
  const [quickHelp, launcher] = actions.children;
  assert.equal(quickHelp.hidden, true);
  const frame = panel.children[1];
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
  dispose();
  assert.equal(documentListeners.has("click"), false);
  assert.equal(host.removed, true);
});
