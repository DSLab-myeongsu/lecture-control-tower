const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const html = readFileSync(
  join(__dirname, "../../src/screenShare/screenShare.html"),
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

test("trickle viewer sends answer without waiting for gathering and relays candidates", async () => {
  const page = makePage();
  const bodies = [];
  const incoming = { candidate: "candidate:remote", sdpMid: "0" };
  const outgoing = { candidate: "candidate:local", sdpMid: "0" };
  const applied = [];
  page.sandbox.RTCPeerConnection = class {
    iceGatheringState = "gathering";
    connectionState = "connecting";
    async setRemoteDescription(description) {
      this.remoteDescription = description;
    }
    addTrack() {}
    async createAnswer() {
      return { type: "answer", sdp: "answer" };
    }
    async setLocalDescription(description) {
      this.localDescription = { toJSON: () => description };
      this.onicecandidate?.({
        candidate: { candidate: outgoing.candidate, toJSON: () => outgoing },
      });
      this.onicecandidate?.({ candidate: null });
    }
    async addIceCandidate(candidate) {
      applied.push(candidate);
    }
    close() {}
  };
  page.sandbox.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (url.endsWith("/start"))
      return {
        ok: true,
        json: async () => ({ iceServers: [{ urls: "stun:test" }] }),
      };
    return {
      ok: true,
      json: async () => ({
        viewers: [
          {
            viewerId: "viewer",
            offer: { type: "offer", sdp: "offer" },
            answered: false,
            trickle: true,
            offerCandidates: [incoming],
            offerIceComplete: true,
          },
        ],
      }),
    };
  };
  page.sandbox.setTimeout = (callback, delay) => {
    assert.equal(delay, 800); // ICE gathering timeout must not be used.
    page.hide();
    callback();
  };
  await page.element("select").onclick();
  await page.element("start").onclick();
  assert.equal(applied[0], incoming);
  assert.equal(applied[1], null);
  assert.equal(
    bodies.find((body) => body.candidateUpdates).candidateUpdates[0]
      .iceComplete,
    true,
  );
  assert.equal(
    bodies.find((body) => body.answers).answers[0].answer.sdp,
    "answer",
  );
  assert.equal(
    bodies.find((body) => body.candidateUpdates).candidateUpdates[0]
      .candidates[0].candidate,
    outgoing.candidate,
  );
  assert.equal(page.stopped(), true);
});

test("a closed local bridge stops browser capture instead of retrying remote signaling", async () => {
  const page = makePage();
  page.sandbox.fetch = async (url) => {
    if (url.endsWith("/start"))
      return {
        ok: true,
        json: async () => ({ iceServers: [{ urls: "stun:test" }] }),
      };
    throw new TypeError("Failed to fetch");
  };
  await page.element("select").onclick();
  await page.element("start").onclick();
  assert.equal(page.stopped(), true);
  assert.equal(page.element("badge").dataset.state, "ended");
});

test("fatal frame upload errors stop relay scheduling while transient errors retry", async () => {
  for (const [status, shouldStop] of [
    [409, true],
    [410, true],
    [502, false],
  ]) {
    const page = makePage();
    let scheduledDelays = [];
    let frameAttempt = 0;
    const preview = page.element("preview");
    preview.videoWidth = 640;
    preview.videoHeight = 360;
    page.sandbox.document.createElement = () => ({
      width: 0,
      height: 0,
      getContext: () => ({ drawImage() {} }),
      toDataURL: () => "data:image/jpeg;base64,/9j/2w==",
    });
    page.sandbox.fetch = async (url) => {
      if (url.endsWith("/start"))
        return {
          ok: true,
          json: async () => ({ iceServers: [{ urls: "stun:test" }] }),
        };
      if (url.endsWith("/frame")) {
        frameAttempt++;
        return {
          ok: false,
          status,
          json: async () => ({ error: "frame failed" }),
        };
      }
      return {
        ok: true,
        json: async () => ({ viewers: [], relayRequested: true }),
      };
    };
    const callbacks = [];
    page.sandbox.setTimeout = (callback, delay) => {
      scheduledDelays.push(delay);
      callbacks.push({ callback, delay });
      return callbacks.length;
    };
    page.sandbox.clearTimeout = () => {};
    await page.element("select").onclick();
    const running = page.element("start").onclick();
    // Wait for signal loop to trigger setRelay(true) and schedule first relay tick (500ms)
    await new Promise((resolve) => setImmediate(resolve));
    const relayTick = callbacks.find((entry) => entry.delay === 500);
    assert.ok(relayTick, "expected initial relay timer");
    scheduledDelays = [];
    await relayTick.callback();
    assert.equal(frameAttempt, 1);
    assert.equal(scheduledDelays.includes(500), !shouldStop);
    page.hide();
    // Drain waiting signal timer so transmit() exits cleanly
    const signalTick = callbacks.find((entry) => entry.delay === 800);
    signalTick?.callback();
    await running;
  }
});
