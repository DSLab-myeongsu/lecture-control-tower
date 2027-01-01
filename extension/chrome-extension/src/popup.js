import { createPopupParentChannel } from "./floatingMessages.js";
import { requestEditorLaunch } from "./editorLaunch.js";
import {
  isOrderedOnlineNumber,
  seatNumberText,
} from "../../../shared/seat-number.mjs";
import { mountInstructorPanel } from "./instructorFloating.js";
import {
  setText,
  setAttribute,
  createButtonLoadingManager,
  requestCapturePermission,
  createQuestionList,
  createPopupScrollReset,
  editorConsentNote,
  editorLinkView,
  renderSurveyConsents,
  screenShareView,
  createDeferredRefresh,
} from "./popupView.js";
import {
  authorizeStudentServer,
  SERVER_URL as serverUrl,
} from "./server-config.js";
if (window.parent !== window) document.body.classList.add("embedded");
const element = (id) => document.getElementById(id);
const parentChannel = createPopupParentChannel(window);
const sendParentMessage = parentChannel.send;

const send = (message) => chrome.runtime.sendMessage({ ...message, serverUrl });
let busy = false;
let refreshInProgress = false;
const stateRefresh = createDeferredRefresh(
  () => busy || refreshInProgress,
  () => void run({ type: "state" }),
);
let sharePreparing = false;
let displayedShareState = null;
let displayedShareInvite = null;
let actionRevision = 0;
let captureInProgress = false;
let activeHelpId = null;
let helpCaptureConsent;
let editorConsent;
let connected = false;
let online = false;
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
    sendParentMessage({ questionsExpanded: expanded });
}
function setHelpExpanded(expanded) {
  document.body.classList.toggle("help-expanded", expanded);
  if (window.parent !== window) sendParentMessage({ helpExpanded: expanded });
}
function closeDialogs() {
  if (questionsDialog.open) questionsDialog.close();
  if (composeDialog.open) composeDialog.close();
}
function closeAllModals() {
  setHelpExpanded(false);
  closeDialogs();
}
const buttonLoading = createButtonLoadingManager();
function setDisabled(control, value) {
  const nextDisabled = Boolean(value) || buttonLoading.isLoading(control);
  if (control && control.disabled !== nextDisabled)
    control.disabled = nextDisabled;
}
async function runButtonAction(button, task) {
  if (button && buttonLoading.isLoading(button)) return undefined;
  try {
    return await buttonLoading.run(button, task);
  } finally {
    syncDisabledControls();
  }
}
function syncDisabledControls() {
  const instructorOption = document.querySelector(
    'input[name="mode"][value="instructor"]',
  );
  const shareButton = element("share-screen");
  const cancelShareButton = element("cancel-screen-share");
  const shareActionRunning =
    buttonLoading.isLoading(shareButton) ||
    buttonLoading.isLoading(cancelShareButton);
  setDisabled(shareButton, sharePreparing || shareActionRunning);
  setDisabled(cancelShareButton, shareActionRunning);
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
      sendParentMessage({ modalDrag: { dx, dy } });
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
  if (!parentChannel.accept(event)) return;
  if (typeof event.data?.panelExpanded === "boolean") {
    panelExpanded = event.data.panelExpanded;
    if (panelExpanded && !document.hidden) {
      stateRefresh.request();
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
  // 온라인 수강생은 좌석 번호 대신 전화번호 끝 4자리를 입력한다.
  const onlineMode =
    document.querySelector('input[name="mode"]:checked').value === "online";
  setText(
    document.querySelector('label[for="seat"]'),
    onlineMode ? "전화번호 끝 4자리" : "좌석 번호",
  );
  element("seat-hint").hidden = !onlineMode;
  const seatInput = element("seat");
  if (onlineMode) {
    setAttribute(seatInput, "pattern", "[0-9]{4}");
    setAttribute(seatInput, "maxlength", "4");
  } else {
    setAttribute(seatInput, "pattern", "[0-9]{1,5}");
    setAttribute(seatInput, "maxlength", "5");
  }
  setText(
    document.querySelector('label[for="code"]'),
    instructor ? "강사 접속 코드" : "강의 접속 코드",
  );
}
for (const option of document.querySelectorAll('input[name="mode"]'))
  option.addEventListener("change", updateJoinMode);
function openEditorUri(launch) {
  try {
    const launchStatus = requestEditorLaunch(
      document,
      launch,
      navigator.userActivation?.isActive === true,
    );
    if (launchStatus === "expired") {
      showMessage("VS Code 연동 티켓이 만료되었습니다. 다시 연결하세요.");
    } else if (launchStatus === "activation-required") {
      showMessage("VS Code 연결 버튼을 다시 눌러 연결을 계속하세요.");
    } else {
      showMessage("");
    }
  } catch {
    showMessage("VS Code 실행 요청에 실패했습니다. 다시 연결하세요.");
  }
}

function render(data) {
  renderView(data);
  resetScrollForView(data);
}

function renderView(data) {
  const instructor = data.connected && data.role === "instructor";
  if (window.parent !== window) {
    sendParentMessage({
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
    });
  }
  element("instructor").hidden = !instructor;
  if (instructor) {
    sharePreparing = false;
    sendParentMessage({ unreadReplies: 0 });
    // 강사 연결에서는 수강생 전용 좌석 및 설문 제출 기능을 숨긴다.
    connected = false;
    online = false;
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
    sendParentMessage({ unreadReplies: 0 });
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
  online = Boolean(data.online);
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
        ? `${data.online ? "온라인" : "현장"} ${seatNumberText(data.online ? "online-" : "", data.seatNumber)}번${statePending ? " · 확인 중" : ""}`
        : "미접속";
  setText(element("connection"), connectionText);
  // 끝 4자리가 같은 수강생이 있어 번호가 바뀐 경우에만 안내한다.
  const reordered =
    connected && data.online && isOrderedOnlineNumber(data.seatNumber);
  element("seat-notice").hidden = !reordered;
  setText(
    element("seat-notice"),
    reordered
      ? `같은 번호를 쓰는 수강생이 있어 ${seatNumberText("online-", data.seatNumber)}번으로 배정되었습니다. 설문조사에도 이 번호가 자동으로 입력됩니다.`
      : "",
  );
  setAttribute(
    element("connection"),
    "data-connected",
    String(connected && !statePending),
  );
  if (window.parent !== window && previousConnectionText !== connectionText) {
    // 상위 플로팅 헤더에는 좌석 상태 텍스트만 전달한다.
    sendParentMessage({ connectionStatus: connectionText });
    previousConnectionText = connectionText;
  }
  if (!connected) {
    sharePreparing = false;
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
  renderSurveyConsents(document, editorConsent, helpCaptureConsent, online);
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
  displayedShareState = data.state.screenShareRequestState ?? null;
  displayedShareInvite = data.state.screenShareInvite ?? null;
  const shareView = screenShareView(
    displayedShareState,
    data.screenShareSelectionOpen,
  );
  sharePreparing = shareView.preparing;
  element("share-screen").hidden = !shareView.showStart;
  element("cancel-screen-share").hidden = !shareView.showCancel;
  setText(element("share-screen"), shareView.startText);
  setText(element("screen-status"), shareView.status);
  element("screen-status-row").hidden = !shareView.status;
  element("screen-loading").hidden = !sharePreparing;
  setAttribute(
    element("screen-status-row"),
    "aria-busy",
    String(sharePreparing),
  );
  syncDisabledControls();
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
    online || Boolean(activeHelpId) || helpCaptureConsent === true;
  if (online) element("help-capture-checkbox").checked = false;
  element("help").hidden = Boolean(activeHelpId);
  element("cancel").hidden = !activeHelpId;
  renderQuestions(data.questions);
  const unread = data.unreadReplyCount || 0;
  const questionsButton = element("open-questions");
  setText(
    questionsButton,
    unread
      ? `내 질문 및 답변 (${Math.min(unread, 99)}${unread > 99 ? "+" : ""})`
      : "내 질문 및 답변",
  );
  questionsButton.classList.toggle("has-unread", unread > 0);
  const replyNotice = element("reply-notice");
  replyNotice.hidden = unread === 0;
  setText(replyNotice, unread > 0 ? "새로운 답변이 도착했습니다." : "");
  sendParentMessage({ unreadReplies: unread });
  if (unread && questionsDialog.open && !busy)
    queueMicrotask(() => void run({ type: "questions-read" }));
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
      openEditorUri({
        uri: response.result.editorUri,
        expiresAt: response.result.editorExpiresAt,
      });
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
    stateRefresh.flush();
  }
}
async function authorize() {
  await authorizeStudentServer(chrome.permissions);
}
element("restore-permission").onclick = () => {
  if (busy) return;
  void runButtonAction(element("restore-permission"), async () => {
    try {
      await authorize();
      await run({ type: "permission-restored" });
    } catch (error) {
      showMessage(error.message);
    }
  });
};
element("connect").addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy) return;
  const submitButton = element("connect").querySelector(
    'button[type="submit"]',
  );
  void runButtonAction(submitButton, async () => {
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
});
element("cancel-registration").onclick = () => {
  if (busy) return;
  void runButtonAction(element("cancel-registration"), async () => {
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
  });
};
element("editor-ticket").onclick = () => {
  if (busy) return;
  void runButtonAction(element("editor-ticket"), () =>
    run({ type: "editor-ticket" }),
  );
};
element("editor-consent").addEventListener("change", () => {
  setText(element("editor-consent-error"), "");
});
element("editor-consent").addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy) return;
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
  const submitButton = element("editor-consent").querySelector(
    'button[type="submit"]',
  );
  void runButtonAction(submitButton, () =>
    run({
      type: "editor-ticket",
      workSharingAllowed: true,
      aiAnalysisAllowed: element("ai-consent").checked,
    }),
  );
});
function requestCapturePermissionWithGuidance(inlineNoticeId) {
  if (parentChannel.embedded) {
    return requestCapturePermission(chrome.permissions, null, (visible) =>
      sendParentMessage({ capturePermissionNotice: visible }),
    );
  }
  return requestCapturePermission(chrome.permissions, element(inlineNoticeId));
}
async function finishPreSurvey() {
  if (busy || captureInProgress) return;
  await runButtonAction(element("survey-next"), async () => {
    captureInProgress = true;
    const workSharingAllowed = element("survey-share-consent").checked;
    const aiAnalysisAllowed = element("survey-ai-consent").checked;
    let captureConsent = !online && element("survey-capture-consent").checked;
    try {
      // 플로팅 UI에서 자동 캡처에 필요한 브라우저 권한을 확보한다.
      if (captureConsent)
        captureConsent = await requestCapturePermissionWithGuidance(
          "survey-capture-permission-notice",
        );
    } catch {
      captureConsent = false;
    } finally {
      captureInProgress = false;
    }
    if (!captureConsent) element("survey-capture-consent").checked = false;
    await run({
      type: "survey-next",
      consents: { workSharingAllowed, aiAnalysisAllowed, captureConsent },
    });
  });
}
element("survey-open").onclick = () => {
  if (busy || surveyState.surveyCompleted) return;
  void runButtonAction(element("survey-open"), () =>
    run({ type: "survey-open" }),
  );
};
element("pre-survey-open").onclick = () => {
  if (busy || surveyState.surveyCompleted) return;
  void runButtonAction(element("pre-survey-open"), () =>
    run({ type: "survey-open" }),
  );
};
element("post-survey-open").onclick = () => {
  if (busy || surveyState.postSurveyCompleted) return;
  void runButtonAction(element("post-survey-open"), () =>
    run({ type: "post-survey-open" }),
  );
};
element("handout-open").onclick = () => {
  if (busy) return;
  void runButtonAction(element("handout-open"), () =>
    run({ type: "handout-open" }),
  );
};
element("survey-skip").onclick = () => {
  if (busy) return;
  void runButtonAction(element("survey-skip"), () =>
    run({ type: "survey-skip" }),
  );
};
element("survey-next").onclick = () => void finishPreSurvey();
element("help").onclick = () => {
  if (busy || captureInProgress || activeHelpId) return;
  if (helpCaptureConsent === true)
    void runButtonAction(element("help"), () => run({ type: "help" }));
  else void submitHelpCaptureConsent(element("help-capture-checkbox").checked);
};
async function submitHelpCaptureConsent(accepted) {
  if (busy || captureInProgress || !connected || online || activeHelpId) return;
  await runButtonAction(element("help"), async () => {
    captureInProgress = true;
    let captureConsent = accepted;
    try {
      // 플로팅 UI의 자동 캡처에는 Chrome의 별도 권한이 필요하다.
      if (accepted)
        captureConsent = await requestCapturePermissionWithGuidance(
          "help-capture-permission-notice",
        );
    } catch {
      captureConsent = false;
    } finally {
      captureInProgress = false;
    }
    if (!captureConsent) element("help-capture-checkbox").checked = false;
    await run({ type: "help", captureConsent });
  });
}
element("cancel").onclick = () => {
  if (busy) return;
  void runButtonAction(element("cancel"), () =>
    run({ type: "cancel", id: activeHelpId }),
  );
};
element("disconnect").onclick = () => {
  if (busy) return;
  void runButtonAction(element("disconnect"), () =>
    run({ type: "disconnect" }),
  );
};
element("question").addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy || captureInProgress) return;
  const submitButton = element("question").querySelector(
    'button[type="submit"]',
  );
  void runButtonAction(submitButton, () =>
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
    ),
  );
});
element("professor-question").addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy) return;
  const submitButton = element("professor-question").querySelector(
    'button[type="submit"]',
  );
  void runButtonAction(submitButton, () =>
    run(
      {
        type: "question",
        kind: "professor",
        text: element("professor-text").value,
      },
      () => {
        element("professor-text").value = "";
      },
    ),
  );
});
element("compose-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy || captureInProgress) return;
  const isProfessor = composeKind === "professor";
  const textValue = element("compose-text").value;
  if (!isProfessor) element("text").value = textValue;
  else element("professor-text").value = textValue;
  void runButtonAction(element("compose-submit"), () =>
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
    ),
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
async function removeQuestionCapture(button) {
  if (busy || captureInProgress) return;
  await runButtonAction(button, async () => {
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
  });
}
async function attachQuestionCapture(button) {
  if (busy || captureInProgress) return;
  await runButtonAction(button, async () => {
    captureInProgress = true;
    try {
      // 플로팅 UI는 브라우저 툴바의 activeTab 권한이 없으므로 클릭 시에만 권한을 요청한다.
      if (
        window.parent !== window &&
        !(await requestCapturePermissionWithGuidance(
          button.id === "compose-capture"
            ? "compose-capture-permission-notice"
            : "question-capture-permission-notice",
        ))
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
  });
}
element("capture").onclick = () =>
  void attachQuestionCapture(element("capture"));
element("compose-capture").onclick = () =>
  void attachQuestionCapture(element("compose-capture"));
element("remove-capture").onclick = () =>
  void removeQuestionCapture(element("remove-capture"));
element("compose-remove-capture").onclick = () =>
  void removeQuestionCapture(element("compose-remove-capture"));
function runScreenShareAction(button, type) {
  if (busy || button.disabled) return;
  void runButtonAction(button, () => {
    syncDisabledControls();
    return run({
      type,
      ...(type === "share-screen"
        ? {
            expectedShareState: displayedShareState,
            expectedShareInvite: displayedShareInvite,
          }
        : {}),
    });
  });
}
element("share-screen").onclick = () =>
  runScreenShareAction(element("share-screen"), "share-screen");
element("cancel-screen-share").onclick = () =>
  runScreenShareAction(element("cancel-screen-share"), "cancel-screen-share");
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
    void runButtonAction(button, async () => {
      await run({ type: "signal", signal: nextSignal });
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
  if (!document.hidden) stateRefresh.request();
});

// 실시간 설문 완료 또는 서버 상태 변경(wake) 이벤트를 받으면 팝업 상태를 즉시 갱신한다.
chrome.runtime.onMessage?.addListener((message) => {
  if (message?.type === "survey-updated" || message?.type === "state-updated")
    stateRefresh.request();
});

// load 처리와 메시지 수신기 설치가 끝난 뒤 부모에 준비 완료를 알린다.
if (parentChannel.embedded) {
  const announceAfterLoad = () => parentChannel.announce();
  if (document.readyState === "complete") announceAfterLoad();
  else window.addEventListener("load", announceAfterLoad, { once: true });
  window.addEventListener("pagehide", () => {
    parentChannel.close();
    previousConnectionText = undefined;
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      parentChannel.announce(true);
      void run({ type: "state" });
    }
  });
}
