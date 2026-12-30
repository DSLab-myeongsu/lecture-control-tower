import test from "node:test";
import assert from "node:assert/strict";
import {
  createPopupParentChannel,
  floatingPopupUrl,
} from "../../src/floatingMessages.js";

test("embedded popup flushes only its latest state after verified parent acknowledgment", () => {
  const sent = [];
  const parent = {
    postMessage(data, origin) {
      sent.push({ data, origin });
    },
  };
  const origin = "https://dslab-teaching-assistant.com";
  const channel = createPopupParentChannel({
    parent,
    location: {
      // no-referrer로 실제 ancestorOrigin이 가려진 경우에도 부모 Origin을 확인한다.
      ancestorOrigins: ["null"],
      hash: new URL(
        floatingPopupUrl("chrome-extension://test/popup.html", origin),
      ).hash,
    },
  });
  const acknowledge = (source = parent, eventOrigin = origin) =>
    channel.accept({
      source,
      origin: eventOrigin,
      data: { popupReadyAck: true, panelExpanded: true },
    });

  channel.send({ connectionStatus: "미접속" });
  channel.send({ connectionStatus: "현장 1번" });
  channel.send({ modalDrag: { dx: 3, dy: 5 } });
  assert.deepEqual(sent, []);
  assert.equal(acknowledge(), false);
  channel.announce();
  assert.deepEqual(sent, [
    { data: { popupReady: true, restored: false }, origin },
  ]);
  assert.equal(acknowledge({}, origin), false);
  assert.equal(acknowledge(parent, "https://other.example"), false);
  assert.equal(
    channel.accept({ source: parent, origin, data: { showHelp: true } }),
    false,
  );
  assert.equal(acknowledge(), true);
  assert.deepEqual(sent.at(-1), {
    data: { connectionStatus: "현장 1번" },
    origin,
  });
  channel.send({ helpExpanded: true });
  assert.deepEqual(sent.at(-1), { data: { helpExpanded: true }, origin });

  channel.close();
  assert.deepEqual(sent.at(-1), { data: { popupReady: false }, origin });
  assert.equal(acknowledge(), false);
  channel.announce(true);
  assert.deepEqual(sent.at(-1), {
    data: { popupReady: true, restored: true },
    origin,
  });
});

test("standalone or opaque-origin popup does not initiate a parent channel", () => {
  const window = {
    location: { ancestorOrigins: [] },
    postMessage() {
      assert.fail("standalone popup must not send parent messages");
    },
  };
  window.parent = window;
  const standalone = createPopupParentChannel(window);
  assert.equal(standalone.embedded, false);
  standalone.announce();
  standalone.send({ connectionStatus: "미접속" });
  standalone.close();
  const opaque = createPopupParentChannel({
    parent: window,
    location: { ancestorOrigins: ["null"] },
  });
  assert.equal(opaque.embedded, false);
  opaque.announce();
});

test("explicit parent origin must not conflict with a visible ancestor origin", () => {
  const parent = {};
  for (const [ancestorOrigins, hash] of [
    [["https://example.com"], "#parentOrigin=https%3A%2F%2Fother.example"],
    [["null"], "#parentOrigin=javascript%3Aalert%281%29"],
  ]) {
    assert.equal(
      createPopupParentChannel({
        parent,
        location: { ancestorOrigins, hash },
      }).embedded,
      false,
    );
  }
});
