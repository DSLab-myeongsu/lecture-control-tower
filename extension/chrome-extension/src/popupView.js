// 서버에서 재연결 토큰을 유지하는 경우 수동 연동 대신 상태만 표시한다.
export function editorLinkView(state, previouslyLinked, editorConsent) {
  const connected = state.editorConnected === true;
  const reconnecting = !connected && state.editorReconnectPending === true;
  const shareAllowed = editorConsent?.workSharingAllowed === true;
  const aiAllowed = editorConsent?.aiAnalysisAllowed === true;
  const showConsent = !reconnecting && !(shareAllowed && aiAllowed);
  const wasLinked =
    previouslyLinked || state.editorPreviouslyConnected === true;
  return {
    status: connected
      ? "연동됨"
      : reconnecting
        ? "VS Code 재연결 시도 중"
        : "미연동",
    showConsent,
    showTicket: !connected && !reconnecting && !showConsent,
    ticketText: wasLinked ? "VS Code 재연결" : "VS Code 연결",
    consentText: wasLinked ? "동의 및 재연결" : "동의 및 연결",
  };
}

// 저장된 동의만 숨기고 아직 제출하지 않은 선택은 유지한다.
export function renderSurveyConsents(
  document,
  editorConsent,
  helpCaptureConsent,
  online = false,
) {
  const consentItems = [
    ["survey-share-consent", editorConsent?.workSharingAllowed === true],
    ["survey-ai-consent", editorConsent?.aiAnalysisAllowed === true],
    ["survey-capture-consent", online === true || helpCaptureConsent === true],
  ];
  for (const [id, hidden] of consentItems) {
    const checkbox = document.getElementById(id);
    checkbox.closest("label").hidden = hidden;
    if (hidden) checkbox.checked = false;
  }
  document.getElementById("survey-consents").hidden = consentItems.every(
    ([, hidden]) => hidden,
  );
}

// 아직 동의하지 않은 항목에 맞춰 연동 안내를 표시한다.
export function editorConsentNote(workSharingAllowed, aiAnalysisAllowed) {
  if (!workSharingAllowed && !aiAnalysisAllowed)
    return "VS Code 연동에는 실습 정보 공유 동의가 필요하며, 외부 AI 분석 동의는 선택 사항입니다. 동의하지 않아도 조교 호출과 질의응답은 이용할 수 있습니다.";
  if (!workSharingAllowed)
    return "VS Code 연동에는 실습 정보 공유 동의가 필요합니다. 동의하지 않아도 조교 호출과 질의응답은 이용할 수 있습니다.";
  if (!aiAnalysisAllowed)
    return "외부 AI 분석에 동의하지 않아도 VS Code 연동과 조교 호출, 질의응답을 이용할 수 있습니다.";
  return "";
}

export function setText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

export function setAttribute(element, attribute, value) {
  if (element.getAttribute(attribute) !== value)
    element.setAttribute(attribute, value);
}

export function createQuestionList(document, list) {
  let records = new Map();
  let order = [];

  function render(questions) {
    if (!Array.isArray(questions)) return;
    if (questions.length === 0) {
      setText(list, "보낸 질문이 없습니다.");
      records.clear();
      order = [];
      return;
    }

    const nextOrder = questions.map((question) => question.id);
    const orderChanged =
      order.length !== nextOrder.length ||
      nextOrder.some((id, index) => id !== order[index]);
    const nextRecords = new Map();
    for (const question of questions) {
      let record = records.get(question.id);
      if (!record) {
        const article = document.createElement("article");
        const recipient = document.createElement("strong");
        const title = document.createElement("p");
        const state = document.createElement("small");
        const answer = document.createElement("p");
        article.append(recipient, title, state, answer);
        record = { article, recipient, title, state, answer };
      }
      // 사용자 입력은 HTML로 해석하지 않으며 변경된 텍스트만 갱신한다.
      setText(
        record.recipient,
        question.kind === "professor" ? "강사 질문" : "조교 질문",
      );
      setText(record.title, question.text);
      setText(
        record.state,
        question.answeredAt
          ? "답변 완료"
          : question.kind === "professor"
            ? question.presentedAt
              ? "강사에게 전달됨"
              : "전달 대기"
            : "답변 대기",
      );
      setText(record.answer, question.answer ?? "");
      nextRecords.set(question.id, record);
    }
    if (orderChanged) {
      const scrollPosition = list.scrollTop;
      list.replaceChildren(
        ...Array.from(nextRecords.values(), (record) => record.article),
      );
      list.scrollTop = scrollPosition;
    }
    records = nextRecords;
    order = nextOrder;
  }
  render.reset = () => {
    records.clear();
    order = [];
    if (list.firstChild) list.replaceChildren();
  };
  return render;
}

