import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const html = readFileSync(
  new URL(
    "../../student-extension/src/screenShare/screenShare.html",
    import.meta.url,
  ),
  "utf8",
);
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function makePage() {
  const elements = new Map();
  const requests = [];
  let captureStopped = false;
  let pageHidden;
  const captureTrack = {
    contentHint: "",
    stop() {
      captureStopped = true;
    },
  };
  const captureStream = {
    getTracks: () => [captureTrack],
    getVideoTracks: () => [captureTrack],
  };
  function element(id) {
    if (!elements.has(id))
      elements.set(id, {
        dataset: {},
        classList: { toggle() {} },
        play: async () => {},
      });
    return elements.get(id);
  }
  const sandbox = {
    document: { getElementById: element },
    window: {
      addEventListener(event, callback) {
        if (event === "pagehide") pageHidden = callback;
      },
    },
    navigator: {
      mediaDevices: { getDisplayMedia: async () => captureStream },
      sendBeacon() {
        requests.push("beacon-stop");
      },
    },
    location: { pathname: "/session" },
    AbortSignal,
    fetch: async (url) => {
      requests.push(url.split("/").at(-1));
      return { ok: true, json: async () => ({ viewers: [] }) };
    },
  };
  runInNewContext(script, sandbox);
  return {
    element,
    requests,
    captureTrack,
    sandbox,
    stopped: () => captureStopped,
    hide: () => pageHidden(),
  };
}

test("capture selection displays local preview without starting server transmission", async () => {
  const page = makePage();
  await page.element("select").onclick();
  assert.equal(page.element("badge").dataset.state, "preview");
  assert.equal(page.element("start").hidden, false);
  assert.equal(page.captureTrack.contentHint, "text");
  assert.deepEqual(page.requests, []);
  page.element("cancel").onclick();
  assert.equal(page.stopped(), true);
  assert.equal(page.element("badge").dataset.state, "ended");
  assert.deepEqual(page.requests, ["stop"]);
});

test("browser permission cancellation allows the student to retry", async () => {
  const page = makePage();
  page.sandbox.navigator.mediaDevices.getDisplayMedia = async () => {
    const error = new Error("denied");
    error.name = "NotAllowedError";
    throw error;
  };
  await page.element("select").onclick();
  assert.equal(page.element("badge").dataset.state, "idle");
  assert.equal(page.element("select").disabled, false);
  assert.deepEqual(page.requests, []);
});

test("closing the preview releases local tracks and notifies the server", async () => {
  const page = makePage();
  await page.element("select").onclick();
  page.hide();
  assert.equal(page.stopped(), true);
  assert.deepEqual(page.requests, ["beacon-stop"]);
});

test("capture requests arriving after cancellation release the late stream", async () => {
  const page = makePage();
  let resolveCapture;
  const lateStream = {
    getTracks: () => [page.captureTrack],
    getVideoTracks: () => [page.captureTrack],
  };
  page.sandbox.navigator.mediaDevices.getDisplayMedia = () =>
    new Promise((resolve) => {
      resolveCapture = resolve;
    });
  const pending = page.element("select").onclick();
  page.element("cancel").onclick();
  resolveCapture(lateStream);
  await pending;
  assert.equal(page.stopped(), true);
  assert.equal(page.element("badge").dataset.state, "ended");
  assert.deepEqual(page.requests, ["stop"]);
});
