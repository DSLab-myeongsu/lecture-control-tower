import { mountInstructorSignals } from "../src/instructorFloating.js";
import { mountFloatingPanel } from "../src/floating.js";

const dispose = mountFloatingPanel(
  document,
  window,
  chrome.runtime.getURL("popup.html"),
  chrome.runtime.getURL("assistant.webp"),
  (cancel, id, serverUrl) =>
    chrome.runtime.sendMessage({
      type: "floating-help",
      cancel,
      id,
      serverUrl,
    }),
  chrome.runtime,
);

const disposeInstructor = mountInstructorSignals(document, window, (active) =>
  dispose.setVisible(!active),
);

// 확장 프로그램 갱신으로 이전 실행 컨텍스트가 무효화되면 UI를 제거한다.
let invalidationTimer = null;
function stopInvalidationTimer() {
  if (invalidationTimer === null) return;
  window.clearInterval(invalidationTimer);
  invalidationTimer = null;
}
function cleanupInvalidationWatch() {
  stopInvalidationTimer();
  document.removeEventListener("visibilitychange", onVisibilityChange);
  window.removeEventListener("focus", checkExtensionContext);
  window.removeEventListener("pagehide", cleanupInvalidationWatch);
}
function checkExtensionContext() {
  if (chrome.runtime?.id) return;
  cleanupInvalidationWatch();
  disposeInstructor();
  dispose();
}
function onVisibilityChange() {
  if (document.hidden) {
    stopInvalidationTimer();
    return;
  }
  checkExtensionContext();
  if (chrome.runtime?.id && invalidationTimer === null) {
    invalidationTimer = window.setInterval(checkExtensionContext, 5000);
  }
}
document.addEventListener("visibilitychange", onVisibilityChange);
window.addEventListener("focus", checkExtensionContext);
window.addEventListener("pagehide", cleanupInvalidationWatch);
if (!document.hidden) {
  invalidationTimer = window.setInterval(checkExtensionContext, 5000);
}
