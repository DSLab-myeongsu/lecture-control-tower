import { surveySegments } from "../../../../../shared/survey-chart.mjs";
import { ONLINE_CODE_HINT } from "../../../../../shared/seat-number.mjs";
import type { SurveyResultModel } from "../../../../../server/src/survey/summary.js";
import type {
  Course,
  Question,
} from "../../../../../server/src/survey/questions.js";
import type { Answers } from "../../../../../server/src/survey/results.js";
import {
  SEAT,
  SEAT_LIMIT,
  evaluationQuestions,
} from "../../../../../server/src/survey/questions.js";
import { TEXT_LIMIT } from "../../../../../server/src/survey/results.js";

// 모든 응답과 화면에 표시되는 사용자 입력을 HTML 텍스트로 이스케이프한다.
const esc = (value: unknown) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (character) =>
      (
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#x27;",
        }) as Record<string, string>
      )[character],
  );

const join = (values: string[]) => values.join("");

// 추가 자료 주소를 제외한 화면 안의 주소를 설문 주소로 바꾼다.
export const withPrefix = (html: string, prefix: string) =>
  html.replace(
    /((?:href|action)=")\/(?!\/|handouts")/g,
    (_, attribute) => attribute + prefix + "/",
  );
const current = (selected: boolean) => (selected ? ' aria-current="page"' : "");
const ratingLabels: Record<string, string> = {
  satisfaction: "전체 만족도",
  clarity: "설명·예시",
  usefulness: "활용 가능성",
};

function page(
  title: string,
  content: string,
  admin = false,
  footerBrand = true,
) {
  const brand = admin ? "AI 세미나 관리자" : "AI 세미나";
  const footer = admin
    ? "강사용 응답 관리"
    : "응답은 강의 준비와 개선에 활용됩니다.";
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} | AI 세미나</title><link rel="stylesheet" href="/styles.css">
</head><body>
<a class="skip" href="#content">본문 바로가기</a>
${admin ? `<header class="site-header"><div class="shell header-inner"><a class="brand" href="/"><span class="brand-icon" aria-hidden="true"></span>${brand}</a></div></header>` : ""}
<main id="content" class="shell">${content}</main>
<footer class="site-footer"><div class="shell footer-inner"><span>${footerBrand ? brand : ""}</span><span>${footer}</span></div></footer>
</body></html>`;
}

function seatAreaField(area = "") {
  return `<label class="seat-area-label">참여 유형<select name="seat_area" required aria-label="참여 유형"><option value="" disabled${area ? "" : " selected"}>선택해 주세요</option><option value="onsite"${area === "onsite" ? " selected" : ""}>현장</option><option value="online"${area === "online" ? " selected" : ""}>온라인</option></select></label>`;
}

function questionBlock(
  question: Question,
  position: number | null,
  selected: string | undefined,
  error: boolean,
  otherDetail = "",
  seatArea = "",
) {
  const key = esc(question.key);
  const extra = question.required
    ? ""
    : '<span class="optional">선택 응답</span>';
  const online = question.key === SEAT.key && seatArea === "online";
  const hintText = online ? ONLINE_CODE_HINT : question.hint;
  // 참여 유형을 아직 선택하지 않은 경우에는 온라인 입력 방법을 함께 안내한다.
  const onlineNote =
    question.key === SEAT.key && !seatArea
      ? `<span class="online-seat-note">온라인 수강생은 좌석 번호 대신 ${ONLINE_CODE_HINT}</span>`
      : online
        ? '<span class="online-seat-note">1234-2처럼 배정된 번호가 있으면 그대로 입력해 주세요.</span>'
        : "";
  const hint = hintText
    ? `<p class="hint" id="${key}-hint">${esc(hintText)}${onlineNote}</p>`
    : "";
  const errorText =
    question.key === SEAT.key
      ? online
        ? ONLINE_CODE_HINT
        : `좌석 번호를 ${SEAT_LIMIT}자리 이내의 숫자로 입력해 주세요.`
      : question.otherLabel && selected === question.otherLabel
        ? `기타 항목을 1~${TEXT_LIMIT}자로 입력해 주세요.`
        : question.options.length
          ? "응답을 선택해 주세요."
          : `응답을 ${TEXT_LIMIT}자 이내로 적어주세요.`;
  const warning = error
    ? `<p class="field-error" id="${key}-error">${errorText}</p>`
    : "";
  const descriptions = [hintText && `${key}-hint`, error && `${key}-error`]
    .filter(Boolean)
    .join(" ");
  const describedBy = descriptions ? ` aria-describedby="${descriptions}"` : "";
  const required = question.required ? " required" : "";
  const number =
    position === null
      ? ""
      : `<span class="question-number">${String(position).padStart(2, "0")}</span>`;
  const title = online ? "온라인 좌석 번호" : question.title;
  const legend = `<legend>${number}${esc(title)} ${extra}</legend>`;
  if (question.key === SEAT.key)
    return `<fieldset class="question seat-question">${legend}${hint}${warning}<input type="text" name="${key}" inputmode="numeric" pattern="${seatArea === "onsite" ? "[0-9]+" : "[0-9]+(-[0-9]+)?"}" maxlength="${SEAT_LIMIT}" value="${esc(selected)}" autocomplete="off" aria-label="${esc(title)}"${describedBy} required>${seatAreaField(seatArea)}</fieldset>`;
  if (!question.options.length)
    return `<fieldset class="question text-question"${describedBy}>${legend}${hint}${warning}<textarea name="${key}" rows="4" maxlength="${TEXT_LIMIT}"${describedBy}${required} aria-label="${esc(question.title)}">${esc(selected)}</textarea><p class="text-limit">최대 ${TEXT_LIMIT}자</p></fieldset>`;
  if (question.otherLabel) {
    const options = question.options.map(
      (option, index) =>
        `<option value="${index}"${selected === option ? " selected" : ""}>${esc(option)}</option>`,
    );
    return `<fieldset class="question dropdown-question">${legend}${hint}${warning}
