const PANEL_ID = "lecture-control-floating";

export function mountFloatingPanel(
  document,
  window,
  popupUrl,
  imageUrl,
  requestHelp,
) {
  document.getElementById(PANEL_ID)?.remove();
  const host = document.createElement("div");
  host.id = PANEL_ID;
  host.style.cssText =
    "all:initial!important;position:fixed!important;z-index:2147483647!important;right:16px!important;bottom:16px!important;display:block!important;width:max-content!important;max-width:calc(100vw - 32px)!important;";
  // 페이지 CSS와 입력 정보를 분리하고, 접어도 iframe의 입력 상태를 보존한다.
  const shadow = host.attachShadow({ mode: "closed" });
  const style = new window.CSSStyleSheet();
  style.replaceSync(`
    :host { color-scheme:light; }
    * { box-sizing:border-box; }
    .panel { width:min(460px,calc(100vw - 32px)); overflow:hidden; border:1px solid #ded9ed; border-radius:20px; background:#f7f6fc; box-shadow:0 4px 12px #322a6210,0 20px 48px #322a6226; font:14px/1.6 Pretendard,"Noto Sans KR","Segoe UI","Malgun Gothic",system-ui,sans-serif; color:#172135; margin-bottom:10px; }
    .panel.questions-expanded { position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); margin:0; width:min(960px,calc(100vw - 48px)); max-height:calc(100dvh - 48px); z-index:2; box-shadow:0 24px 64px #1721354d; }
    .panel.questions-expanded .toolbar { cursor:grab; user-select:none; touch-action:none; }
    .panel.questions-expanded.dragging .toolbar { cursor:grabbing; }
    .panel.questions-expanded { display:flex; flex-direction:column; height:min(810px,calc(100dvh - 48px)); min-width:min(320px,calc(100vw - 48px)); min-height:min(260px,calc(100dvh - 48px)); max-width:calc(100vw - 48px); resize:both; overflow:hidden; }
    .panel.questions-expanded .toolbar { flex:none; }
    .panel.questions-expanded iframe { flex:1; min-height:0; height:0; }
    .panel.help-expanded { position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); margin:0; z-index:2; width:min(460px,calc(100vw - 32px)); }
    .panel.help-expanded { display:flex; flex-direction:column; height:min(400px,calc(100dvh - 32px)); min-width:min(280px,calc(100vw - 32px)); min-height:min(180px,calc(100dvh - 32px)); max-height:calc(100dvh - 32px); max-width:calc(100vw - 32px); resize:both; overflow:hidden; }
    .panel.help-expanded .toolbar { flex:none; }
    .panel.help-expanded iframe { flex:1; min-height:0; height:0; }
    .backdrop { position:fixed; inset:0; background:rgba(23,33,53,.30); z-index:1; }
    .toolbar { display:flex; align-items:center; justify-content:space-between; padding:12px 18px; gap:12px; background:linear-gradient(110deg,#fff 55%,#f1edff); border-bottom:1px solid #dfd9ec; font-weight:650; }
    .handle { font-size:15px; font-weight:700; letter-spacing:-.025em; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .connection { margin-left:auto; margin-right:0; font-size:12px; font-weight:650; color:#665c80; white-space:nowrap; display:inline-flex; align-items:center; gap:6px; padding:5px 10px; border-radius:999px; background:#eae7f3; }
    .connection::before { content:""; width:7px; height:7px; border-radius:50%; background:currentColor; }
    .connection[data-connected="true"] { color:#176b59; background:#dff5ee; }
    button { cursor:pointer; font:inherit; }
    .close { border:0; border-radius:10px; width:34px; height:34px; flex:none; color:#665c80; background:#f0ebfa; font-size:20px; }
    .close:hover { background:#e5def7; color:#5940a4; }
    .quick-actions { display:flex; align-items:center; justify-content:flex-end; gap:10px; }
    .quick-help { display:grid; gap:2px; justify-items:center; border:1px solid #ded9ed; border-radius:16px; padding:10px 14px; background:#f7f6fc; color:#5940a4; box-shadow:0 4px 12px #322a6226; font:700 14px/1.4 system-ui,sans-serif; }
    .quick-help:hover { background:#eee9fb; }
    .quick-help:disabled { opacity:.75; cursor:default; }
    .quick-note { font-size:11px; font-weight:500; color:#665c80; }
    .launcher { display:block; width:76px; height:76px; border:0; padding:0; background:transparent; border-radius:50%; filter:drop-shadow(0 4px 8px #322a6240); transition:transform .15s ease; }
    .launcher:hover { transform:scale(1.06); }
    .launcher img { display:block; width:100%; height:100%; object-fit:contain; }
    button:focus-visible { outline:3px solid #8066d4; outline-offset:3px; }
    iframe { display:block; width:100%; height:min(660px,max(80px,calc(100dvh - 170px))); border:0; background:#f7f6fc; }
    [hidden] { display:none!important; }
    @media(prefers-reduced-motion:reduce) { .launcher { transition:none; } .launcher:hover { transform:none; } }
    @media(max-height:280px) { .launcher { width:44px; height:44px; } iframe { height:max(40px,calc(100dvh - 125px)); } }
  `);
  shadow.adoptedStyleSheets = [style];
  const panel = document.createElement("section");
  panel.className = "panel";
  panel.id = "lecture-control-panel";
  panel.hidden = true;
  panel.setAttribute("aria-label", "Lecture Control Tower");
  const toolbar = document.createElement("div");
  toolbar.className = "toolbar";
  const title = document.createElement("span");
  title.textContent = "Lecture Control Tower";
  title.className = "handle";
  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "close";
  closeButton.textContent = "−";
  closeButton.setAttribute("aria-label", "접기");
  const frame = document.createElement("iframe");
  frame.src = popupUrl;
  frame.title = "Lecture Control Tower";
  frame.referrerPolicy = "no-referrer";
  const launcher = document.createElement("button");
  launcher.type = "button";
  launcher.className = "launcher";
  launcher.setAttribute("aria-controls", panel.id);
  const image = document.createElement("img");
  image.src = imageUrl;
  image.alt = "";
  image.draggable = false;
  launcher.append(image);
  const actions = document.createElement("div");
  actions.className = "quick-actions";
  const quickHelp = document.createElement("button");
  quickHelp.type = "button";
  quickHelp.className = "quick-help";
  quickHelp.hidden = true;
  const quickLabel = document.createElement("span");
  quickLabel.textContent = "조교 호출";
  const quickNote = document.createElement("span");
  quickNote.className = "quick-note";
  quickNote.setAttribute("role", "status");
  quickHelp.append(quickLabel, quickNote);
  actions.append(quickHelp, launcher);
  let quickState = null;
  let requestingHelp = false;
  function renderQuickHelp() {
    quickHelp.hidden = !quickState?.available;
    quickHelp.disabled = requestingHelp;
    quickLabel.textContent = quickState?.active ? "호출 취소" : "조교 호출";
    quickNote.textContent =
      quickState?.captureAllowed === true || quickState?.active
        ? ""
        : "화면 전송 동의를 확인해 주세요";
    quickNote.hidden = !quickNote.textContent;
  }
  quickHelp.addEventListener("click", async (event) => {
    if (!event.isTrusted || requestingHelp || !quickState?.available) return;
    if ((!quickState.active && !quickState.captureAllowed) || !requestHelp) {
      if (
        !quickState.active &&
        !quickState.captureAllowed &&
        frame.contentWindow
      ) {
        // 미동의 빠른 호출은 iframe이 모달 상태를 준비한 뒤 바로 모달로 연다.
        pendingHelpModal = true;
        frame.contentWindow.postMessage({ showHelp: true }, popupOrigin);
      } else {
        setExpanded(true);
        frame.contentWindow?.postMessage({ showHelp: true }, popupOrigin);
      }
      return;
    }
    const cancel = Boolean(quickState.active);
    const requestId = quickState.requestId;
    requestingHelp = true;
    renderQuickHelp();
    try {
      const response = await requestHelp(
        cancel,
        requestId,
        quickState.serverUrl,
      );
      if (!response.ok || !response.result?.state)
        throw Error(response.error || "호출 상태를 확인해 주세요.");
      const activeRequestId = response.result.state.activeHelpRequestId;
      quickState = {
        ...quickState,
        active: Boolean(activeRequestId),
        requestId: activeRequestId,
      };
      if (response.result?.warning) setExpanded(true);
    } catch {
      setExpanded(true);
    } finally {
      requestingHelp = false;
      renderQuickHelp();
    }
  });
  const connection = document.createElement("span");
  connection.className = "connection";
  connection.textContent = "미접속";
  connection.setAttribute("role", "status");
  // 확장 프로그램 iframe에서 전달한 연결 상태만 반영한다.
  const popupOrigin =
    new URL(popupUrl, "https://example.invalid").href.match(
      /^chrome-extension:\/\/[^/]+/,
    )?.[0] ?? new URL(popupUrl, "https://example.invalid").origin;
  function updateConnection(event) {
    if (event.source !== frame.contentWindow || event.origin !== popupOrigin)
      return;
    if (typeof event.data?.helpExpanded === "boolean") {
      if (event.data.helpExpanded) {
        if (panel.hidden && !pendingHelpModal) {
          frame.contentWindow?.postMessage({ closeHelp: true }, popupOrigin);
          return;
        }
        const openingFromQuickHelp = pendingHelpModal;
        pendingHelpModal = false;
        helpExpanded = true;
        panel.classList.toggle("help-expanded", true);
        if (panel.hidden) setExpanded(true);
        else syncQuestionsModal();
        if (openingFromQuickHelp)
          frame.contentWindow?.postMessage({ focusHelp: true }, popupOrigin);
      } else {
        const fallbackExpand = pendingHelpModal && panel.hidden;
        pendingHelpModal = false;
        helpExpanded = false;
        panel.classList.toggle("help-expanded", false);
        if (!questionsExpanded) resetModalPosition();
        if (fallbackExpand) setExpanded(true);
        else syncQuestionsModal();
      }
    }
    if (typeof event.data?.questionsExpanded === "boolean") {
      questionsExpanded = event.data.questionsExpanded;
      panel.classList.toggle("questions-expanded", questionsExpanded);
      if (!questionsExpanded) resetModalPosition();
      syncQuestionsModal();
    }
    if (
      questionsExpanded &&
      event.data?.modalDrag &&
      Number.isFinite(event.data.modalDrag.dx) &&
      Number.isFinite(event.data.modalDrag.dy)
    ) {
      moveExpandedPanelBy(event.data.modalDrag.dx, event.data.modalDrag.dy);
    }
    if (
      event.data?.quickHelp &&
      typeof event.data.quickHelp.available === "boolean"
    ) {
      quickState = event.data.quickHelp;
      renderQuickHelp();
    }
    const status = event.data?.connectionStatus;
    if (
      typeof status === "string" &&
      /^(미접속|접속 확인 대기 중|연결 해제 대기 중|(현장|온라인) \d+번(?: · 확인 중)?)$/.test(
        status,
      )
    ) {
      connection.textContent = status;
      connection.setAttribute(
        "data-connected",
        String(/^(현장|온라인) \d+번$/.test(status)),
      );
    }
  }
  window.addEventListener("message", updateConnection);
  toolbar.append(title, closeButton);
  toolbar.append(connection);
  connection.style.order = "1";
  closeButton.style.order = "2";
  const backdrop = document.createElement("div");
  backdrop.className = "backdrop";
  backdrop.hidden = true;
  backdrop.addEventListener("click", () => {
    frame.contentWindow?.postMessage({ closeModal: true }, popupOrigin);
    setExpanded(false);
  });
  panel.append(toolbar, frame);
  shadow.append(panel, actions, backdrop);
  document.documentElement.append(host);

  let questionsExpanded = false;
  let helpExpanded = false;
  let pendingHelpModal = false;
  let dragging = false;
  let dragPointerId = null;
  let lastPointerX = 0;
  let lastPointerY = 0;

  function resetModalPosition() {
    panel.classList.toggle("dragging", false);
    panel.style.left = "";
    panel.style.top = "";
    panel.style.transform = "";
    panel.style.width = "";
    panel.style.height = "";
  }
  function moveExpandedPanelBy(dx, dy) {
    if (
      !questionsExpanded ||
      panel.hidden ||
      typeof panel.getBoundingClientRect !== "function"
    )
      return;
    const rect = panel.getBoundingClientRect();
    const maxLeft = Math.max(0, (window.innerWidth || rect.right) - rect.width);
    const maxTop = Math.max(
      0,
      (window.innerHeight || rect.bottom) - rect.height,
    );
    const nextLeft = Math.min(Math.max(0, rect.left + dx), maxLeft);
    const nextTop = Math.min(Math.max(0, rect.top + dy), maxTop);
    panel.style.transform = "none";
    panel.style.left = `${nextLeft}px`;
    panel.style.top = `${nextTop}px`;
  }
  function onPointerMove(event) {
    if (!dragging || event.pointerId !== dragPointerId) return;
    const dx = event.clientX - lastPointerX;
    const dy = event.clientY - lastPointerY;
    lastPointerX = event.clientX;
    lastPointerY = event.clientY;
    moveExpandedPanelBy(dx, dy);
  }
  function endDrag(event) {
    if (!dragging || (event && event.pointerId !== dragPointerId)) return;
    dragging = false;
    dragPointerId = null;
    panel.classList.toggle("dragging", false);
  }
  toolbar.addEventListener("pointerdown", (event) => {
    if (!questionsExpanded || panel.hidden) return;
    if (event.button !== undefined && event.button !== 0) return;
    if (event.target === closeButton) return;
    dragging = true;
    dragPointerId = event.pointerId;
    lastPointerX = event.clientX;
    lastPointerY = event.clientY;
    panel.classList.toggle("dragging", true);
  });
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", endDrag);
  window.addEventListener("pointercancel", endDrag);

  function syncQuestionsModal() {
    backdrop.hidden = panel.hidden || !(questionsExpanded || helpExpanded);
  }
  function setExpanded(expanded) {
    pendingHelpModal = false;
    panel.hidden = !expanded;
    frame.contentWindow?.postMessage(
      { panelExpanded: Boolean(expanded) },
      popupOrigin,
    );
    if (!expanded) {
      endDrag();
      if (helpExpanded) {
        helpExpanded = false;
        panel.classList.toggle("help-expanded", false);
        resetModalPosition();
        frame.contentWindow?.postMessage({ closeHelp: true }, popupOrigin);
      }
    }
    syncQuestionsModal();
    launcher.setAttribute("aria-expanded", String(expanded));
    launcher.setAttribute(
      "aria-label",
      expanded ? "Lecture Control Tower 접기" : "Lecture Control Tower 펼치기",
    );
  }
  // Shadow DOM 내부 클릭은 유지하고 외부 페이지 클릭만 접는다.
  function handleOutsideClick(event) {
    if (!panel.hidden && !event.composedPath().includes(host)) {
      setExpanded(false);
    }
  }
  document.addEventListener("click", handleOutsideClick, true);
  setExpanded(false);
  launcher.addEventListener("click", () => setExpanded(panel.hidden));
  closeButton.addEventListener("click", () => {
    setExpanded(false);
    launcher.focus();
  });
  function dispose() {
    document.removeEventListener("click", handleOutsideClick, true);
    window.removeEventListener("message", updateConnection);
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", endDrag);
    window.removeEventListener("pointercancel", endDrag);
    host.remove();
  }
  dispose.setVisible = (visible) => {
    host.style.setProperty("display", visible ? "block" : "none", "important");
    if (!visible) setExpanded(false);
  };
  return dispose;
}
