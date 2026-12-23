import { setText, setAttribute, createQuestionList } from "./popupView.js";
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
const renderQuestions = createQuestionList(document, element("questions"));
let previouslyLinked = false;
let capturedImage;
let messageSource;
const questionsDialog = element("questions-dialog");
const composeDialog = element("compose-dialog");
let composeKind = "question";
let surveyState = {
  surveyAvailable: false,
  surveyCompleted: false,
  postSurveyAvailable: false,
  postSurveyCompleted: false,
  registrationPending: false,
};
function syncExpandedModal(forceExpanded) {
  const expanded =
    typeof forceExpanded === "boolean"
      ? forceExpanded
      : Boolean(questionsDialog.open || composeDialog.open);
  document.body.classList.toggle("questions-expanded", expanded);
  if (window.parent !== window)
    window.parent.postMessage({ questionsExpanded: expanded }, "*");
}
function closeAllModals() {
  if (questionsDialog.open) questionsDialog.close();
  if (composeDialog.open) composeDialog.close();
}
function setDisabled(control, value) {
  if (control && control.disabled !== value) control.disabled = value;
}
function syncDisabledControls() {
  const instructorOption = document.querySelector(
    'input[name="mode"][value="instructor"]',
  );
  setDisabled(instructorOption, Boolean(surveyState.registrationPending));
  setDisabled(element("survey-open"), Boolean(surveyState.surveyCompleted));
  setDisabled(
    element("pre-survey-open"),
    !surveyState.surveyAvailable || Boolean(surveyState.surveyCompleted),
  );
  setDisabled(
    element("post-survey-open"),
    !surveyState.postSurveyAvailable || Boolean(surveyState.postSurveyCompleted),
  );
}
function resetDialogPosition(dialog) {
  dialog.style.position = "";
  dialog.style.margin = "";
  dialog.style.left = "";
  dialog.style.top = "";
}
function makeDialogDraggable(dialog) {
  const handle = dialog.querySelector(".questions-heading");
  if (!handle) return;
  let dragging = false;
  let pointerId = null;
  let lastX = 0;
  let lastY = 0;

  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    if (event.target.closest("button")) return;
    dragging = true;
    pointerId = event.pointerId;
    lastX = event.clientX;
    lastY = event.clientY;
    handle.classList.add("dragging");
    if (typeof handle.setPointerCapture === "function")
      handle.setPointerCapture(pointerId);
  });
  handle.addEventListener("pointermove", (event) => {
    if (!dragging || event.pointerId !== pointerId) return;
    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;
    lastX = event.clientX;
    lastY = event.clientY;
    if (window.parent !== window) {
      window.parent.postMessage({ modalDrag: { dx, dy } }, "*");
      return;
    }
    const rect = dialog.getBoundingClientRect();
    const maxLeft = Math.max(0, window.innerWidth - rect.width);
    const maxTop = Math.max(0, window.innerHeight - rect.height);
    const nextLeft = Math.min(Math.max(0, rect.left + dx), maxLeft);
    const nextTop = Math.min(Math.max(0, rect.top + dy), maxTop);
    dialog.style.position = "fixed";
    dialog.style.margin = "0";
    dialog.style.left = `${nextLeft}px`;
    dialog.style.top = `${nextTop}px`;
  });
  const stopDrag = (event) => {
    if (!dragging || (event && event.pointerId !== pointerId)) return;
    dragging = false;
    pointerId = null;
    handle.classList.remove("dragging");
  };
  handle.addEventListener("pointerup", stopDrag);
  handle.addEventListener("pointercancel", stopDrag);
  dialog.addEventListener("close", () => {
    stopDrag();
    resetDialogPosition(dialog);
  });
}
makeDialogDraggable(questionsDialog);
makeDialogDraggable(composeDialog);
function syncComposeCount() {
  setText(
    element("compose-count"),
    `${element("compose-text").value.length} / 1000`,
  );
}
function openComposeModal(kind) {
  composeKind = kind === "professor" ? "professor" : "question";
  const isProfessor = composeKind === "professor";
  const sourceInput = element(isProfessor ? "professor-text" : "text");
  setText(
    element("compose-title"),
    isProfessor ? "강사에게 질문 작성" : "조교에게 질문 작성",
  );
  setText(
    element("compose-submit"),
    isProfessor ? "강사에게 질문 보내기" : "질문 보내기",
  );
  element("compose-text").value = sourceInput.value;
  element("compose-text").required = isProfessor || !capturedImage;
  const preview = element("compose-capture-preview");
  if (!isProfessor && capturedImage) {
    preview.src = capturedImage;
    preview.hidden = false;
  } else {
    preview.removeAttribute("src");
    preview.hidden = true;
  }
  syncComposeCount();
  syncExpandedModal(true);
  if (!composeDialog.open) composeDialog.showModal();
  element("compose-text").focus();
}
element("open-questions").onclick = () => {
  syncExpandedModal(true);
  if (!questionsDialog.open) questionsDialog.showModal();
  if (connected && !busy) void run({ type: "questions-read" });
};
element("close-questions").onclick = () => questionsDialog.close();
questionsDialog.addEventListener("click", (event) => {
  if (event.target === questionsDialog) questionsDialog.close();
});
questionsDialog.addEventListener("close", () => syncExpandedModal());
element("expand-question").onclick = () => openComposeModal("question");
element("expand-professor-question").onclick = () =>
  openComposeModal("professor");
