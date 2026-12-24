import { mountInstructorSignals } from "../src/instructorFloating.js";
import { mountFloatingPanel } from "../src/floating.js";

const dispose = mountFloatingPanel(
  document,
  window,
  chrome.runtime.getURL("popup.html"),
  chrome.runtime.getURL("assistant.webp"),
  (cancel, id) => chrome.runtime.sendMessage({ type: "floating-help", cancel, id }),
);

const disposeInstructor = mountInstructorSignals(document, window, (active) =>
  dispose.setVisible(!active),
);

// 확장 프로그램 갱신으로 이전 실행 컨텍스트가 무효화되면 UI를 제거한다.
const invalidationTimer = window.setInterval(() => {
  if (chrome.runtime?.id) return;
  window.clearInterval(invalidationTimer);
  disposeInstructor();
  dispose();
}, 1000);