<select name="${key}" aria-label="${esc(question.title)}"${describedBy}>
<option value="">응답하지 않음</option>${join(options)}
<option value="other"${selected === question.otherLabel ? " selected" : ""}>${esc(question.otherLabel)}</option>
</select>
<input type="text" name="${key}_other" value="${esc(otherDetail)}" maxlength="${TEXT_LIMIT}" aria-label="${esc(question.title)} 직접 입력" placeholder="직접 입력해 주세요">
</fieldset>`;
  }
  const options = question.options.map(
    (option, index) =>
      `<label class="choice"><input type="radio" name="${key}" value="${index}"${required}${selected === option ? " checked" : ""}><span>${esc(option)}</span></label>`,
  );
  if (!question.required)
    options.push(
      `<label class="choice"><input type="radio" name="${key}" value=""${selected ? "" : " checked"}><span>응답하지 않음</span></label>`,
    );
  return `<fieldset class="question"${describedBy}>${legend}${hint}${warning}<div class="choices">${join(options)}</div></fieldset>`;
}

export function evaluationEntry(
  course: Course,
  seat = "",
  error = false,
  submissionId = "",
  runId: string | null = null,
  seatArea = "",
  surveyId = "",
) {
  return page(
    "강의 후 설문 시작",
    `<section class="message-panel narrow-panel seat-panel"><p class="tag">${esc(course.title)}</p><h1>강의 후 설문 시작</h1><p>본인의 좌석 번호를 입력하면 평가 문항이 열립니다.</p><form action="/evaluation/start" method="post"><input type="hidden" name="submission_id" value="${esc(submissionId)}"><input type="hidden" name="run_id" value="${esc(runId)}"><input type="hidden" name="survey_id" value="${esc(surveyId)}">${questionBlock(SEAT, null, seat, error, "", seatArea)}<button class="button primary" type="submit">평가 문항 열기</button></form></section>`,
  );
}

export function surveyPage(
  course: Course,
  submissionId: string,
  answers: Answers = {},
  errors: string[] = [],
  {
    evaluation = false,
    surveyRound = 1n,
    runId = null,
    surveyId = "",
  }: {
    evaluation?: boolean;
    surveyRound?: bigint;
    runId?: string | null;
    surveyId?: string;
  } = {},
) {
  const questions = evaluation ? evaluationQuestions(course) : course.questions;
  const formName = evaluation ? "강의 후 설문" : "강의 전 설문";
  const formPath = evaluation ? "/evaluation" : "/survey";
  const seat = esc(answers.seat);
  const seatArea = answers.seat_area ?? "";
  const seatNote = evaluation
    ? `<p class="seat-note">${seatArea === "online" ? "온라인 " : seatArea === "onsite" ? "현장 " : ""}좌석 번호 <strong>${seat}</strong> <a href="/evaluation?${esc(new URLSearchParams({ submission_id: submissionId, seat_area: seatArea, survey_id: surveyId }))}">좌석 다시 입력</a></p>`
    : "";
  const hiddenField = evaluation
    ? `<input type="hidden" name="seat" value="${seat}"><input type="hidden" name="seat_area" value="${esc(seatArea)}"><input type="hidden" name="survey_id" value="${esc(surveyId)}">`
    : `<input type="hidden" name="survey_round" value="${esc(surveyRound)}">`;
  const purpose = evaluation
    ? "답변은 강의 개선과 설문 결과 분석에 활용합니다."
    : course.description;
  const privacy = evaluation
    ? "이름과 연락처 없이 응답합니다. 주관식에는 개인을 알아볼 수 있는 정보를 적지 말아주세요."
    : "이름과 연락처 없이 응답합니다. 연령대, 산업, 직무는 건너뛸 수 있습니다.";
  // 온라인 수강생에게는 전화번호 일부를 받으므로 사용 목적을 함께 안내한다.
  const phoneNotice =
    seatArea === "onsite"
      ? ""
      : " 온라인 수강생의 전화번호 끝 4자리는 좌석 구분과 추가 자료 전달에만 사용합니다.";
  const errorMessage = errors.length
    ? '<p class="form-error" role="alert">표시된 문항의 응답을 확인해 주세요.</p>'
    : "";
  return page(
    `${course.title} ${formName}`,
    `<div class="survey-layout"><section class="survey-intro"><span class="tag">${esc(course.tag)} · ${formName}</span><h1>${esc(course.title)}</h1><p>${esc(purpose)}</p>${seatNote}<div class="survey-details"><strong>${questions.length}문항 · 약 ${evaluation ? "2~3분" : "1~2분"}</strong><p>${esc(privacy + phoneNotice)}</p></div></section>
