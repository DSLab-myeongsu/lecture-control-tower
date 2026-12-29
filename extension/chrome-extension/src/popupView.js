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
) {
  const consentItems = [
    ["survey-share-consent", editorConsent?.workSharingAllowed === true],
    ["survey-ai-consent", editorConsent?.aiAnalysisAllowed === true],
    ["survey-capture-consent", helpCaptureConsent === true],
  ];
  for (const [id, accepted] of consentItems) {
    const checkbox = document.getElementById(id);
    checkbox.closest("label").hidden = accepted;
    if (accepted) checkbox.checked = false;
  }
  document.getElementById("survey-consents").hidden = consentItems.every(
    ([, accepted]) => accepted,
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