element("close-compose").onclick = () => composeDialog.close();
composeDialog.addEventListener("click", (event) => {
  if (event.target === composeDialog) composeDialog.close();
});
composeDialog.addEventListener("close", () => syncExpandedModal());
element("compose-text").addEventListener("input", () => {
  const target = element(
    composeKind === "professor" ? "professor-text" : "text",
  );
  target.value = element("compose-text").value;
  syncComposeCount();
});
window.addEventListener("message", (event) => {
  if (event.source === window.parent && event.data?.closeModal === true)
    closeAllModals();
});


function showMessage(message, source = "action") {
  setText(element("message"), message);
  messageSource = message ? source : undefined;
}
function clearCapture() {
  capturedImage = undefined;
  element("text").required = true;
  element("capture-preview").removeAttribute("src");
  element("capture-preview").hidden = true;
  element("remove-capture").hidden = true;
  if (composeKind === "question") {
    element("compose-text").required = true;
    element("compose-capture-preview").removeAttribute("src");
    element("compose-capture-preview").hidden = true;
  }
}
function updateJoinMode() {
  const instructor =
    document.querySelector('input[name="mode"]:checked').value === "instructor";
  element("seat-field").hidden = instructor;
  element("seat").disabled = instructor;
  element("seat").required = !instructor;
  setText(
    document.querySelector('label[for="code"]'),
    instructor ? "강사 접속 코드" : "강의 접속 코드",
  );
}
for (const option of document.querySelectorAll('input[name="mode"]'))
  option.addEventListener("change", updateJoinMode);
