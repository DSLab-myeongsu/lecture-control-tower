import {
  surveySegments,
  donutCircles,
  emptyColor,
} from "../../../shared/survey-chart.mjs";
// 설문 응답은 텍스트 노드로만 표시하여 응답에 포함된 HTML을 실행하지 않는다.
function createNode(document, tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const scoreLabels = {
  satisfaction: "전체 만족도",
  clarity: "설명·예시",
  usefulness: "활용 가능성",
};

export function renderSurveyResults(document, container, model) {
  const make = (tag, text, className) =>
    createNode(document, tag, text, className);
  const summary = make("div", undefined, "survey-summary");
  function metric(label, value, unit) {
    const card = make("div", undefined, "survey-metric");
    const score = make("strong", String(value));
    score.append(make("small", unit));
    card.append(make("span", label), score);
    return card;
  }
  const participation = model.participation;
  if (participation) {
    const { total, participated, rate, unmatched } = participation;
    const card = metric(
      unmatched ? "확인된 설문 참여율" : "설문 참여율",
      rate ?? "—",
      rate === null ? "" : "%",
    );
    const detail =
      total === null
        ? "좌석 배치 기록 없음"
        : `참여 ${participated} / 전체 ${total}좌석`;
    card.append(
      make(
        "p",
        detail + (unmatched ? ` · 미확인 ${unmatched}건` : ""),
        "survey-meta participation-detail",
      ),
    );
    summary.append(card);
  }
  summary.append(metric("제출 응답", model.count, "건"));
  for (const question of model.questions) {
    if (question.average !== null)
      summary.append(
        metric(
          scoreLabels[question.key] ?? question.title,
          question.average.toFixed(2),
          "/ 5점",
        ),
      );
  }
  if (!model.count) {
    container.replaceChildren(
      summary,
      make("div", "현재 서버 실행에 제출된 응답이 없습니다.", "card empty"),
    );
    return;
  }
  const grid = make("div", undefined, "survey-grid");
  for (const question of model.questions) {
    const card = make("article", undefined, "card survey-question");
    card.append(
      make("h3", question.title),
      make("p", `응답 ${question.answered} / ${model.count}건`, "survey-meta"),
    );
    const segments = surveySegments(question.options, model.count);
    const svg = (tag, attributes) => {
      const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [name, value] of Object.entries(attributes))
        node.setAttribute(name, String(value));
      return node;
    };
    const distribution = make("div", undefined, "survey-distribution");
    const donut = svg("svg", {
      viewBox: "0 0 120 120",
      class: "result-donut",
      "aria-hidden": "true",
    });
    const circle = { cx: 60, cy: 60, r: 44, fill: "none", "stroke-width": 18 };
    donut.append(svg("circle", { ...circle, stroke: emptyColor }));
    for (const attributes of donutCircles(segments))
      donut.append(
        svg("circle", {
          ...circle,
          ...attributes,
          pathLength: 100,
          transform: "rotate(-90 60 60)",
        }),
      );
    const count = svg("text", {
      x: 60,
      y: 57,
      "text-anchor": "middle",
      class: "donut-count",
    });
    count.textContent = String(model.count);
    const caption = svg("text", {
      x: 60,
      y: 72,
      "text-anchor": "middle",
      class: "donut-caption",
    });
    caption.textContent = "전체 응답";
    donut.append(count, caption);
    const legend = make("div", undefined, "survey-legend");
    for (const option of segments) {
      const label = make("div", undefined, "survey-option-label");
      const swatch = svg("svg", {
        viewBox: "0 0 10 10",
        "aria-hidden": "true",
      });
      swatch.append(
        svg("rect", { width: 10, height: 10, rx: 2, fill: option.color }),
      );
      label.append(
        swatch,
        make("span", option.label),
        make("strong", `${option.count}건 · ${option.percent}%`),
      );
      legend.append(label);
    }
    distribution.append(donut, legend);
    card.append(distribution);
    grid.append(card);
  }
  container.replaceChildren(
    summary,
    make("h3", "문항별 응답 분포", "survey-section-title"),
    grid,
  );
  if (model.comments.length) {
    const comments = make("div", undefined, "survey-grid");
    for (const question of model.comments) {
      const card = make("article", undefined, "card survey-comments");
      card.append(
        make("h3", question.title),
        make("p", `의견 ${question.values.length}건`, "survey-meta"),
      );
      for (const comment of question.values)
        card.append(make("p", comment, "survey-comment"));
      if (!question.values.length)
        card.append(make("p", "작성된 의견이 없습니다."));
      comments.append(card);
    }
    container.append(
      make("h3", "주관식 및 기타 의견", "survey-section-title"),
      comments,
    );
  }
}
