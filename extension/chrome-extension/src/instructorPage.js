import { renderSurveyResults } from "./instructorSurveyView.js";
import {
  authorizeStudentServer,
  ENVIRONMENT_KEY,
  readEnvironment,
  resolveStudentServer,
} from "./server-config.js";

const element = (id) => document.getElementById(id);
const environment = await readEnvironment();
const serverUrl = resolveStudentServer(environment);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[ENVIRONMENT_KEY]) location.reload();
});
let status = "signed-out";
let questions = [];
let filter = "pending";
let loading = false;
let refreshAgain = false;
let generation = 0;
let previousPending = null;
let view = location.hash === "#surveys" ? "surveys" : "questions";
let surveyPhase = "survey";
let displayedSurveyPhase = null;
let displayedSurveyTitle = "";
let displayedSurveySignature = "";
let surveyLoading = false;
let surveyRefreshAgain = false;
let surveyRequestRevision = 0;
let previousSurveyRevision;
const completing = new Set();
const live = () => ["connected", "fallback"].includes(status);

async function send(type, body = {}) {
  const response = await chrome.runtime.sendMessage({
    type,
    ...body,
    serverUrl,
  });
  if (!response?.ok)
    throw Error(response?.error || "확장 프로그램 연결을 확인하세요.");
  return response.result;
}
function showError(error = "") {
  element("error").hidden = !error;
  element("error").textContent = error;
}
function time(value) {
  return new Date(value).toLocaleString("ko-KR", { hour12: false });
}
function render() {
  const signedOut = status === "signed-out";
  element("login-panel").hidden = !signedOut;
  element("instructor-navigation").hidden = signedOut;
  element("questions-panel").hidden = signedOut || view !== "questions";
  element("surveys-panel").hidden = signedOut || view !== "surveys";
  element("questions-view").setAttribute(
    "aria-pressed",
    String(view === "questions"),
  );
  element("surveys-view").setAttribute(
    "aria-pressed",
    String(view === "surveys"),
  );
  element("pre-results").setAttribute(
    "aria-pressed",
    String(surveyPhase === "survey"),
  );
  element("post-results").setAttribute(
    "aria-pressed",
    String(surveyPhase === "evaluation"),
  );
  element("survey-refresh").disabled = !live() || surveyLoading;
  element("connection").textContent = signedOut
    ? "미접속"
    : status === "connected"
      ? "서버 연결됨"
      : status === "fallback"
        ? "연결 복구 중 · HTTP 조회"
        : status === "permission-required"
          ? "서버 접근 권한 필요"
          : "서버 연결 복구 중";
  element("connection").dataset.live = String(live());
  element("restore-permission").hidden = status !== "permission-required";
  element("refresh").disabled = !live() || loading;
  const pending = questions.filter((question) => !question.answeredAt);
  const completed = questions.filter((question) => question.answeredAt);
  element("pending-tab").textContent = `대기 질문 ${pending.length}개`;
  element("completed-tab").textContent = `완료 기록 ${completed.length}개`;
  element("pending-tab").setAttribute(
    "aria-pressed",
    String(filter === "pending"),
  );
  element("completed-tab").setAttribute(
    "aria-pressed",
    String(filter === "completed"),
  );
  const visible =
    filter === "pending"
      ? pending
      : [...completed].sort((a, b) => b.answeredAt.localeCompare(a.answeredAt));
  const cards = visible.map((question, index) => {
    const card = document.createElement("article");
    card.className = "card";
    const meta = document.createElement("div");
    meta.className = "question-meta";
    const number = document.createElement("strong");
    number.textContent = `질문 ${index + 1}`;
    const date = document.createElement("time");
    date.dateTime = question.presentedAt;
    date.textContent = `전달 ${time(question.presentedAt)}`;
    const badge = document.createElement("span");
    badge.className =
      "question-status" + (question.answeredAt ? " completed" : "");
    badge.textContent = question.answeredAt ? "답변 완료" : "대기 중";
    meta.append(number, date, badge);
    const text = document.createElement("p");
    text.className = "question-text";
    text.textContent = question.text;
    const footer = document.createElement("div");
    footer.className = "question-footer";
    if (question.answeredAt) {
      const done = document.createElement("small");
      done.textContent = `완료 ${time(question.answeredAt)}`;
      footer.append(done);
    } else {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = completing.has(question.id)
        ? "처리 중"
        : "답변 완료";
      button.disabled = !live() || completing.has(question.id);
      button.onclick = () => void complete(question);
      footer.append(button);
    }
    card.append(meta, text, footer);
    return card;
  });
  element("question-list").replaceChildren(...cards);
  element("empty").hidden = visible.length > 0 || loading;
  element("empty").querySelector("h3").textContent =
    filter === "pending"
      ? "대기 중인 질문이 없습니다."
      : "완료한 질문이 없습니다.";
  element("empty").querySelector("p").textContent =
    filter === "pending"
      ? "조교가 질문을 전달하면 여기에 표시됩니다."
      : "답변 완료한 질문은 이곳에 기록됩니다.";
}
async function refresh() {
  if (!live()) return;
  if (loading) {
    refreshAgain = true;
    return;
  }
  loading = true;
  const current = generation;
  render();
  try {
    const result = await send("instructor-questions-list");
    if (generation !== current) return;
    if (!Array.isArray(result.questions))
      throw Error("질문 목록을 확인할 수 없습니다.");
    questions = result.questions;
  } catch (error) {
    if (generation === current) showError(error.message);
  } finally {
    loading = false;
    render();
    if (refreshAgain) {
      refreshAgain = false;
      void refresh();
    }
  }
}
function surveyPhaseLabel(phase) {
  return phase === "evaluation" ? "강의 후 설문" : "강의 전 설문";
}