function render(data) {
  const instructor = data.connected && data.role === "instructor";
  element("instructor").hidden = !instructor;
  if (instructor) {
    // 강사는 좌석·설문·수강생 기능 없이 읽기 전용 화면만 사용
    connected = false;
    for (const id of ["join", "survey", "connected"]) element(id).hidden = true;
    element("connection-actions").hidden = false;
    element("restore-permission").hidden = !data.permissionRequired;
    setText(element("disconnect"), "연결 해제");
    const live = data.instructorStatus === "connected";
    setText(element("connection"), live ? "강사" : "강사 · 확인 중");
    setAttribute(element("connection"), "data-connected", String(live));
    setText(
      element("instructor-status"),
      data.permissionRequired
        ? "서버 접근 권한을 다시 허용해 주세요."
        : live
          ? "웹페이지 우측 하단에 실시간 수업 신호가 표시됩니다."
          : data.instructorStatus === "fallback"
            ? "HTTP 조회 중"
            : "서버 연결 확인 중",
    );
    element("editor-consent").hidden = true;
    clearCapture();
    closeAllModals();
    renderQuestions.reset();
    return;
  }
  surveyState = {
    surveyAvailable: Boolean(data.surveyAvailable),
    surveyCompleted: Boolean(data.surveyCompleted),
    postSurveyAvailable: Boolean(data.postSurveyAvailable),
    postSurveyCompleted: Boolean(data.postSurveyCompleted),
    registrationPending: Boolean(data.registrationPending),
  };
  const instructorOption = document.querySelector(
    'input[name="mode"][value="instructor"]',
  );
  instructorOption.disabled = Boolean(data.registrationPending);
  if (instructorOption.disabled && instructorOption.checked)
    document.querySelector('input[name="mode"][value="onsite"]').checked = true;
  updateJoinMode();
  connected = data.connected;
  const disconnectPending = data.disconnectPending === true;
  element("join").hidden = connected || disconnectPending;
  element("cancel-registration").hidden = !data.registrationPending;
  const statePending = connected && !data.state;
  element("survey").hidden = !connected || !data.surveyPending;
  setText(
    element("survey-open"),
    data.surveyCompleted ? "설문조사 참여 완료" : "설문조사 참여",
  );
  const showSurveyPanel =
    Boolean(data.surveyAvailable) || Boolean(data.postSurveyAvailable);
  element("survey-panel").hidden = !showSurveyPanel;
  element("pre-survey-open").hidden = !data.surveyAvailable;
  element("post-survey-open").hidden = !data.postSurveyAvailable;
  setText(
    element("pre-survey-open"),
    data.surveyCompleted ? "강의 전 설문조사 참여 완료" : "강의 전 설문조사 참여",
  );
  setText(
    element("post-survey-open"),
    data.postSurveyCompleted
      ? "강의 후 설문조사 참여 완료"
      : "강의 후 설문조사 참여",
  );
  setText(
    element("survey-status"),
    data.surveyCompleted && data.postSurveyCompleted
      ? "강의 전·후 설문조사 참여가 완료되었습니다."
      : data.surveyCompleted
        ? "강의 전 설문조사에 참여했습니다."
        : data.postSurveyCompleted
          ? "강의 후 설문조사에 참여했습니다."
          : "",
  );
  syncDisabledControls();
  element("connected").hidden =
    !connected || statePending || Boolean(data.surveyPending);
  element("connection-actions").hidden =
    !disconnectPending &&
    (!connected || (!statePending && Boolean(data.surveyPending)));
  element("restore-permission").hidden = data.permissionRequired !== true;
  setText(
    element("disconnect"),
    disconnectPending ? "연결 해제 재시도" : "연결 해제",
  );
  const connectionText = disconnectPending
    ? "연결 해제 대기 중"
    : data.registrationPending
      ? "접속 확인 대기 중"
      : connected
        ? `${data.online ? "온라인" : "현장"} ${data.seatNumber}번${statePending ? " · 확인 중" : ""}`
        : "미접속";
  setText(element("connection"), connectionText);
  setAttribute(
    element("connection"),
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
    closeAllModals();
    renderQuestions.reset();
    activeHelpId = null;
    return;
  }
  if (statePending) return;
  if (data.state.editorConnected) {
    previouslyLinked = true;
    element("editor-consent").hidden = true;
  }
  setText(
    element("editor-ticket"),
    previouslyLinked || data.state.editorPreviouslyConnected
      ? "VS Code 재연결"
      : "VS Code 연결",
  );
  const shareState = data.state.screenShareRequestState;
  setText(
    element("share-screen"),
    shareState === "student_pending"
      ? "화면 공유 요청 취소"
      : shareState === "active"
        ? "화면 공유 중"
        : shareState === "accepted"
          ? "화면 선택 및 공유 시작"
          : shareState === "pending"
            ? "화면 공유 요청 수락"
            : "실시간 화면 공유 요청",
  );
  setText(
    element("screen-status"),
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
              : "",
  );
  for (const button of document.querySelectorAll("[data-signal]")) {
    setAttribute(
      button,
      "aria-pressed",
      String(button.dataset.signal === data.state.signal),
    );
  }
  element("editor-link").hidden = data.state.editorLinkAvailable !== true;
  element("editor-ticket").hidden =
    data.state.editorConnected === true || !element("editor-consent").hidden;
  setText(
    element("editor-status"),
    data.state.editorConnected ? "연동됨" : "미연동",
  );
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
  setText(element("help-status"), helpStatusText);
  element("help").hidden = Boolean(activeHelpId);
  element("cancel").hidden = !activeHelpId;
  renderQuestions(data.questions);
  const unread = data.unreadReplyCount || 0;
  const questionsButton = element("open-questions");
  setText(questionsButton, unread ? `질의응답 (${Math.min(unread, 99)}${unread > 99 ? "+" : ""})` : "질의응답");
  questionsButton.classList.toggle("has-unread", unread > 0);
  if (unread && questionsDialog.open && !busy) queueMicrotask(() => void run({ type: "questions-read" }));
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
  try {
    const response = await chrome.runtime.sendMessage(message);
    if (isBackgroundRefresh && requestRevision !== actionRevision) return;
    if (!response.ok) {
      if (response.disconnected) render({ connected: false });
      else if (response.result) render(response.result);
      throw Error(response.error);
    }
    if (isBackgroundRefresh && busy) return;
    render(response.result);
    if (response.result.warning)
      showMessage(response.result.warning, "refresh");
    else if (!isBackgroundRefresh || messageSource === "refresh")
      showMessage("");
    onSuccess?.(response.result);
  } catch (error) {
    if (!isBackgroundRefresh || requestRevision === actionRevision) {
      if (!isBackgroundRefresh || messageSource !== "action")
        showMessage(error.message, isBackgroundRefresh ? "refresh" : "action");
    }
  } finally {
    if (isBackgroundRefresh) refreshInProgress = false;
    else busy = false;
    if (!isBackgroundRefresh) syncDisabledControls();
  }
}
async function authorize(serverUrl) {
  if (!(await chrome.permissions.request(hostPermission(serverUrl))))
    throw Error("서버 접근 권한이 필요합니다.");
}
element("restore-permission").onclick = async () => {
  if (busy) return;
  try {
    await authorize(STUDENT_SERVER_URL);
    await run({ type: "permission-restored" });
  } catch (error) {
    showMessage(error.message);
  }
};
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
element("cancel-registration").onclick = async () => {
  try {
    const code = element("code").value;
    if (!code) throw Error("접속 코드를 입력해 주세요.");
    await authorize(STUDENT_SERVER_URL);
    await run({ type: "cancel-registration", code }, () => {
      element("code").value = "";
    });
  } catch (error) {
    showMessage(error.message);
  }
};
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
element("survey-open").onclick = () => {
  if (surveyState.surveyCompleted) return;
  run({ type: "survey-open" });
};
element("pre-survey-open").onclick = () => {
  if (surveyState.surveyCompleted) return;
  run({ type: "survey-open" });
};
element("post-survey-open").onclick = () => {
  if (surveyState.postSurveyCompleted) return;
  run({ type: "post-survey-open" });
};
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
element("compose-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const isProfessor = composeKind === "professor";
  const textValue = element("compose-text").value;
  if (!isProfessor) element("text").value = textValue;
  else element("professor-text").value = textValue;
  run(
    {
      type: "question",
      kind: composeKind,
      text: textValue,
      ...(isProfessor ? {} : { image: capturedImage }),
    },
    () => {
      element("compose-text").value = "";
      syncComposeCount();
      if (isProfessor) element("professor-text").value = "";
      else {
        clearCapture();
        element("text").value = "";
      }
      if (composeDialog.open) composeDialog.close();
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
  if (composeKind === "question" && composeDialog.open) {
    element("compose-capture-preview").src = image;
    element("compose-capture-preview").hidden = false;
    element("compose-text").required = false;
  }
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
  button.onclick = () => {
    if (busy) return;
    const signalButtons = [...document.querySelectorAll("[data-signal]")];
    const previousPressed = signalButtons.map((b) =>
      b.getAttribute("aria-pressed"),
    );
    const nextSignal =
      button.getAttribute("aria-pressed") === "true"
        ? null
        : button.dataset.signal;
    for (const b of signalButtons) {
      setAttribute(b, "aria-pressed", String(b.dataset.signal === nextSignal));
    }
    void run({ type: "signal", signal: nextSignal }).then(() => {
      if (messageSource === "action" && element("message").textContent) {
        signalButtons.forEach((b, index) =>
          setAttribute(b, "aria-pressed", previousPressed[index] ?? "false"),
        );
      }
    });
  };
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
updateJoinMode();
void run({ type: "state" });
setInterval(() => {
  if (!document.hidden && !busy) void run({ type: "state" });
}, 4000);

// 탭 이동 후 다른 플로팅 화면에서 변경된 연결 상태도 다시 조회한다.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !busy) void run({ type: "state" });
});