<form class="survey-form" action="${formPath}" method="post"><input type="hidden" name="submission_id" value="${esc(submissionId)}"><input type="hidden" name="run_id" value="${esc(runId)}">${hiddenField}${errorMessage}${join(questions.map((question, index) => questionBlock(question, index + 1, answers[question.key], errors.includes(question.key), answers[question.key + "_other"], seatArea)))}<div class="form-actions"><button class="button primary" type="submit">${evaluation ? "평가 제출" : "응답 제출"}</button></div></form></div>`,
  );
}

export function thanks(
  course: Course,
  evaluation = false,
  {
    evaluationId = "",
    surveyId = "",
    onlineSeat = "",
    error = "",
  }: {
    evaluationId?: string;
    surveyId?: string;
    onlineSeat?: string;
    error?: string;
  } = {},
) {
  const title = evaluation
    ? "강의 후 설문을 제출했습니다"
    : "응답을 제출했습니다";
  const details = evaluation
    ? "소중한 의견을 남겨주셔서 감사합니다. 강의 개선에 활용하겠습니다."
    : "참여해 주셔서 감사합니다. 보내주신 답변을 강의 준비에 반영하겠습니다.";
  // 같은 번호가 있어 1234-2로 배정된 수강생도 본인의 번호를 확인할 수 있게 한다.
  const seatNote = onlineSeat
    ? `<p class="assigned-seat">내 온라인 좌석 번호 <strong>${esc(onlineSeat)}</strong></p>`
    : "";
  const handout = evaluationId
    ? `<form class="handout-form" action="/handouts" method="post"><input type="hidden" name="course" value="${esc(course.slug)}"><input type="hidden" name="evaluation" value="${esc(evaluationId)}"><input type="hidden" name="submission" value="${esc(surveyId)}"><input type="hidden" name="seat" value="${esc(onlineSeat)}">${error ? `<p class="form-error" role="alert">${esc(error)}</p>` : ""}<button class="button primary" type="submit"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m-5-5 5 5 5-5M5 20h14"/></svg>강의 추가 자료 다운받기</button></form>`
    : "";
  return page(
    title,
    `<section class="message-panel done-panel"><span class="message-icon" aria-hidden="true">✓</span><p class="tag">${esc(course.title)}</p><h1>${title}</h1><p>${details}</p>${seatNote}${handout}</section>`,
    false,
    false,
  );
}

