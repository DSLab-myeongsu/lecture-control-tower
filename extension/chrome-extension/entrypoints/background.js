import { initializeBackground } from "../src/background.js";

const background = initializeBackground();

// 동일 설치 경로의 번들이 변경될 때만 서비스 워커를 재시작한다.
const alarmName = "lct-build-reload";
const buildId = "LCT_BUILD_ID_PLACEHOLDER";
async function checkBuild() {
  try {
    const response = await fetch(chrome.runtime.getURL("build-id.json"), {
      cache: "no-store",
    });
    if (!response.ok) return;
    const { id } = await response.json();
    if (typeof id !== "string") return;
    if (buildId !== id) chrome.runtime.reload();
  } catch {
    // 빌드 파일 교체 중이라면 다음 알람에서 다시 확인한다.
  }
}
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === alarmName) void checkBuild();
});
async function configureBuildReload() {
  try {
    const info = await chrome.management?.getSelf?.();
    if (info?.installType !== "development") {
      await chrome.alarms.clear(alarmName);
      return;
    }
  } catch {
    return;
  }
  // 개발자는 서비스 워커 검사 콘솔에서만 환경을 전환한다.
  globalThis.lctSetEnvironment = background.selectEnvironment;
  await chrome.alarms.create(alarmName, { periodInMinutes: 0.5 });
  await checkBuild();
}
void configureBuildReload();
