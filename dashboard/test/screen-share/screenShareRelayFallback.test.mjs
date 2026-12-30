import { test } from "node:test";
import assert from "node:assert/strict";
import { createScreenPlaybackHealth } from "../../src/features/seating/utils/screenPlaybackHealth.ts";

function fixture() {
  const stream = {};
  let totalVideoFrames = 0;
  let droppedVideoFrames = 0;
  const video = {
    srcObject: stream,
    paused: false,
    readyState: 2,
    videoWidth: 1280,
    videoHeight: 720,
    getVideoPlaybackQuality: () => ({ totalVideoFrames, droppedVideoFrames }),
  };
  return {
    health: createScreenPlaybackHealth(),
    stream,
    video,
    receiveFrame(count = 1, dropped = 0) {
      totalVideoFrames += count;
      droppedVideoFrames += dropped;
    },
  };
}

test("a connected peer with a track but no displayed video remains in relay mode", () => {
  const { health, stream, video, receiveFrame } = fixture();
  assert.equal(health.check(video, stream, 1000), false);
  receiveFrame(1, 1);
  assert.equal(health.check(video, stream, 2000), false);
  receiveFrame();
  assert.equal(health.check(video, stream, 3000), true);
});

test("stalled playback requires relay and fresh video restores direct sharing", () => {
  const { health, stream, video, receiveFrame } = fixture();
  receiveFrame();
  assert.equal(health.check(video, stream, 1000), true);
  assert.equal(health.check(video, stream, 15999), true);
  assert.equal(health.check(video, stream, 16000), false);
  receiveFrame();
  assert.equal(health.check(video, stream, 17000), true);
  video.paused = true;
  assert.equal(health.check(video, stream, 18000), false);
});

test("a different stream or unavailable video cannot be reported as playing", () => {
  const { health, stream, video, receiveFrame } = fixture();
  receiveFrame();
  assert.equal(health.check(video, {}, 1000), false);
  video.readyState = 1;
  assert.equal(health.check(video, stream, 2000), false);
  video.readyState = 2;
  assert.equal(health.check(video, stream, 3000), true);
  health.reset();
  assert.equal(health.check(null, stream, 4000), false);
});
