import test from "node:test";
import assert from "node:assert/strict";
import { mountInstructorSignals } from "../../src/instructorFloating.js";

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
    attachShadow() {
      return (this.shadow = new Element("shadow"));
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
  receive({ status: "reconnecting", snapshot: null });
  assert.equal(card.children[2].children[2].textContent, "—");
  receive({ status: "signed-out", snapshot: null });
  assert.equal(roleChanges.at(-1), false);
  assert.equal(host.style.display, "none");
  dispose();
  assert.equal(disconnected, true);
  assert.equal(host.removed, true);
});