function displayedSurveyLabel() {
  return displayedSurveyTitle
    ? `${displayedSurveyTitle} · ${surveyPhaseLabel(displayedSurveyPhase)}`
    : "";
}

async function refreshSurveys() {
  if (!live() || view !== "surveys") return;
  if (surveyLoading) {
    surveyRefreshAgain = true;
    return;
  }
  const currentGeneration = generation;
  const currentRevision = surveyRequestRevision;
  const requestedPhase = surveyPhase;
  surveyLoading = true;
  element("survey-results").setAttribute("aria-busy", "true");
  // 조회 중 기존 결과를 유지하되 어떤 설문이 표시되어 있는지 명시한다.
  const previousLabel = displayedSurveyLabel();
  element("survey-status").textContent = previousLabel
    ? `${previousLabel} · ${surveyPhaseLabel(requestedPhase)} 조회 중`
    : `${surveyPhaseLabel(requestedPhase)} 조회 중`;
  render();
  try {
    const result = await send("instructor-survey-results", {
      phase: requestedPhase,
    });
    if (
      generation !== currentGeneration ||
      surveyRequestRevision !== currentRevision
    )
      return;
    if (
      result?.current !== true ||
      result.evaluation !== (requestedPhase === "evaluation") ||
      typeof result.courseTitle !== "string" ||
      !Array.isArray(result?.questions) ||
      !Array.isArray(result?.comments)
    )
      throw Error("설문 결과를 확인할 수 없습니다.");
    const signature = JSON.stringify(result);
    if (signature !== displayedSurveySignature) {
      renderSurveyResults(document, element("survey-results"), result);
      displayedSurveySignature = signature;
    }
    displayedSurveyPhase = requestedPhase;
    displayedSurveyTitle = result.courseTitle;
    element("survey-status").textContent = displayedSurveyLabel();
  } catch (error) {
    if (
      generation === currentGeneration &&
      surveyRequestRevision === currentRevision
    ) {
      element("survey-status").textContent = previousLabel
        ? `${previousLabel} · 갱신 실패: ${error.message}`
        : error.message;
    }
  } finally {
    surveyLoading = false;
    element("survey-results").setAttribute("aria-busy", "false");
    render();
    if (surveyRefreshAgain) {
      surveyRefreshAgain = false;
      void refreshSurveys();
    }
  }
}

