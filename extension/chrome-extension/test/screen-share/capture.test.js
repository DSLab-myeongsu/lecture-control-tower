import test from "node:test";
import assert from "node:assert/strict";
import { captureActiveTab } from "../../src/capture.js";

test("captures the active tab in the originating Chrome window", async () => {
  const image = "data:image/jpeg;base64,/9j/2Q==";
  const steps = [];
  const chromeApi = {
    tabs: {
      query: async (query) => {
        assert.deepEqual(query, { windowId: 7, active: true });
        return [{ id: 12 }];
      },
      sendMessage: async (tabId, message, options) => {
        assert.equal(tabId, 12);
        assert.equal(message.type, "capture-overlay");
        assert.deepEqual(options, { frameId: 0 });
        steps.push(message.hidden ? "hide" : "restore");
        return true;
      },
      captureVisibleTab: async (windowId, options) => {
        steps.push("capture");
        assert.equal(windowId, 7);
        assert.deepEqual(options, { format: "jpeg", quality: 75 });
        return image;
      },
    },
  };
  assert.equal(
    await captureActiveTab({ tab: { id: 12, windowId: 7 } }, chromeApi),
    image,
  );
  assert.deepEqual(steps, ["hide", "capture", "restore"]);
});

test("restores the floating UI on capture failure and rejects an unconfirmed hide", async () => {
  const steps = [];
  let ready = true;
  const chromeApi = {
    tabs: {
      query: async () => [{ id: 12, url: "https://example.com/" }],
      sendMessage: async (_, { hidden }) => {
        steps.push(hidden ? "hide" : "restore");
        return ready;
      },
      captureVisibleTab: async () => {
        steps.push("capture");
        throw Error("capture failed");
      },
    },
  };
  const sender = { tab: { id: 12, windowId: 7 } };
  await assert.rejects(captureActiveTab(sender, chromeApi), /capture failed/);
  assert.deepEqual(steps, ["hide", "capture", "restore"]);
  steps.length = 0;
  ready = false;
  await assert.rejects(captureActiveTab(sender, chromeApi), /새로고침/);
  assert.deepEqual(steps, ["hide", "restore"]);
});

test("toolbar capture uses the focused Chrome window and rejects tab switching", async () => {
  let queryCount = 0;
  const chromeApi = {
    windows: { getLastFocused: async () => ({ id: 3 }) },
    tabs: {
      query: async ({ windowId }) => {
        assert.equal(windowId, 3);
        return [{ id: ++queryCount }];
      },
      sendMessage: async () => true,
      captureVisibleTab: async () => "data:image/jpeg;base64,/9j/2Q==",
    },
  };
  await assert.rejects(captureActiveTab({}, chromeApi), /활성 탭이 변경/);
});

test("an inactive floating tab is never captured", async () => {
  const chromeApi = {
    tabs: {
      query: async () => [{ id: 2 }],
      captureVisibleTab: async () => assert.fail("inactive tab"),
    },
  };
  await assert.rejects(
    captureActiveTab({ tab: { id: 1, windowId: 7 } }, chromeApi),
    /활성화된 Chrome 탭/,
  );
});

test("automatic help capture excludes privileged browser pages", async () => {
  const chromeApi = {
    tabs: {
      query: async () => [{ id: 12, url: "chrome://settings/" }],
      captureVisibleTab: async () => assert.fail("privileged page"),
    },
  };
  await assert.rejects(
    captureActiveTab({ tab: { id: 12, windowId: 7 } }, chromeApi, {
      webOnly: true,
    }),
    /일반 웹페이지/,
  );
});

test("automatic capture discards images if the active tab navigates", async () => {
  let queries = 0;
  const chromeApi = {
    tabs: {
      query: async () => [{ id: 12, url: "https://example.com/" + ++queries }],
      sendMessage: async () => true,
      captureVisibleTab: async () => "data:image/jpeg;base64,/9j/2Q==",
    },
  };
  await assert.rejects(
    captureActiveTab({ tab: { id: 12, windowId: 7 } }, chromeApi, {
      webOnly: true,
    }),
    /활성 탭이 변경/,
  );
});
