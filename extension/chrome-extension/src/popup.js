import { hostPermission } from "./protocol.js";
import { STUDENT_SERVER_URL } from "./server-config.js";
if (window.parent !== window) document.body.classList.add("embedded");
const element = (id) => document.getElementById(id);
let busy = false;
let refreshInProgress = false;
let actionRevision = 0;
let captureInProgress = false;
let activeHelpId = null;
let connected = false;
let previousConnectionText;
let questionsSignature = null;
let previouslyLinked = false;
let capturedImage;
let messageSource;

function showMessage(message, source = "action") {
  element("message").textContent = message;
  messageSource = message ? source : undefined;
}
function clearCapture() {
  capturedImage = undefined;
  element("text").required = true;
  element("capture-preview").removeAttribute("src");
  element("capture-preview").hidden = true;
  element("remove-capture").hidden = true;
}
function render(data) {
  connected = data.connected;
  const disconnectPending = data.disconnectPending === true;
  element("join").hidden = connected || disconnectPending;
  const statePending = connected && !data.state;
  element("survey").hidden = !connected || statePending || !data.surveyPending;
  element("connected").hidden =
    !connected || statePending || Boolean(data.surveyPending);
  element("connection-actions").hidden =
    !disconnectPending &&
    (!connected || (!statePending && Boolean(data.surveyPending)));
  element("disconnect").textContent = disconnectPending
    ? "연결 해제 재시도"
    : "연결 해제";
  const connectionText = disconnectPending
    ? "연결 해제 대기 중"
    : connected
      ? `${data.online ? "온라인" : "현장"} ${data.seatNumber}번${statePending ? " · 확인 중" : ""}`
      : "미접속";
  if (element("connection").textContent !== connectionText)
    element("connection").textContent = connectionText;
  element("connection").setAttribute(
    "data-connected",
    String(connected && !statePending),
  );
  if (window.parent !== window && previousConnectionText !== connectionText) {
    // 상위 플로팅 헤더에는 좌석 상태 텍스트만 전달한다.
    window.parent.postMessage({ connectionStatus: connectionText }, "*");
    previousConnectionText = connectionText;
  }
  if (!connected) {
    element("editor-consent").hidden = true;
    element("editor-consent").reset();
    previouslyLinked = false;
    clearCapture();
    questionsSignature = null;
    activeHelpId = null;
    return;
  }
  if (statePending) return;
  if (data.state.editorConnected) {
    previouslyLinked = true;
    element("editor-consent").hidden = true;
  }
  element("editor-ticket").textContent =
    previouslyLinked || data.state.editorPreviouslyConnected
      ? "VS Code 재연결"
      : "VS Code 연결";
  const shareState = data.state.screenShareRequestState;
  element("share-screen").textContent =
    shareState === "student_pending"
      ? "화면 공유 요청 취소"
      : shareState === "active"
        ? "화면 공유 중"
        : shareState === "accepted"
          ? "화면 선택 및 공유 시작"
          : shareState === "pending"
            ? "화면 공유 요청 수락"
            : "실시간 화면 공유 요청";
  element("screen-status").textContent =
    shareState === "student_pending"
      ? "조교의 수락을 기다리는 중입니다."
      : shareState === "accepted"
        ? "조교가 요청을 수락했습니다. 화면을 선택하세요."
        : shareState === "pending"
          ? "조교의 화면 공유 요청이 도착했습니다."
          : shareState === "declined"
            ? "화면 공유 요청이 거절되었습니다."
            : shareState === "active"
              ? "화면 공유 중"
              : "";
  for (const button of document.querySelectorAll("[data-signal]")) {
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.signal === data.state.signal),
    );
  }
  element("editor-link").hidden = data.state.editorLinkAvailable !== true;
  element("editor-ticket").hidden =
    data.state.editorConnected === true || !element("editor-consent").hidden;
  element("editor-status").textContent = data.state.editorConnected
    ? "연동됨"
    : "미연동";
  element("onsite").hidden = data.online;
  element("online").hidden = !data.online;
  activeHelpId = data.state.activeHelpRequestId;
  const status = data.state.helpRequestStatus;
  const helpStatusText =
    status === "pending"
      ? "지원 대기 중"
      : status === "in_progress"
        ? "조교 지원 중"
        : "지원 요청 없음";
  if (element("help-status").textContent !== helpStatusText)
    element("help-status").textContent = helpStatusText;
  element("help").hidden = Boolean(activeHelpId);
  element("cancel").hidden = !activeHelpId;
  if (!Array.isArray(data.questions)) return;
  const list = element("questions");
  const nextSignature = JSON.stringify(data.questions);
  if (questionsSignature === nextSignature) return;
  questionsSignature = nextSignature;
  list.replaceChildren();
  if (data.questions.length === 0) list.textContent = "보낸 질문이 없습니다.";
  for (const question of data.questions) {
    const article = document.createElement("article");
    const title = document.createElement("p");
    const state = document.createElement("small");
    const answer = document.createElement("p");
    // 서버에서 받은 질문과 답변은 HTML이 아닌 텍스트로만 출력한다.
    title.textContent = question.text;
    const recipient = document.createElement("strong");
    recipient.textContent =
      question.kind === "professor" ? "교수님 질문" : "실습 질문";
    state.textContent = question.answeredAt ? "답변 완료" : "답변 대기";
    answer.textContent = question.answer ?? "";
    article.append(recipient, title, state, answer);
    list.append(article);
  }
}
async function run(message, onSuccess) {
  const isBackgroundRefresh = message.type === "state";
  if (busy || (isBackgroundRefresh && refreshInProgress)) return;
  if (isBackgroundRefresh) refreshInProgress = true;
  else {
    busy = true;
    actionRevision += 1;
  }
  const requestRevision = actionRevision;
  // 자동 상태 조회 중에는 버튼의 시각적 상태를 변경하지 않는다.
  if (!isBackgroundRefresh)
    document
      .querySelectorAll("button")
      .forEach((button) => (button.disabled = true));
  try {
    const response = await chrome.runtime.sendMessage(message);
    if (isBackgroundRefresh && requestRevision !== actionRevision) return;
    if (!response.ok) {
      if (response.disconnected) render({ connected: false });
      throw Error(response.error);
    }
    if (isBackgroundRefresh && busy) return;
    render(response.result);
    if (response.result.warning)
      showMessage(response.result.warning, "refresh");
    else if (!isBackgroundRefresh || messageSource === "refresh")
      showMessage("");
    onSuccess?.();
  } catch (error) {
    if (!isBackgroundRefresh || requestRevision === actionRevision) {
      if (!isBackgroundRefresh || messageSource !== "action")
        showMessage(error.message, isBackgroundRefresh ? "refresh" : "action");
    }
  } finally {
    if (isBackgroundRefresh) refreshInProgress = false;
    else busy = false;
    if (!isBackgroundRefresh)
      document
        .querySelectorAll("button")
        .forEach((button) => (button.disabled = false));
  }
}
async function authorize(serverUrl) {
  if (!(await chrome.permissions.request(hostPermission(serverUrl))))
    throw Error("서버 접근 권한이 필요합니다.");
}
element("connect").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const serverUrl = STUDENT_SERVER_URL;
    await authorize(serverUrl);
    await run(
      {
        type: "connect",
        seatNumber: element("seat").value,
        mode: document.querySelector('input[name="mode"]:checked').value,
        code: element("code").value,
      },
      () => {
        element("code").value = "";
      },
    );
  } catch (error) {
    showMessage(error.message);
  }
});
element("editor-ticket").onclick = () => {
  element("editor-consent").reset();
  element("editor-consent").hidden = false;
  element("editor-ticket").hidden = true;
};
element("cancel-consent").onclick = () => {
  element("editor-consent").hidden = true;
  element("editor-ticket").hidden = false;
};
element("editor-consent").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!element("share-consent").checked) {
    showMessage("VS Code 연결에는 실습 정보 공유 동의가 필요합니다.");
    return;
  }
  void run(
    {
      type: "editor-ticket",
      workSharingAllowed: true,
      aiAnalysisAllowed: element("ai-consent").checked,
    },
    () => {
      element("editor-consent").hidden = true;
      element("editor-ticket").hidden =
        previouslyLinked && element("editor-status").textContent === "연동됨";
    },
  );
});
element("survey-open").onclick = () => run({ type: "survey-open" });
element("survey-skip").onclick = () => run({ type: "survey-skip" });
element("help").onclick = () => run({ type: "help" });
element("cancel").onclick = () => run({ type: "cancel", id: activeHelpId });
element("disconnect").onclick = () => run({ type: "disconnect" });
element("question").addEventListener("submit", (event) => {
  event.preventDefault();
  run(
    {
      type: "question",
      kind: "question",
      text: element("text").value,
      image: capturedImage,
    },
    () => {
      clearCapture();
      element("text").value = "";
    },
  );
});
element("professor-question").addEventListener("submit", (event) => {
  event.preventDefault();
  run(
    {
      type: "question",
      kind: "professor",
      text: element("professor-text").value,
    },
    () => {
      element("professor-text").value = "";
    },
  );
});
function showCapture(image) {
  if (capturedImage === image) return;
  if (!image) return clearCapture();
  capturedImage = image;
  element("capture-preview").src = image;
  element("capture-preview").hidden = false;
  element("remove-capture").hidden = false;
  element("text").required = false;
}
element("remove-capture").onclick = async () => {
  try {
    const response = await chrome.runtime.sendMessage({
      type: "remove-capture",
    });
    if (!response.ok) throw Error(response.error);
    clearCapture();
  } catch (error) {
    showMessage(error.message);
  }
};
element("capture").onclick = async () => {
  if (busy || captureInProgress) return;
  captureInProgress = true;
  try {
    // 플로팅 UI는 브라우저 툴바의 activeTab 권한이 없으므로 클릭 시에만 권한을 요청한다.
    if (
      window.parent !== window &&
      !(await chrome.permissions.request({ origins: ["<all_urls>"] }))
    )
      throw Error("화면 캡처 권한이 필요합니다.");
    const response = await chrome.runtime.sendMessage({ type: "capture" });
    if (!response.ok || !response.result.image)
      throw Error(response.error || "화면 캡처 실패");
    showCapture(response.result.image);
    showMessage("");
  } catch (error) {
    showMessage(error.message);
  } finally {
    captureInProgress = false;
  }
};
element("share-screen").onclick = () => run({ type: "share-screen" });
for (const button of document.querySelectorAll("[data-signal]")) {
  button.onclick = () =>
    run({
      type: "signal",
      signal:
        button.getAttribute("aria-pressed") === "true"
          ? null
          : button.dataset.signal,
    });
}
async function readCapture() {
  if (!connected || busy || captureInProgress || element("online").hidden)
    return;
  captureInProgress = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: "read-capture" });
    if (!connected || element("online").hidden) return;
    if (response?.ok) showCapture(response.result.image);
  } finally {
    captureInProgress = false;
  }
}
setInterval(() => {
  if (!document.hidden) void readCapture().catch(() => {});
}, 1000);
void run({ type: "state" });
setInterval(() => {
  if (!document.hidden && !busy) void run({ type: "state" });
}, 4000);

// 탭 이동 후 다른 플로팅 화면에서 변경된 연결 상태도 다시 조회한다.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !busy) void run({ type: "state" });
});
