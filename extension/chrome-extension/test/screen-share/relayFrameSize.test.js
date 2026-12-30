import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function extractCaptureHelper(source, streamVarName) {
  const start = source.indexOf("const MAX_RELAY_FRAME_BASE64 = ");
  assert.ok(start >= 0, "MAX_RELAY_FRAME_BASE64 should exist");
  const fnStart = source.indexOf("function captureJpegBase64()", start);
  assert.ok(fnStart >= 0, "captureJpegBase64 should exist");
  const braceStart = source.indexOf("{", fnStart);
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert.ok(end > braceStart, "captureJpegBase64 closing brace should exist");
  return source.slice(start, end).replaceAll(streamVarName, "activeStream");
}

function loadCaptureFunction(filePath, streamVarName, encode) {
  const source = readFileSync(new URL(filePath, import.meta.url), "utf8");
  const code = extractCaptureHelper(source, streamVarName);
  const attempts = [];
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage() {} }),
    toDataURL(_mime, quality) {
      attempts.push({ width: canvas.width, height: canvas.height, quality });
      return "data:image/jpeg;base64," + encode(canvas.width, quality);
    },
  };
  const context = {
    activeStream: {},
    preview: { videoWidth: 1920, videoHeight: 1080 },
    relayCanvas: null,
    document: { createElement: () => canvas },
  };
  runInNewContext(code, context);
  return { captureJpegBase64: context.captureJpegBase64, attempts };
}

for (const [label, relativePath, streamVar] of [
  ["chrome share.js", "../../src/share.js", "stream"],
  [
    "vscode screenShare.html",
    "../../../vscode-extension/src/screenShare/screenShare.html",
    "captureStream",
  ],
]) {
  test(`${label} downscales relay JPEG when exceeding base64 limit`, () => {
    const { captureJpegBase64, attempts } = loadCaptureFunction(
      relativePath,
      streamVar,
      (width) => (width > 960 ? "A".repeat(1_200_001) : "B".repeat(50_000)),
    );
    const result = captureJpegBase64();
    assert.equal(result.length, 50_000);
    assert.deepEqual(
      attempts.map((a) => [a.width, a.quality]),
      [
        [1280, 0.6],
        [960, 0.55],
      ],
    );
  });

  test(`${label} returns null when all relay JPEG fallback sizes exceed limit`, () => {
    const { captureJpegBase64, attempts } = loadCaptureFunction(
      relativePath,
      streamVar,
      () => "A".repeat(1_200_001),
    );
    assert.equal(captureJpegBase64(), null);
    assert.deepEqual(
      attempts.map((a) => [a.width, a.quality]),
      [
        [1280, 0.6],
        [960, 0.55],
        [640, 0.5],
      ],
    );
  });
}

test("Chrome refreshes unchanged relay frames before server expiry", async () => {
  const source = readFileSync(
    new URL("../../src/share.js", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("function scheduleRelay()");
  const end = source.indexOf("function setRelay(", start);
  let callback;
  let now = 1000;
  let sent = 0;
  const context = {
    relayActive: true,
    finished: false,
    relayTimer: null,
    relayInFlight: false,
    lastRelayFrame: null,
    lastRelayFrameAt: 0,
    captureJpegBase64: () => "same-jpeg",
    call: async () => {
      sent++;
    },
    Date: { now: () => now },
    setTimeout: (fn) => {
      callback = fn;
      return 1;
    },
  };
  runInNewContext(source.slice(start, end), context);
  context.scheduleRelay();
  await callback();
  assert.equal(sent, 1);
  now = 5999;
  await callback();
  assert.equal(sent, 1);
  now = 6000;
  await callback();
  assert.equal(sent, 2);
});
