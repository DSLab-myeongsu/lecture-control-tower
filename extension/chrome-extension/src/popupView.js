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
        question.kind === "professor" ? "교수님 질문" : "실습 질문",
      );
      setText(record.title, question.text);
      setText(record.state, question.answeredAt ? "답변 완료" : "답변 대기");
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
