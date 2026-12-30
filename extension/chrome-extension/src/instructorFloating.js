function instructorStyles(window) {
  const stylesheet = new window.CSSStyleSheet();
  stylesheet.replaceSync(`
    .launcher { display:block;width:76px;height:76px;border:0;padding:0;background:transparent;border-radius:50%;cursor:pointer;filter:drop-shadow(0 4px 8px #322a6240);margin-left:auto; }
    .launcher img { display:block;width:100%;height:100%;object-fit:contain; }
    .launcher:focus-visible { outline:3px solid #8066d4;outline-offset:3px; }
    :host { display:block; }
    .card { margin-bottom:10px; }
    :host(.instructor-popup) .card { width:100%; margin-bottom:0; max-height:none; }
    :host { color-scheme: light; }
    * { box-sizing: border-box; }
    .card { display:grid;grid-template-columns:repeat(3,minmax(0,1fr));align-items:center;gap:10px;
      padding:13px 14px;border:1px solid #dfd9ec;border-radius:12px;background:#fff;
      box-shadow:0 1px 3px #30234e08,0 4px 14px #30234e16;
      color:#242238;font:14px/1.4 Pretendard,"Noto Sans KR","Segoe UI","Malgun Gothic",sans-serif;
      width: min(410px,calc(100vw - 32px));max-height:calc(100vh - 32px);overflow-y:auto; }
    strong { display:flex;align-items:center;gap:5px;font-size:15px;white-space:nowrap; }
    svg { color:#5940a4;flex-shrink:0; }
    .item { display:flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;
      padding:8px 6px;border-radius:10px;font-weight:500; }
    .item i { width:11px;height:11px;border-radius:50%;background:var(--lamp);flex-shrink:0; }
    .item b { font-variant-numeric:tabular-nums;margin-left:2px; }
    .green { --lamp:#25b583;background:#e6f8f1;color:#116b50; }
    .yellow { --lamp:#ffb51d;background:#fff6df;color:#895408; }
    .red { --lamp:#f66560;background:#fff0ef;color:#ae393c; }
    .total { grid-column:2/4;display:flex;align-items:center;justify-content:flex-end;gap:8px;color:#666277;font-size:13px;white-space:nowrap; }
    progress { width:54px;height:7px;border-radius:8px;overflow:hidden;border:0;background:#ece7f5;appearance:none; }
    progress::-webkit-progress-bar { background:#ece7f5; } progress::-webkit-progress-value { background:#5940a4;border-radius:8px; }
    .notice { grid-column:1/4;color:#666277;font-size:12px; }
    .questions { grid-column:1/-1;display:grid;gap:8px;border:0;border-top:1px solid #ece7f5;padding:12px 0 0;
      background:transparent;text-align:left;font:inherit;color:inherit;cursor:pointer;width:100%; }
    .questions:focus-visible { outline:2px solid #5940a4;outline-offset:3px; }
    .survey-link { grid-column:1/-1; border:1px solid #e5dff1; border-radius:9px; background:#faf8fe; color:#5940a4; padding:9px; cursor:pointer; font:inherit; font-weight:600; }
    .survey-link:hover:not(:disabled) { background:#f0ebfa; }
    .survey-link:disabled { opacity:.5; cursor:not-allowed; }
    .survey-link[data-loading="true"] { display:inline-flex; align-items:center; justify-content:center; gap:8px; }
    .survey-link[data-loading="true"]::before,
    .questions[data-loading="true"] .question-heading::before { content:""; width:13px; height:13px; flex:none; border-radius:50%; border:2px solid currentColor; border-top-color:transparent; animation:lct-spin .7s linear infinite; }
    @keyframes lct-spin { to { transform:rotate(360deg); } }
    @media(prefers-reduced-motion:reduce) { .survey-link[data-loading="true"]::before, .questions[data-loading="true"] .question-heading::before { animation-duration:1.8s; } }
    .question-heading { font-size:13px;color:#5940a4; }
    .question { padding:11px 12px;border:1px solid #e5dff1;background:#faf8fe;border-radius:10px;
      white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;line-height:1.6;
      display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden; }
    [hidden] { display:none!important; }
    @media(max-width:280px) { .card{grid-template-columns:1fr}.total,.notice{grid-column:1}.total{justify-content:flex-start}.item b{width:auto} }
    @media(max-width:430px) { .card{gap:8px 5px;padding:12px}.total{font-size:12px}progress{display:none}.item{font-size:12px;gap:3px;flex-wrap:wrap}.item b{width:100%;text-align:center;margin:0}strong{font-size:14px} }
  `);
  return stylesheet;
}