// 연결·설문 화면 전환 시에만 이전 화면의 스크롤 위치를 초기화한다.
export function createPopupScrollReset(window) {
  let previousView = "join";

  return (data) => {
    const nextView = !data.connected
      ? "join"
      : data.role === "instructor"
        ? "instructor"
        : data.surveyPending
          ? "survey"
          : data.state
            ? "connected"
            : null;
    // 일시적인 실습 상태 조회 실패나 동일 화면의 주기적 갱신은 무시한다.
    if (!nextView || nextView === previousView) return;
    previousView = nextView;
    window.requestAnimationFrame(() => {
      window.scrollTo({ top: 0, left: 0, behavior: "instant" });
    });
  };
}

// 비동기 작업 진행 중 버튼의 로딩 표시와 중복 클릭 방지를 일관되게 관리한다.
export function createButtonLoadingManager() {
  const active = new WeakSet();
  return {
    isLoading(button) {
      return Boolean(button && active.has(button));
    },
    async run(button, task) {
      if (!button) return await task();
      if (active.has(button)) return undefined;
      active.add(button);
      button.disabled = true;
      setAttribute(button, "data-loading", "true");
      setAttribute(button, "aria-busy", "true");
      try {
        return await task();
      } finally {
        active.delete(button);
        setAttribute(button, "data-loading", "false");
        setAttribute(button, "aria-busy", "false");
        button.disabled = false;
      }
    },
  };
}

// 사용자 클릭의 권한 요청 흐름을 유지하며 응답이 올 때까지만 안내한다.
export async function requestCapturePermission(
  permissions,
  notice,
  onVisibilityChange,
) {
  if (notice) notice.hidden = false;
  onVisibilityChange?.(true);
  try {
    return await permissions.request({ origins: ["<all_urls>"] });
  } finally {
    if (notice) notice.hidden = true;
    onVisibilityChange?.(false);
  }
}

// 서버의 active 상태를 우선하여 선택 안내와 시작 버튼을 즉시 숨긴다.
export function screenShareView(state, selectionOpen = false) {
  const active = state === "active";
  const accepted = state === "accepted";
  const preparing = accepted && selectionOpen;
  return {
    showStart: !active,
    showCancel: active || accepted,
    preparing,
    startText:
      state === "student_pending"
        ? "화면 공유 요청 취소"
        : preparing
          ? "화면 공유 연결 준비 중"
          : accepted
            ? "화면 선택 및 공유 시작"
            : "실시간 화면 공유 요청",
    status:
      state === "student_pending"
        ? "조교의 수락을 기다리는 중입니다."
        : preparing
          ? "공유 탭에서 화면을 선택하고 공유를 시작하세요."
          : accepted
            ? "조교가 요청을 수락했습니다. 화면을 선택하세요."
            : state === "declined"
              ? "화면 공유 요청이 거절되었습니다."
              : "",
  };
}

// 상태 갱신 중 수신한 알림을 하나로 합쳐 현재 작업이 끝나는 즉시 처리한다.
export function createDeferredRefresh(isBusy, refresh) {
  let pending = false;
  function flush() {
    if (!pending || isBusy()) return;
    pending = false;
    refresh();
  }
  return {
    request() {
      pending = true;
      flush();
    },
    flush,
  };
}