function resultSummary(model: SurveyResultModel) {
  const scores = model.questions.filter(
    (question) => question.average !== null,
  );
  const { total, participated, rate, unmatched } = model.participation;
  const participationDetail =
    total === null
      ? "좌석 배치 기록 없음"
      : `참여 ${participated} / 전체 ${total}좌석`;
  const unmatchedDetail = unmatched ? ` · 미확인 ${unmatched}건` : "";
  return `<section class="result-summary" aria-label="주요 지표"><div class="summary-score participation-score"><span>${unmatched ? "확인된 설문 참여율" : "설문 참여율"}</span><strong>${rate === null ? "—" : rate + "<small>%</small>"}</strong><p class="participation-detail">${participationDetail}${unmatchedDetail}</p></div><div class="summary-score"><span>제출 응답</span><strong>${model.count}<small>건</small></strong></div>${join(
    scores.map(
      (question) =>
        `<div class="summary-score"><span>${esc(ratingLabels[question.key] ?? question.title)}</span><strong>${question.average!.toFixed(2)}<small>/ 5점</small></strong></div>`,
    ),
  )}</section>`;
}

// 차트 색상. 이웃한 조각을 구분할 수 있도록 정한 순서이며 10개를 넘으면 처음부터 반복한다.
const chartColors = [
  "#7763c5",
  "#6baee8",
  "#74c08c",
  "#a97bcb",
  "#ee9a80",
  "#52bfd8",
  "#4f72cb",
  "#e086af",
  "#ddaa45",
  "#41b3a6",
];
const unansweredColor = "#b4b8c2";
const emptyColor = "#f0f1f4";

type Segment = ReturnType<typeof surveySegments>[number];
const isUnanswered = ({ label }: Segment) => label === "미응답";

function paint(segments: Segment[]) {
  return segments.map((segment, index) => ({
    ...segment,
    color: isUnanswered(segment)
      ? unansweredColor
      : chartColors[index % chartColors.length],
  }));
}

// 응답이 많은 순서로 정렬하고 미응답은 마지막에 둔다.
const byCount = (first: Segment, second: Segment) =>
  Number(isUnanswered(first)) - Number(isUnanswered(second)) ||
  second.count - first.count;

const DONUT_RADIUS = 76;
const DONUT_WIDTH = 32;
const DONUT_GAP = 0.42;
// 비율을 조각 옆에 적는 최소 크기
const DONUT_LABEL_FRACTION = 0.08;

function renderDonut(segments: Segment[], total: number) {
  let offset = 0;
  const slices = segments.map(({ color, fraction, percent }) => {
    const start = offset;
    offset += fraction;
    const length = Math.max(fraction * 100 - DONUT_GAP, 0.3);
    const ring = `<circle r="${DONUT_RADIUS}" pathLength="100" fill="none" stroke="${color}" stroke-width="${DONUT_WIDTH}" stroke-dasharray="${length} ${100 - length}" stroke-dashoffset="${-(start * 100 + DONUT_GAP / 2)}" transform="rotate(-90)"/>`;
    if (fraction < DONUT_LABEL_FRACTION) return ring;
    const angle = (start + fraction / 2) * 2 * Math.PI - Math.PI / 2;
    const distance = DONUT_RADIUS + DONUT_WIDTH / 2 + 18;
    return `${ring}<text x="${(distance * Math.cos(angle)).toFixed(1)}" y="${(distance * Math.sin(angle) + 4).toFixed(1)}" text-anchor="middle" class="donut-label">${Math.round(percent)}%</text>`;
  });
  return `<svg class="result-donut" viewBox="-128 -120 256 240" aria-hidden="true">${join(slices)}<text y="4" text-anchor="middle" class="donut-count">${total}</text><text y="25" text-anchor="middle" class="donut-caption">전체 응답</text></svg>`;
}