function createInstructorCard(
  document,
  sendMessage = (message) => chrome.runtime.sendMessage(message),
) {
  // 기존 대시보드의 신호 색상, 명칭, 집계 및 응답률을 그대로 사용
  const card = document.createElement("section");
  card.className = "card";
  card.setAttribute("aria-label", "실시간 수업 신호");
  const heading = document.createElement("strong");
  const svgNamespace = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(svgNamespace, "svg");
  for (const [key, value] of Object.entries({
    width: "17",
    height: "17",
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  }))
    icon.setAttribute(key, value);
  const path = document.createElementNS(svgNamespace, "path");
  path.setAttribute(
    "d",
    "M16.24 7.76a6 6 0 0 1 0 8.48m-8.48 0a6 6 0 0 1 0-8.48m11.31-2.83a10 10 0 0 1 0 14.14m-14.14 0a10 10 0 0 1 0-14.14",
  );
  const circle = document.createElementNS(svgNamespace, "circle");
  for (const [key, value] of Object.entries({ cx: "12", cy: "12", r: "2" }))
    circle.setAttribute(key, value);
  icon.append(path, circle);
  heading.append(icon, "수업 신호");
  const totalContainer = document.createElement("span");
  totalContainer.className = "total";
  const progress = document.createElement("progress");
  progress.max = 1;
  progress.value = 0;
  progress.setAttribute("aria-label", "수업 신호 응답률");
  const total = document.createElement("span");
  total.textContent = "—";
  totalContainer.append(progress, total);
  card.append(heading, totalContainer);
  const counts = [];
  for (const [level, label] of Object.entries({
    green: "좋아요",
    yellow: "빨라요",
    red: "막혔어요",
  })) {
    const item = document.createElement("span");
    item.className = "item " + level;
    const count = document.createElement("b");
    count.dataset.level = level;
    count.textContent = "—";
    item.append(document.createElement("i"), label, count);
    card.append(item);
    counts.push(count);
  }
  const notice = document.createElement("span");
  notice.className = "notice";
  notice.setAttribute("role", "status");
  notice.hidden = true;
  card.append(notice);
  const questions = document.createElement("button");
  questions.type = "button";
  questions.className = "questions";
  questions.setAttribute("aria-label", "조교가 전달한 질문");
  questions.setAttribute("aria-live", "polite");
  questions.hidden = true;
  let actionEnabled = false;
  let questionsLoading = false;
  let surveysLoading = false;
  function syncActionButtons() {
    questions.disabled = !actionEnabled || questionsLoading;
    questions.setAttribute("data-loading", String(questionsLoading));
    questions.setAttribute("aria-busy", String(questionsLoading));
    surveys.disabled = !actionEnabled || surveysLoading;
    surveys.setAttribute("data-loading", String(surveysLoading));
    surveys.setAttribute("aria-busy", String(surveysLoading));
  }
  questions.onclick = async () => {
    if (questionsLoading || !actionEnabled) return;
    questionsLoading = true;
    syncActionButtons();
    try {
      const response = await sendMessage({
        type: "instructor-questions-open",
      });
      if (!response?.ok)
        throw Error(response?.error || "질문 페이지를 열지 못했습니다.");
    } catch (error) {
      notice.hidden = false;
      notice.textContent = error.message;
    } finally {
      questionsLoading = false;
      syncActionButtons();
    }
  };
  const surveys = document.createElement("button");
  surveys.type = "button";
  surveys.className = "survey-link";
  surveys.textContent = "실시간 설문 결과";
  surveys.onclick = async () => {
    if (surveysLoading || !actionEnabled) return;
    surveysLoading = true;
    syncActionButtons();
    try {
      const response = await sendMessage({
        type: "instructor-surveys-open",
      });
      if (!response?.ok)
        throw Error(response?.error || "설문 결과를 열지 못했습니다.");
    } catch (error) {
      notice.hidden = false;
      notice.textContent = error.message;
    } finally {
      surveysLoading = false;
      syncActionButtons();
    }
  };
  card.append(surveys);
  card.append(questions);
  let previousQuestions = "";
  function render(state) {
    if (state.status === "signed-out") {
      questions.replaceChildren();
      questions.hidden = true;
      previousQuestions = "";
      actionEnabled = false;
      syncActionButtons();
      for (const element of counts) element.textContent = "—";
      total.textContent = "미접속";
      progress.hidden = true;
      notice.hidden = true;
      return;
    }
    const selected = state.snapshot?.questions ?? [];
    const latest = selected.at(-1);
    const nextQuestions = `${selected.length}\0${latest?.id ?? ""}\0${latest?.text ?? ""}`;
    if (previousQuestions !== nextQuestions) {
      const title = document.createElement("strong");
      title.className = "question-heading";
      title.textContent = `대기 질문 ${selected.length}개 · 전체 보기 →`;
      const cards = selected.slice(-1).map((question) => {
        const item = document.createElement("div");
        item.className = "question";
        // 수강생 입력은 HTML로 해석하지 않는다.
        item.textContent = question.text;
        return item;
      });
      questions.replaceChildren(title, ...cards);
      previousQuestions = nextQuestions;
    }
    questions.hidden = false;
    actionEnabled = ["connected", "fallback"].includes(state.status);
    syncActionButtons();
    for (const element of counts)
      element.textContent = state.snapshot
        ? state.snapshot.counts[element.dataset.level] + "명"
        : "—";
    total.textContent = state.snapshot
      ? state.snapshot.responded +
        "명 응답 · 접속 " +
        state.snapshot.connected +
        "명"
      : "연결 대기 중";
    progress.max = state.snapshot?.connected || 1;
    progress.value = state.snapshot?.responded || 0;
    progress.hidden = !state.snapshot;
    notice.hidden = state.status === "connected";
    notice.textContent =
      state.status === "fallback"
        ? "실시간 연결 복구 중 · HTTP 조회"
        : state.status === "permission-required"
          ? "서버 접근 권한 필요"
          : "서버 연결 복구 중";
  }
  return { card, render };
}

