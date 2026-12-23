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
        toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name),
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
  const document = {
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
  const [panel, launcher, backdrop] = host.shadow.children;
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
  const reportQuestions = (questionsExpanded, origin = "chrome-extension://test") =>
    messageListener({ origin, source: frame.contentWindow, data: { questionsExpanded } });
  reportQuestions(true, "https://example.com");
  assert.equal(panel.classes.has("questions-expanded"), false);
  assert.equal(backdrop.hidden, true);
  reportQuestions(true);
  assert.equal(panel.classes.has("questions-expanded"), true);
  assert.equal(backdrop.hidden, true);
  launcher.listeners.click();
  assert.equal(backdrop.hidden, false);
  backdrop.listeners.click();
  assert.deepEqual(sentMessages, [
    { message: { closeModal: true }, origin: "chrome-extension://test" },
  ]);
  panel.children[0].children[1].listeners.click();
  assert.equal(backdrop.hidden, true);
  reportQuestions(false);
  assert.equal(panel.classes.has("questions-expanded"), false);
  assert.equal(backdrop.hidden, true);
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
  dispose();
  assert.equal(host.removed, true);
});
