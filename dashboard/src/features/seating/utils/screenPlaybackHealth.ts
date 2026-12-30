const FRAME_TIMEOUT_MS = 15000;

// 연결 상태나 track 이벤트가 아니라 실제 재생 가능한 영상 프레임을 확인한다.
export function createScreenPlaybackHealth() {
  let lastFrameAt: number | null = null;
  let previousFrameCount = 0;

  return {
    reset() {
      lastFrameAt = null;
      previousFrameCount = 0;
    },
    check(
      video: HTMLVideoElement | null,
      expectedStream: MediaStream | null,
      now = Date.now(),
    ) {
      if (
        !video ||
        !expectedStream ||
        video.srcObject !== expectedStream ||
        video.paused ||
        video.readyState < 2 ||
        video.videoWidth === 0 ||
        video.videoHeight === 0
      ) {
        return false;
      }
      const quality = video.getVideoPlaybackQuality();
      const frameCount = quality.totalVideoFrames - quality.droppedVideoFrames;
      if (frameCount < previousFrameCount) lastFrameAt = null;
      if (frameCount > previousFrameCount) lastFrameAt = now;
      previousFrameCount = frameCount;
      return lastFrameAt !== null && now - lastFrameAt < FRAME_TIMEOUT_MS;
    },
  };
}