// 플로팅과 팝업은 동일한 강사 카드와 실시간 구독을 사용한다.
function subscribeInstructor(window, render, onDisconnect) {
  let disposed = false;
  let port;
  let retry;
  let retryDelay = 1000;
  function subscribe() {
    if (disposed) return;
    try {
      port = chrome.runtime.connect({ name: "instructor-signals" });
      port.onMessage.addListener((state) => {
        retryDelay = 1000;
        render(state);
      });
      port.onDisconnect.addListener(() => {
        if (disposed) return;
        void chrome.runtime.lastError;
        onDisconnect();
        if (chrome.runtime?.id) {
          window.clearTimeout(retry);
          retry = window.setTimeout(subscribe, retryDelay);
          retryDelay = Math.min(retryDelay * 2, 10_000);
        } else dispose();
      });
    } catch {
      onDisconnect();
      dispose();
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    window.clearTimeout(retry);
    try {
      port?.disconnect();
    } catch {
      /* 이전 확장 컨텍스트 종료 */
    }
  }
  subscribe();
  return dispose;
}

export function mountInstructorPanel(document, window, host, sendMessage) {
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  shadow.adoptedStyleSheets = [instructorStyles(window)];
  const { card, render } = createInstructorCard(document, sendMessage);
  shadow.replaceChildren(card);
  render({ status: "reconnecting", snapshot: null });
  const unsubscribe = subscribeInstructor(window, render, () =>
    render({ status: "reconnecting", snapshot: null }),
  );
  return () => {
    unsubscribe();
    shadow.replaceChildren();
  };
}

export function mountInstructorSignals(document, window, onRoleChange) {
  const hostId = "lct-instructor-signals";
  document.getElementById(hostId)?.remove();
  const host = document.createElement("div");
  host.id = hostId;
  host.style.cssText =
    "all:initial!important;position:fixed!important;right:16px!important;bottom:16px!important;z-index:2147483647!important;display:none!important;max-width:calc(100vw - 32px)!important";
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.adoptedStyleSheets = [instructorStyles(window)];
  const { card, render: renderCard } = createInstructorCard(document);
  const launcher = document.createElement("button");
  launcher.type = "button";
  launcher.className = "launcher";
  launcher.setAttribute("aria-label", "교수님 플로팅 열기");
  launcher.setAttribute("aria-expanded", "false");
  const mascot = document.createElement("img");
  mascot.src = chrome.runtime.getURL("assistant.webp");
  mascot.alt = "";
  launcher.append(mascot);
  card.hidden = true;
  launcher.onclick = () => {
    card.hidden = !card.hidden;
    launcher.setAttribute("aria-expanded", String(!card.hidden));
    launcher.setAttribute(
      "aria-label",
      card.hidden ? "교수님 플로팅 열기" : "교수님 플로팅 접기",
    );
  };
  shadow.append(card, launcher);
  function render(state) {
    const active = state.status !== "signed-out";
    onRoleChange(active);
    renderCard(state);
    if (!active) {
      card.hidden = true;
      launcher.setAttribute("aria-expanded", "false");
      launcher.setAttribute("aria-label", "교수님 플로팅 열기");
    }
    host.style.setProperty("display", active ? "block" : "none", "important");
  }
  document.documentElement.append(host);
  // 브라우저 전체 화면 요소에서도 가능한 경우 수업 신호를 표시
  function handleFullscreen() {
    const target = document.fullscreenElement;
    if (target && !["VIDEO", "IFRAME"].includes(target.tagName))
      target.append(host);
    else document.documentElement.append(host);
  }
  document.addEventListener("fullscreenchange", handleFullscreen);
  const unsubscribe = subscribeInstructor(window, render, () =>
    host.style.setProperty("display", "none", "important"),
  );
  return () => {
    unsubscribe();
    document.removeEventListener("fullscreenchange", handleFullscreen);
    host.remove();
  };
}
