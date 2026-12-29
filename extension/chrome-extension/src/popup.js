import { requestEditorLaunch } from "./editorLaunch.js";
import { mountInstructorPanel } from "./instructorFloating.js";
import {
  setText,
  setAttribute,
  createQuestionList,
  createPopupScrollReset,
  editorConsentNote,
  editorLinkView,
  renderSurveyConsents,
} from "./popupView.js";
import {
  authorizeStudentServer,
  SERVER_URL as serverUrl,
} from "./server-config.js";
if (window.parent !== window) document.body.classList.add("embedded");
const element = (id) => document.getElementById(id);

const send = (message) => chrome.runtime.sendMessage({ ...message, serverUrl });
let busy = false;
let refreshInProgress = false;
let actionRevision = 0;
let captureInProgress = false;
let activeHelpId = null;
let helpCaptureConsent;
let editorConsent;
let pendingEditorLaunch;
let connected = false;
let previousConnectionText;
const renderQuestions = createQuestionList(document, element("questions"));
const resetScrollForView = createPopupScrollReset(window);
let disposeInstructorPanel;
window.addEventListener("pagehide", () => {
  disposeInstructorPanel?.();
  disposeInstructorPanel = undefined;
});
let previouslyLinked = false;
let capturedImage;
let messageSource;
const questionsDialog = element("questions-dialog");
const composeDialog = element("compose-dialog");
let composeKind = "question";
let surveyState = {
  surveyAvailable: false,
  surveyCompleted: false,
  surveySkipped: false,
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
function setHelpExpanded(expanded) {
  document.body.classList.toggle("help-expanded", expanded);
  if (window.parent !== window)
    window.parent.postMessage({ helpExpanded: expanded }, "*");
}
function closeDialogs() {
  if (questionsDialog.open) questionsDialog.close();
  if (composeDialog.open) composeDialog.close();
}
function closeAllModals() {
  setHelpExpanded(false);
  closeDialogs();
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
    element("survey-skip"),
    surveyState.surveyCompleted || surveyState.surveySkipped,
  );
  setDisabled(
    element("survey-next"),
    !surveyState.surveyCompleted && !surveyState.surveySkipped,
  );
  setDisabled(
    element("pre-survey-open"),
    !surveyState.surveyAvailable || Boolean(surveyState.surveyCompleted),
  );
  setDisabled(
    element("post-survey-open"),
    !surveyState.postSurveyAvailable ||
      Boolean(surveyState.postSurveyCompleted),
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
  element("compose-capture").hidden = isProfessor;
  element("compose-remove-capture").hidden = isProfessor || !capturedImage;
  element("compose-capture-status").hidden = true;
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
function focusHelpControl() {
  if (element("onsite").hidden || element("connected").hidden) return;
  element("onsite").scrollIntoView({ block: "nearest" });
  element(
    helpCaptureConsent === true ? "help" : "help-capture-checkbox",
  ).focus();
}
let panelExpanded = window.self === window.top;
window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return;
  if (typeof event.data?.panelExpanded === "boolean") {
    panelExpanded = event.data.panelExpanded;
    if (panelExpanded && !document.hidden) {
      if (!busy) void run({ type: "state" });
      void readCapture().catch(() => {});
    }
  }
  if (event.data?.closeModal === true) closeAllModals();
  if (event.data?.closeHelp === true) setHelpExpanded(false);
  if (event.data?.focusHelp === true) focusHelpControl();
  if (event.data?.showHelp === true) {
    if (!element("onsite").hidden && !element("connected").hidden) {
      closeDialogs();
      setHelpExpanded(helpCaptureConsent !== true && !activeHelpId);
      focusHelpControl();
    } else {
      setHelpExpanded(false);
    }
  }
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
    element("compose-remove-capture").hidden = true;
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
function clearEditorLaunch() {
  pendingEditorLaunch = undefined;
  element("editor-open").hidden = true;
}

function openEditorUri() {
  try {
    const launchStatus = requestEditorLaunch(
      document,
      pendingEditorLaunch,
      navigator.userActivation?.isActive === true,
    );
    if (launchStatus === "expired") {
      clearEditorLaunch();
      showMessage("VS Code 연동 티켓이 만료되었습니다. 다시 연결하세요.");
    } else if (launchStatus === "activation-required") {
      setText(element("editor-open"), "VS Code 열기");
      showMessage("VS Code 열기 버튼을 눌러 연결을 계속하세요.");
    } else {
      setText(element("editor-open"), "VS Code 다시 열기");
      showMessage("");
    }
  } catch {
    clearEditorLaunch();
    showMessage("VS Code 실행 요청에 실패했습니다. 다시 연결하세요.");
  }
}

element("editor-open").onclick = openEditorUri;

function render(data) {
  renderView(data);
  resetScrollForView(data);
}

function renderView(data) {
  if (
    !data.connected ||
    data.role === "instructor" ||
    data.disconnectPending ||
    data.surveyPending ||
    data.state?.editorLinkAvailable === false ||
    data.state?.editorConnected ||
    data.state?.editorReconnectPending ||
    (pendingEditorLaunch && pendingEditorLaunch.expiresAt <= Date.now())
  )
    clearEditorLaunch();
  const instructor = data.connected && data.role === "instructor";
  if (window.parent !== window) {
    window.parent.postMessage(
      {
        quickHelp: {
          available: Boolean(
            data.connected &&
            !instructor &&
            !data.online &&
            !data.surveyPending &&
            !data.disconnectPending &&
            data.state,
          ),
          active: Boolean(data.state?.activeHelpRequestId),
          requestId: data.state?.activeHelpRequestId,
          serverUrl,
          captureAllowed: data.helpCaptureConsent === true,
        },
      },
      "*",
    );
  }
  element("instructor").hidden = !instructor;
  element("editor-revoke").hidden =
    instructor ||
    !data.connected ||
    data.disconnectPending ||
    data.editorConsent?.workSharingAllowed !== true;
  if (instructor) {
    // 강사 연결에서는 수강생 전용 좌석 및 설문 제출 기능을 숨긴다.
    connected = false;
    helpCaptureConsent = undefined;
    element("help-capture-checkbox").checked = false;
    editorConsent = undefined;
    element("help-capture-consent").hidden = true;
    for (const id of ["join", "survey", "connected"]) element(id).hidden = true;
    element("connection-actions").hidden = false;
    element("restore-permission").hidden = !data.permissionRequired;
    setText(element("disconnect"), "연결 해제");
    const live = data.instructorStatus === "connected";
    setText(element("connection"), live ? "강사" : "강사 · 확인 중");
    setAttribute(element("connection"), "data-connected", String(live));
    if (!disposeInstructorPanel)
      disposeInstructorPanel = mountInstructorPanel(
        document,
        window,
        element("instructor"),
        send,
      );
    element("editor-consent").hidden = true;
    clearCapture();
    closeAllModals();
    renderQuestions.reset();
    return;
  }
  disposeInstructorPanel?.();
  disposeInstructorPanel = undefined;
  surveyState = {
    surveyAvailable: Boolean(data.surveyAvailable),
    surveyCompleted: Boolean(data.surveyCompleted),
    surveySkipped: Boolean(data.surveySkipped),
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
  helpCaptureConsent = data.helpCaptureConsent;
  editorConsent = data.editorConsent;
  if (!connected) {
    element("help-capture-consent").hidden = true;
    element("help-capture-checkbox").checked = false;
  }
  const disconnectPending = data.disconnectPending === true;
  element("join").hidden = connected || disconnectPending;
  element("cancel-registration").hidden = !data.registrationPending;
  const statePending = connected && !data.state;
  element("survey").hidden = !connected || !data.surveyPending;
  setText(
    element("survey-open"),
    data.surveyCompleted ? "설문조사 참여 완료" : "설문조사 참여",
  );
  setText(
    element("survey-skip"),
    data.surveySkipped ? "건너뛰기 선택 완료" : "건너뛰기",
  );
  const showSurveyPanel =
    Boolean(data.surveyAvailable) || Boolean(data.postSurveyAvailable);
  element("survey-panel").hidden = !showSurveyPanel;
  element("pre-survey-open").hidden = !data.surveyAvailable;
  element("post-survey-open").hidden = !data.postSurveyAvailable;
  // 추가 자료는 강의 후 설문조사를 제출한 수강생에게만 제공한다.
  element("handout-open").hidden = !data.postSurveyCompleted;
  setText(
    element("pre-survey-open"),
    data.surveyCompleted
      ? "강의 전 설문조사 참여 완료"
      : "강의 전 설문조사 참여",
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
    setText(element("editor-consent-error"), "");
    previouslyLinked = false;
    for (const id of [
      "survey-share-consent",
      "survey-ai-consent",
      "survey-capture-consent",
    ])
      element(id).checked = false;
    clearCapture();
    closeAllModals();
    renderQuestions.reset();
    activeHelpId = null;
    return;
  }
  renderSurveyConsents(document, editorConsent, helpCaptureConsent);
  if (statePending) return;
  // 미동의 항목은 각 기능 영역에서 표시하고 입력 상태를 유지한다.
  const workSharingAllowed = editorConsent?.workSharingAllowed === true;
  const aiAnalysisAllowed = editorConsent?.aiAnalysisAllowed === true;
  for (const [id, accepted] of [
    ["share-consent", workSharingAllowed],
    ["ai-consent", aiAnalysisAllowed],
  ]) {
    const checkbox = element(id);
    checkbox.closest("label").hidden = accepted;
    if (accepted) checkbox.checked = true;
  }
  setText(
    element("editor-consent-note"),
    editorConsentNote(workSharingAllowed, aiAnalysisAllowed),
  );
  if (data.state.editorConnected) previouslyLinked = true;
  const editorView = editorLinkView(
    data.state,
    previouslyLinked,
    editorConsent,
  );
  element("editor-consent").hidden = !editorView.showConsent;
  setText(
    element("editor-consent").querySelector('button[type="submit"]'),
    editorView.consentText,
  );
  setText(element("editor-ticket"), editorView.ticketText);
  const shareState = data.state.screenShareRequestState;
  setText(
    element("share-screen"),
    shareState === "student_pending"
      ? "화면 공유 요청 취소"
      : shareState === "active"
        ? "화면 공유 중"
        : shareState === "accepted"
          ? "화면 선택 및 공유 시작"
          : "실시간 화면 공유 요청",
  );
  setText(
    element("screen-status"),
    shareState === "student_pending"
      ? "조교의 수락을 기다리는 중입니다."
      : shareState === "accepted"
        ? "조교가 요청을 수락했습니다. 화면을 선택하세요."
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
  element("editor-ticket").hidden = !editorView.showTicket;
  setAttribute(
    element("editor-status"),
    "data-connected",
    String(data.state.editorConnected === true),
  );
  setText(element("editor-status"), editorView.status);
  element("onsite").hidden = data.online;
  element("online").hidden = !data.online;
  if (data.online || data.surveyPending || data.disconnectPending)
    setHelpExpanded(false);
  activeHelpId = data.state.activeHelpRequestId;
  const status = data.state.helpRequestStatus;
  const helpStatusText =
    status === "pending"
      ? "지원 대기 중"
      : status === "in_progress"
        ? "조교 지원 중"
        : "지원 요청 없음";
  setAttribute(
    element("help-status"),
    "data-status",
    status === "pending" || status === "in_progress" ? status : "idle",
  );
  setText(element("help-status"), helpStatusText);
  element("help-capture-consent").hidden =
    Boolean(activeHelpId) || helpCaptureConsent === true;
  element("help").hidden = Boolean(activeHelpId);
  element("cancel").hidden = !activeHelpId;
  renderQuestions(data.questions);
  const unread = data.unreadReplyCount || 0;
  const questionsButton = element("open-questions");
  setText(
    questionsButton,
    unread
      ? `질의응답 (${Math.min(unread, 99)}${unread > 99 ? "+" : ""})`
      : "질의응답",
  );
  questionsButton.classList.toggle("has-unread", unread > 0);
  if (unread && questionsDialog.open && !busy)
    queueMicrotask(() => void run({ type: "questions-read" }));
}
async function run(message, onSuccess) {
  const isBackgroundRefresh = message.type === "state";
  if (busy || (isBackgroundRefresh && refreshInProgress)) return;
  if (isBackgroundRefresh) refreshInProgress = true;
  else {
    busy = true;
    if (["disconnect", "editor-ticket"].includes(message.type))
      clearEditorLaunch();
    actionRevision += 1;
  }
  const requestRevision = actionRevision;
  try {
    const response = await send(message);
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
    if (message.type === "editor-ticket" && response.result.editorUri) {
      if (
        !Number.isFinite(response.result.editorExpiresAt) ||
        response.result.editorExpiresAt <= Date.now()
      )
        throw Error("VS Code 연동 티켓이 만료되었습니다. 다시 연결하세요.");
      // 활성화가 유지되면 바로 실행하고, 만료되면 직접 열기 버튼을 제공한다.
      pendingEditorLaunch = {
        uri: response.result.editorUri,
        expiresAt: response.result.editorExpiresAt,
      };
      element("editor-open").hidden = false;
      openEditorUri();
    }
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
async function authorize() {
  await authorizeStudentServer(chrome.permissions);
}
element("restore-permission").onclick = async () => {
  if (busy) return;
  try {
    await authorize();
    await run({ type: "permission-restored" });
  } catch (error) {
    showMessage(error.message);
  }
};
element("connect").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await authorize();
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
    await authorize();
    await run({ type: "cancel-registration", code }, () => {
      element("code").value = "";
    });
  } catch (error) {
    showMessage(error.message);
  }
};
element("editor-ticket").onclick = () => void run({ type: "editor-ticket" });
element("editor-revoke").onclick = () => {
  if (busy) return;
  clearEditorLaunch();
  element("editor-consent").reset();
  void run({ type: "editor-revoke" });
};
element("editor-consent").addEventListener("change", () => {
  setText(element("editor-consent-error"), "");
});
element("editor-consent").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!element("share-consent").checked) {
    // 필수 동의가 누락되면 연결 요청 없이 버튼 바로 위에 안내한다.
    setText(
      element("editor-consent-error"),
      element("ai-consent").checked
        ? "외부 AI 분석만 허용한 상태에서는 VS Code를 연동할 수 없습니다. VS Code 실습 정보 공유에 동의해 주세요."
        : "VS Code 연동을 위해 실습 정보 공유에 동의해 주세요.",
    );
    return;
  }
  setText(element("editor-consent-error"), "");
  void run({
    type: "editor-ticket",
    workSharingAllowed: true,
    aiAnalysisAllowed: element("ai-consent").checked,
  });
});
async function finishPreSurvey() {
  if (busy || captureInProgress) return;
  captureInProgress = true;
  const workSharingAllowed = element("survey-share-consent").checked;
  const aiAnalysisAllowed = element("survey-ai-consent").checked;
  let captureConsent = element("survey-capture-consent").checked;
  try {
    // 플로팅 UI에서 자동 캡처에 필요한 브라우저 권한을 확보한다.
    if (captureConsent)
      captureConsent = await chrome.permissions.request({
        origins: ["<all_urls>"],
      });
  } catch {
    captureConsent = false;
  } finally {
    captureInProgress = false;
  }
  await run({
    type: "survey-next",
    consents: { workSharingAllowed, aiAnalysisAllowed, captureConsent },
  });
}
element("survey-open").onclick = () => {
  if (surveyState.surveyCompleted) return;
  void run({ type: "survey-open" });
};
element("pre-survey-open").onclick = () => {
  if (surveyState.surveyCompleted) return;
  run({ type: "survey-open" });
};
element("post-survey-open").onclick = () => {
  if (surveyState.postSurveyCompleted) return;
  run({ type: "post-survey-open" });
};
element("handout-open").onclick = () => run({ type: "handout-open" });
element("survey-skip").onclick = () => void run({ type: "survey-skip" });
element("survey-next").onclick = () => void finishPreSurvey();
element("help").onclick = () => {
  if (busy || captureInProgress || activeHelpId) return;
  if (helpCaptureConsent === true) void run({ type: "help" });
  else void submitHelpCaptureConsent(element("help-capture-checkbox").checked);
};
async function submitHelpCaptureConsent(accepted) {
  if (busy || captureInProgress || !connected || activeHelpId) return;
  captureInProgress = true;
  let captureConsent = accepted;
  try {
    // 플로팅 UI의 자동 캡처에는 Chrome의 별도 권한이 필요하다.
    if (accepted)
      captureConsent = await chrome.permissions.request({
        origins: ["<all_urls>"],
      });
  } catch {
    captureConsent = false;
  } finally {
    captureInProgress = false;
  }
  if (!captureConsent) element("help-capture-checkbox").checked = false;
  await run({ type: "help", captureConsent });
}
element("cancel").onclick = () => run({ type: "cancel", id: activeHelpId });
element("disconnect").onclick = () => run({ type: "disconnect" });
element("question").addEventListener("submit", (event) => {
  event.preventDefault();
  if (captureInProgress) return;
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
  if (captureInProgress) return;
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
    element("compose-remove-capture").hidden = false;
    element("compose-capture-preview").src = image;
    element("compose-capture-preview").hidden = false;
    element("compose-text").required = false;
  }
}
function showCaptureMessage(message) {
  showMessage(message);
  element("compose-capture-status").textContent = message;
  element("compose-capture-status").hidden = !message;
}
async function removeQuestionCapture() {
  if (busy || captureInProgress) return;
  captureInProgress = true;
  try {
    const response = await send({
      type: "remove-capture",
    });
    if (!response.ok) throw Error(response.error);
    clearCapture();
    showCaptureMessage("");
  } catch (error) {
    showCaptureMessage(error.message);
  } finally {
    captureInProgress = false;
  }
}
async function attachQuestionCapture() {
  if (busy || captureInProgress) return;
  captureInProgress = true;
  try {
    // 플로팅 UI는 브라우저 툴바의 activeTab 권한이 없으므로 클릭 시에만 권한을 요청한다.
    if (
      window.parent !== window &&
      !(await chrome.permissions.request({ origins: ["<all_urls>"] }))
    )
      throw Error("화면 캡처 권한이 필요합니다.");
    const response = await send({ type: "capture" });
    if (!response.ok || !response.result.image)
      throw Error(response.error || "화면 캡처 실패");
    showCapture(response.result.image);
    showCaptureMessage("");
  } catch (error) {
    showCaptureMessage(error.message);
  } finally {
    captureInProgress = false;
  }
}
element("capture").onclick = attachQuestionCapture;
element("compose-capture").onclick = attachQuestionCapture;
element("remove-capture").onclick = removeQuestionCapture;
element("compose-remove-capture").onclick = removeQuestionCapture;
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
  if (!connected || busy || captureInProgress) return;
  captureInProgress = true;
  try {
    const response = await send({ type: "read-capture" });
    if (!connected) return;
    if (response?.ok) showCapture(response.result.image);
  } finally {
    captureInProgress = false;
  }
}
const captureIntervalId = setInterval(() => {
  if (!document.hidden && panelExpanded) void readCapture().catch(() => {});
}, 1000);
updateJoinMode();
void run({ type: "state" });
const stateIntervalId = setInterval(() => {
  if (connected && !document.hidden && panelExpanded && !busy)
    void run({ type: "state" });
}, 4000);
window.addEventListener("pagehide", () => {
  clearInterval(captureIntervalId);
  clearInterval(stateIntervalId);
});

// 탭 이동 후 다른 플로팅 화면에서 변경된 연결 상태도 다시 조회한다.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !busy) void run({ type: "state" });
});

// 실시간 설문 완료 또는 서버 상태 변경(wake) 이벤트를 받으면 팝업 상태를 즉시 갱신한다.
chrome.runtime.onMessage?.addListener((message) => {
  if (
    (message?.type === "survey-updated" || message?.type === "state-updated") &&
    !busy
  )
    void run({ type: "state" });
});