function changeSurveySelection() {
  surveyRequestRevision++;
  render();
  void refreshSurveys();
}

function changeView(nextView) {
  view = nextView;
  location.hash = view === "surveys" ? "surveys" : "questions";
  showError();
  render();
  if (view === "surveys") void refreshSurveys();
  else void refresh();
}
element("questions-view").onclick = () => changeView("questions");
element("surveys-view").onclick = () => changeView("surveys");
element("pre-results").onclick = () => {
  if (surveyPhase === "survey") return;
  surveyPhase = "survey";
  changeSurveySelection();
};
element("post-results").onclick = () => {
  if (surveyPhase === "evaluation") return;
  surveyPhase = "evaluation";
  changeSurveySelection();
};
element("survey-refresh").onclick = () => void refreshSurveys();
window.addEventListener("hashchange", () => {
  const nextView = location.hash === "#surveys" ? "surveys" : "questions";
  if (nextView !== view) changeView(nextView);
});

async function complete(question) {
  if (!live() || completing.has(question.id)) return;
  completing.add(question.id);
  showError();
  render();
  try {
    await send("instructor-question-complete", {
      id: question.id,
      expectedRevision: question.presentationRevision,
    });
    await refresh();
  } catch (error) {
    showError(error.message);
    await refresh();
  } finally {
    completing.delete(question.id);
    render();
  }
}
element("pending-tab").onclick = () => {
  filter = "pending";
  render();
};
element("completed-tab").onclick = () => {
  filter = "completed";
  render();
};
element("refresh").onclick = () => {
  showError();
  void refresh();
};
element("logout").onclick = async () => {
  try {
    await send("disconnect");
  } catch (error) {
    showError(error.message);
  }
};
element("login").onsubmit = async (event) => {
  event.preventDefault();
  const button = element("login").querySelector("button");
  button.disabled = true;
  showError();
  try {
    await authorizeStudentServer(chrome.permissions, environment);
    await send("connect", { mode: "instructor", code: element("code").value });
    element("code").value = "";
  } catch (error) {
    showError(error.message);
  } finally {
    button.disabled = false;
  }
};
element("restore-permission").onclick = async () => {
  try {
    await authorizeStudentServer(chrome.permissions, environment);
    await send("permission-restored");
  } catch (error) {
    showError(error.message);
  }
};
let port;
function subscribe() {
  try {
    port = chrome.runtime.connect({ name: "instructor-signals" });
    port.onMessage.addListener((state) => {
      reconnectDelay = 1000;
      const wasLive = live();
      status = state.status;
      if (status === "signed-out" || status === "permission-required") {
        generation++;
        questions = [];
        previousPending = null;
        previousSurveyRevision = undefined;
        displayedSurveyPhase = null;
        displayedSurveyTitle = "";
        displayedSurveySignature = "";
        element("survey-results").replaceChildren();
        element("survey-status").textContent = "";
      }
      const pending = JSON.stringify(state.snapshot?.questions ?? []);
      const surveyRevision = state.snapshot?.surveyRevision;
      const surveyChanged = surveyRevision !== previousSurveyRevision;
      previousSurveyRevision = surveyRevision;
      render();
      if (live() && view === "surveys" && (!wasLive || surveyChanged))
        void refreshSurveys();
      if (live() && (!wasLive || pending !== previousPending)) {
        previousPending = pending;
        void refresh();
      }
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (pageHidden || !chrome.runtime?.id) return;
      status = "reconnecting";
      render();
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(subscribe, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
    });
  } catch {
    showError("확장 프로그램을 새로고침한 뒤 이 페이지를 다시 열어주세요.");
  }
}
let reconnectDelay = 1000;
let reconnectTimer = null;
let pageHidden = false;
window.addEventListener("pagehide", () => {
  pageHidden = true;
  clearTimeout(reconnectTimer);
  try {
    port?.disconnect();
  } catch {
    /* ignore */
  }
  port = null;
});
window.addEventListener("pageshow", (event) => {
  if (!event.persisted || !pageHidden) return;
  pageHidden = false;
  reconnectDelay = 1000;
  subscribe();
});
subscribe();