function renderResults(model: SurveyResultModel) {
  if (!model.count)
    return '<div class="empty-state">선택한 서버 실행에 제출된 응답이 없습니다.</div>';
  const cards = model.questions.map((question) => {
    const average =
      question.average === null
        ? ""
        : `<p class="average-score">평균 <strong>${question.average.toFixed(2)}</strong> / 5점</p>`;
    const segments = surveySegments(question.options, model.count);
    const donut = question.key === "industry" || question.key === "job";
    // 산업과 직무는 선택지가 많으므로 응답이 있는 항목만 표시한다.
    const shown = paint(
      donut ? segments.filter(({ count }) => count).sort(byCount) : segments,
    );
    const items = shown.map(({ label, count, percent, color, fraction }) => {
      const marker = donut
        ? `<svg viewBox="0 0 12 12" aria-hidden="true"><rect width="12" height="12" rx="3" fill="${color}"/></svg>`
        : "";
      const bar = donut
        ? ""
        : `<svg class="result-bar" aria-hidden="true"><rect width="100%" height="10" fill="${emptyColor}"/><rect width="${fraction * 100}%" height="10" rx="4" fill="${color}"/></svg>`;
      return `<li class="${count ? "" : "zero-response"}"><div class="result-label">${marker}<span>${esc(label)}</span><p><strong>${count}건</strong> · ${percent}%</p></div>${bar}</li>`;
    });
    const distribution = donut
      ? `<div class="result-distribution">${renderDonut(shown, model.count)}<ul class="result-legend">${join(items)}</ul></div>`
      : `<ul class="result-bars">${join(items)}</ul>`;
    return `<section class="result-card"><h3>${esc(question.title)}</h3><div class="question-summary"><span>응답 ${question.answered} / ${model.count}건</span>${average}</div>${distribution}</section>`;
  });
  const comments = model.comments.map(
    (comment) =>
      `<section class="result-card comment-card"><h3>${esc(comment.title)}</h3><p>의견 ${comment.values.length}건</p>${comment.values.length ? `<ul class="comment-list">${join(comment.values.map((value) => `<li>${esc(value)}</li>`))}</ul>` : "<p>작성된 의견이 없습니다.</p>"}</section>`,
  );
  return `<section class="evaluation-results"><h3>문항별 응답 분포</h3><div class="result-grid">${join(cards)}</div></section>${comments.length ? `<section class="evaluation-results"><h3>주관식 및 기타 의견</h3><div class="result-grid comment-grid">${join(comments)}</div></section>` : ""}`;
}

const runQuery = (model: SurveyResultModel) =>
  `?runId=${encodeURIComponent(model.selectedRunId)}`;

function adminTypes(model: SurveyResultModel) {
  const links = [
    [
      "강의 전 설문",
      `/admin/${model.courseSlug}${runQuery(model)}`,
      !model.evaluation,
    ],
    [
      "강의 후 설문",
      `/admin/evaluations/${model.courseSlug}${runQuery(model)}`,
      model.evaluation,
    ],
  ] as const;
  return `<nav class="admin-types" aria-label="응답 종류">${join(links.map(([label, href, selected]) => `<a href="${href}"${current(selected)}>${label}</a>`))}</nav>`;
}

export function dashboard(model: SurveyResultModel, evaluationOpen = true) {
  const formName = model.evaluation ? "강의 후 설문" : "강의 전 설문";
  const prefix = model.evaluation ? "/admin/evaluations" : "/admin";
  const location = `${prefix}/${model.courseSlug}`;
  const query = runQuery(model);
  const selectedRun = model.runs.find((run) => run.id === model.selectedRunId);
  const options = join(
    model.runs.map(
      (run) =>
        `<option value="${esc(run.id)}"${run.id === model.selectedRunId ? " selected" : ""}>${esc(run.label)}</option>`,
    ),
  );
  const courseNav = join(
    model.courses.map(
      (course) =>
        `<a href="${prefix}/${course.slug}${query}"${current(course.slug === model.courseSlug)}><span>${esc(course.tag)}</span><strong>${course.count}건</strong></a>`,
    ),
  );
  const intake =
    model.evaluation && model.current
      ? `<div class="intake-controls"><p>이 강의의 설문 접수 <strong>${evaluationOpen ? "접수 중" : "접수 마감"}</strong></p><form action="${location}/status${query}" method="post"><input type="hidden" name="run_id" value="${esc(model.selectedRunId)}"><button class="button outline" name="state" value="${evaluationOpen ? "close" : "open"}">${evaluationOpen ? "접수 마감하기" : "접수 시작하기"}</button></form></div>`
      : "";
  return page(
    `${formName} 응답 현황`,
    `${adminTypes(model)}<form class="run-filter" method="get" action="${prefix}"><label for="server-run">서버 실행 <small>한국 시간</small></label><div class="run-controls"><select id="server-run" name="runId">${options}</select><button class="button outline" type="submit">조회</button></div></form><nav class="admin-courses" aria-label="강의 선택">${courseNav}</nav><section aria-labelledby="results-title"><div class="results-heading"><div><h2 id="results-title">${esc(model.courseTitle)}</h2><p>${esc(selectedRun?.label)} · ${formName}</p></div></div>${intake}<div id="survey-result-content">${resultSummary(model)}${renderResults(model)}</div></section>`,
    true,
  );
}

export function message(title: string, details: string, admin = false) {
  return page(
    title,
    `<section class="message-panel"><h1>${esc(title)}</h1><p>${esc(details)}</p>${admin ? '<a class="button primary" href="/">응답 현황으로</a>' : ""}</section>`,
    admin,
  );
}
