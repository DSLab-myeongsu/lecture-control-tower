import type {
  Course,
  Question,
} from "../../../../../server/src/survey/questions.js";
import type {
  Answers,
  ResponseRow,
  SeatGroup,
} from "../../../../../server/src/survey/results.js";
import {
  COURSES,
  SEAT,
  SEAT_LIMIT,
  evaluationQuestions,
} from "../../../../../server/src/survey/questions.js";
import {
  TEXT_LIMIT,
  ratingAverage,
  surveyResultQuestions,
} from "../../../../../server/src/survey/results.js";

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
const current = (selected: boolean) => (selected ? ' aria-current="page"' : "");
const ratingLabels: Record<string, string> = {
  satisfaction: "전체 만족도",
  clarity: "설명·예시",
  usefulness: "활용 가능성",
};

function page(title: string, content: string, admin = false) {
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
<header class="site-header"><div class="shell header-inner"><a class="brand" href="/"><span class="brand-icon" aria-hidden="true"></span>${brand}</a></div></header>
<main id="content" class="shell">${content}</main>
<footer class="site-footer"><div class="shell footer-inner"><span>${brand}</span><span>${footer}</span></div></footer>
</body></html>`;
}

export function landingPage(course: Course, evaluationOpen: boolean) {
  const evaluationNote = evaluationOpen
    ? `${evaluationQuestions(course).length}문항 · 약 2~3분`
    : "강의 후 설문 접수가 마감되었습니다.";
  const evaluationLink = evaluationOpen
    ? '<a class="button primary" href="/evaluation">강의 후 설문 시작하기 <span aria-hidden="true">→</span></a>'
    : "";
  return page(
    course.title,
    `<section class="landing-hero">
<div class="landing-copy"><p class="landing-label">강의 전 설문</p><h1>${esc(course.title)}</h1>
<p class="landing-description">${esc(course.description)}</p><p class="landing-purpose">응답을 바탕으로 강사가 강의 난이도와 실습 내용을 조정합니다.</p>
<div class="landing-actions"><a class="button landing-start" href="/survey">설문 시작하기 <span aria-hidden="true">→</span></a><span>${course.questions.length}문항 · 약 1~2분</span></div></div>
<div class="hero-art" aria-hidden="true"><span class="art-orbit"></span><span class="art-sheet art-sheet-back"></span><span class="art-sheet art-sheet-front"><i></i><i></i><i></i></span><span class="art-star">✦</span></div>
</section><section class="evaluation-entry" aria-labelledby="evaluation-title"><div><h2 id="evaluation-title">강의 후 설문</h2><p>강의를 들으신 뒤 도움이 된 점과 다음 강의에 바라는 점을 남겨주세요.</p><p class="evaluation-duration">${evaluationNote}</p></div>${evaluationLink}</section>`,
  );
}

function questionBlock(
  question: Question,
  position: number | null,
  selected: string | undefined,
  error: boolean,
) {
  const key = esc(question.key);
  const extra = question.required
    ? ""
    : '<span class="optional">선택 응답</span>';
  const hint = question.hint
    ? `<p class="hint" id="${key}-hint">${esc(question.hint)}</p>`
    : "";
  const errorText =
    question.key === SEAT.key
      ? `좌석 번호를 ${SEAT_LIMIT}자리 이내의 숫자로 입력해 주세요.`
      : question.options.length
        ? "응답을 선택해 주세요."
        : `응답을 ${TEXT_LIMIT}자 이내로 적어주세요.`;
  const warning = error
    ? `<p class="field-error" id="${key}-error">${errorText}</p>`
    : "";
  const descriptions = [question.hint && `${key}-hint`, error && `${key}-error`]
    .filter(Boolean)
    .join(" ");
  const describedBy = descriptions ? ` aria-describedby="${descriptions}"` : "";
  const required = question.required ? " required" : "";
  const number =
    position === null
      ? ""
      : `<span class="question-number">${String(position).padStart(2, "0")}</span>`;
  const legend = `<legend>${number}${esc(question.title)} ${extra}</legend>`;
  if (question.key === SEAT.key)
    return `<fieldset class="question seat-question">${legend}${hint}${warning}<input type="text" name="${key}" inputmode="numeric" pattern="[0-9]+" maxlength="${SEAT_LIMIT}" value="${esc(selected)}" autocomplete="off" aria-label="${esc(question.title)}"${describedBy} required></fieldset>`;
  if (!question.options.length)
    return `<fieldset class="question text-question"${describedBy}>${legend}${hint}${warning}<textarea name="${key}" rows="4" maxlength="${TEXT_LIMIT}"${describedBy}${required} aria-label="${esc(question.title)}">${esc(selected)}</textarea><p class="text-limit">최대 ${TEXT_LIMIT}자</p></fieldset>`;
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

export function evaluationEntry(course: Course, seat = "", error = false, submissionId = "") {
  return page(
    "강의 후 설문 시작",
    `<section class="message-panel narrow-panel seat-panel"><p class="tag">${esc(course.title)}</p><h1>강의 후 설문 시작</h1><p>본인의 좌석 번호를 입력하면 평가 문항이 열립니다.</p><form action="/evaluation/start" method="post"><input type="hidden" name="submission_id" value="${esc(submissionId)}">${questionBlock(SEAT, null, seat, error)}<button class="button primary" type="submit">평가 문항 열기</button></form></section>`,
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
  }: { evaluation?: boolean; surveyRound?: bigint } = {},
) {
  const questions = evaluation ? evaluationQuestions(course) : course.questions;
  const formName = evaluation ? "강의 후 설문" : "강의 전 설문";
  const formPath = evaluation ? "/evaluation" : "/survey";
  const seat = esc(answers.seat);
  const seatNote = evaluation
    ? `<p class="seat-note">좌석 번호 <strong>${seat}</strong> <a href="/evaluation">좌석 다시 입력</a></p>`
    : "";
  const hiddenField = evaluation
    ? `<input type="hidden" name="seat" value="${seat}">`
    : `<input type="hidden" name="survey_round" value="${esc(surveyRound)}">`;
  const purpose = evaluation
    ? "답변은 강의 개선과 강사에게 전달할 결과 보고서에 활용합니다."
    : course.description;
  const privacy = evaluation
    ? "이름과 연락처 없이 응답합니다. 주관식에는 개인을 알아볼 수 있는 정보를 적지 말아주세요."
    : "이름과 연락처 없이 응답합니다. 연령대는 건너뛸 수 있습니다.";
  const errorMessage = errors.length
    ? '<p class="form-error" role="alert">표시된 문항의 응답을 확인해 주세요.</p>'
    : "";
  return page(
    `${course.title} ${formName}`,
    `<a class="back-link" href="/">← 강의 안내</a><div class="survey-layout"><section class="survey-intro"><span class="tag">${esc(course.tag)} · ${formName}</span><h1>${esc(course.title)}</h1><p>${esc(purpose)}</p>${seatNote}<div class="survey-details"><strong>${questions.length}문항 · 약 ${evaluation ? "2~3분" : "1~2분"}</strong><p>${esc(privacy)}</p></div></section>
<form class="survey-form" action="${formPath}" method="post"><input type="hidden" name="submission_id" value="${esc(submissionId)}">${hiddenField}${errorMessage}${join(questions.map((question, index) => questionBlock(question, index + 1, answers[question.key], errors.includes(question.key))))}<div class="form-actions"><button class="button primary" type="submit">${evaluation ? "평가 제출" : "응답 제출"}</button></div></form></div>`,
  );
}

export function thanks(course: Course, evaluation = false) {
  const title = evaluation ? "강의 후 설문를 제출했습니다" : "응답을 제출했습니다";
  const details = evaluation
    ? "소중한 의견을 남겨주셔서 감사합니다. 강의 개선에 활용하겠습니다."
    : "참여해 주셔서 감사합니다. 보내주신 답변을 강의 준비에 반영하겠습니다.";
  return page(
    title,
    `<section class="message-panel"><span class="message-icon" aria-hidden="true">✓</span><p class="tag">${esc(course.title)}</p><h1>${title}</h1><p>${details}</p></section>`,
  );
}

function answerCounts(question: Question, rows: ResponseRow[]) {
  const counts = new Map<string | null, number>();
  for (const [, answers] of rows) {
    const answer = answers[question.key] ?? null;
    counts.set(answer, (counts.get(answer) ?? 0) + 1);
  }
  return counts;
}

function resultBreakdown(question: Question, rows: ResponseRow[]) {
  const counts = answerCounts(question, rows);
  const skipped = counts.get(null) ?? 0;
  counts.delete(null);
  const options: [string, number][] = [
    ...new Set(
      [...question.options, ...counts.keys()].filter(
        (label): label is string => label !== null,
      ),
    ),
  ].map((label) => [label, counts.get(label) ?? 0]);
  if (skipped) options.push(["미응답", skipped]);
  const score = question.scored ? ratingAverage(question, counts) : null;
  const average =
    score === null
      ? ""
      : `<p class="average-score">평균 <strong>${score.toFixed(2)}</strong> / 5점</p>`;
  // Python의 round와 동일하게 정확한 중간값은 짝수로 반올림한다.
  const nearestEven = (value: number) =>
    Number.isInteger(value - 0.5)
      ? Math.floor(value) + (Math.floor(value) % 2)
      : Math.round(value);
  return `<section class="result-card"><h3>${esc(question.title)}</h3>${average}<ul>${join(
    options.map(([label, count]) => {
      const percent = nearestEven((count * 100) / rows.length);
      return `<li><div class="result-label"><span>${esc(label)}</span><strong>${count}건 · ${percent}%</strong></div><progress value="${count}" max="${rows.length}" aria-label="${esc(label)} ${percent}%"></progress></li>`;
    }),
  )}</ul></section>`;
}

function commentsCard(question: Question, comments: string[]) {
  return `<section class="result-card comment-card"><h3>${esc(question.title)}</h3><p>의견 ${comments.length}건</p>${comments.length ? `<ul class="comment-list">${join(comments.map((comment) => `<li>${esc(comment)}</li>`))}</ul>` : "<p>작성된 의견이 없습니다.</p>"}</section>`;
}

function renderResults(
  course: Course,
  rows: ResponseRow[],
  evaluation = false,
) {
  if (!rows.length)
    return '<div class="empty-state">아직 제출된 응답이 없습니다.</div>';
  if (!evaluation) {
    const priority: Record<string, number> = { pace: 0, difficulty: 1 };
    const questions = surveyResultQuestions(course, rows)
      .filter((question) => question.options.length)
      .sort(
        (first, second) =>
          (priority[first.key] ?? 2) - (priority[second.key] ?? 2),
      );
    return `<div class="result-grid">${join(questions.map((question) => resultBreakdown(question, rows)))}</div>`;
  }
  const questions = evaluationQuestions(course);
  return `<section class="evaluation-results"><h3>문항별 응답 분포</h3><div class="result-grid">${join(questions.filter((question) => question.options.length).map((question) => resultBreakdown(question, rows)))}</div></section><section class="evaluation-results"><h3>주관식 의견</h3><div class="result-grid comment-grid">${join(questions.filter((question) => !question.options.length).map((question) => commentsCard(question, rows.map(([, answers]) => answers[question.key]).filter(Boolean))))}</div></section>`;
}

function dateFilter(location: string, day: string | null) {
  return `<div class="date-filter"><form method="get" action="${location}"><label for="evaluation-date">응답 날짜 <small>한국 시간</small></label><input id="evaluation-date" name="date" type="date" value="${esc(day)}" required><button class="button primary" type="submit">조회</button></form><div class="date-shortcuts"><a class="button outline" href="${location}">오늘</a><a class="button outline" href="${location}?date=all">전체 응답</a></div></div>`;
}

function adminTypes(course: Course, selected: string) {
  const links = [
    ["survey", "강의 전 설문", `/admin/${course.slug}`],
    ["evaluation", "강의 후 설문", `/admin/evaluations/${course.slug}`],
    ["seats", "좌석별 응답", `/admin/seats/${course.slug}`],
  ];
  return `<nav class="admin-types" aria-label="응답 종류">${join(links.map(([key, label, href]) => `<a href="${href}"${current(key === selected)}>${label}</a>`))}</nav>`;
}

export function dashboard(
  course: Course,
  counts: Record<string, number>,
  rows: ResponseRow[],
  {
    evaluation = false,
    day = null,
    evaluationOpen = true,
  }: {
    evaluation?: boolean;
    day?: string | null;
    evaluationOpen?: boolean;
  } = {},
) {
  const formName = evaluation ? "강의 후 설문" : "강의 전 설문";
  const prefix = evaluation ? "/admin/evaluations" : "/admin";
  const query = evaluation ? `?date=${day ?? "all"}` : "";
  const location = `${prefix}/${course.slug}`;
  const scope = evaluation
    ? day
      ? ` · ${esc(day)} 응답`
      : " · 전체 기간"
    : "";
  const courseNav = join(
    COURSES.map(
      (entry) =>
        `<a href="${prefix}/${entry.slug}${query}"${current(entry.slug === course.slug)}><span>${esc(entry.title)}</span><strong>${counts[entry.slug] ?? 0}건</strong></a>`,
    ),
  );
  const actions = [
    evaluation
      ? `<a class="button primary" href="${location}/report${query}">보고서 보기</a>`
      : `<a class="button outline" href="${location}/reset">응답 초기화</a>`,
  ];
  if (rows.length)
    actions.push(
      `<a class="button outline" href="${location}/csv${query}">CSV 다운로드</a>`,
    );
  const intake = evaluation
    ? `<div class="intake-controls"><p>이 강의의 평가 접수 <strong>${evaluationOpen ? "접수 중" : "접수 마감"}</strong></p><form action="${location}/status${query}" method="post"><button class="button outline" name="state" value="${evaluationOpen ? "close" : "open"}">${evaluationOpen ? "접수 마감하기" : "접수 시작하기"}</button></form></div>`
    : "";
  return page(
    `${formName} 응답 현황`,
    `<div class="admin-heading"><h1>${formName} 응답 현황</h1></div>${adminTypes(course, evaluation ? "evaluation" : "survey")}${evaluation ? dateFilter(location, day) : ""}<nav class="admin-courses" aria-label="강의 선택">${courseNav}</nav><section aria-labelledby="results-title"><div class="results-heading"><div><h2 id="results-title">${esc(course.title)}</h2><p>응답 ${rows.length}건${scope}</p></div><div class="results-actions">${join(actions)}</div></div>${intake}${renderResults(course, rows, evaluation)}</section>`,
    true,
  );
}

function seatEntries(
  title: string,
  rows: ResponseRow[],
  questions: Question[],
) {
  const entries = join(
    rows.map(([timestamp, answers]) => {
      const items = join(
        questions
          .filter(
            (question) => question.key !== SEAT.key && answers[question.key],
          )
          .map(
            (question) =>
              `<dt>${esc(question.title)}</dt><dd>${esc(answers[question.key])}</dd>`,
          ),
      );
      return `<article class="seat-entry"><p class="seat-time">${esc(timestamp.slice(0, 19).replace("T", " "))}</p>${items ? `<dl>${items}</dl>` : "<p>기록된 문항 응답이 없습니다.</p>"}</article>`;
    }),
  );
  return `<section class="seat-response"><h3>${title}</h3>${entries || "<p>응답 없음</p>"}</section>`;
}

export function seatDashboard(
  course: Course,
  groups: SeatGroup[],
  surveyQuestions: Question[],
  day: string | null,
  days: string[],
  seatSearch: string,
) {
  const location = `/admin/seats/${course.slug}`;
  const query = new URLSearchParams({
    date: day ?? "all",
    seat: seatSearch,
  }).toString();
  const courseLinks = join(
    COURSES.map(
      (entry) =>
        `<a href="/admin/seats/${entry.slug}"${current(entry.slug === course.slug)}>${esc(entry.title)}</a>`,
    ),
  );
  const dateOptions = join(
    [...days, "all"].map(
      (value) =>
        `<option value="${esc(value)}"${value === (day ?? "all") ? " selected" : ""}>${esc(value === "all" ? "전체 날짜" : value)}</option>`,
    ),
  );
  const cards = join(
    groups.map(
      (group) =>
        `<details class="seat-group"><summary><strong>${group.seat ? "좌석 " + esc(group.seat) : "좌석 번호 미기록"}</strong><span>강의 전 설문 ${group.survey.length}건 · 강의 후 설문 ${group.evaluation.length}건</span></summary><div class="seat-response-grid">${seatEntries("강의 전 설문", group.survey, surveyQuestions)}${seatEntries("강의 후 설문", group.evaluation, evaluationQuestions(course))}</div></details>`,
    ),
  );
  const total = groups.reduce(
    (sum, group) => sum + group.survey.length + group.evaluation.length,
    0,
  );
  const exportLink = groups.length
    ? `<a class="button outline" href="${location}/csv?${esc(query)}">좌석별 CSV 다운로드</a>`
    : "";
  return page(
    "좌석별 응답",
    `<div class="admin-heading"><h1>좌석별 응답</h1></div>${adminTypes(course, "seats")}<nav class="admin-courses" aria-label="강의 선택">${courseLinks}</nav><div class="seat-filters"><form action="${location}" method="get"><label for="seat-date"><span>평가 날짜 <small>한국 시간</small></span><select id="seat-date" name="date">${dateOptions}</select></label><label for="seat-search">좌석 번호 검색<input type="search" id="seat-search" name="seat" value="${esc(seatSearch)}" inputmode="numeric" pattern="[0-9]+" maxlength="${SEAT_LIMIT}" placeholder="예 12"></label><button class="button primary" type="submit">조회</button></form><p>같은 좌석 번호로 묶어 표시합니다. 날짜가 다르면 응답자가 다를 수 있습니다.</p></div><section aria-labelledby="seats-title"><div class="results-heading seat-results-heading"><div><h2 id="seats-title">${esc(course.title)}</h2><p>좌석 ${groups.filter((group) => group.seat).length}개 · 응답 ${total}건</p></div>${exportLink}</div>${cards || '<div class="empty-state">조건에 맞는 응답이 없습니다.</div>'}</section>`,
    true,
  );
}

export function surveyResetPage(
  course: Course,
  resetVersion: bigint,
  count: number,
) {
  return page(
    "강의 전 설문 초기화",
    `<section class="message-panel narrow-panel"><h1>강의 전 설문 초기화</h1><p>${esc(course.title)}</p><p>현재 응답 ${count}건. 초기화하면 이 강의에 접수된 현재 강의 전 설문 응답을 삭제합니다.</p><form class="reset-actions" action="/admin/${course.slug}/reset" method="post"><input type="hidden" name="reset_version" value="${resetVersion}"><a class="button outline" href="/admin/${course.slug}">취소</a><button class="button primary" type="submit">초기화</button></form></section>`,
    true,
  );
}

export function evaluationReport(
  course: Course,
  rows: ResponseRow[],
  day: string | null,
) {
  const first = rows[0]?.[0].slice(0, 10),
    last = rows.at(-1)?.[0].slice(0, 10);
  const period = day
    ? `응답 날짜 ${esc(day)} (한국 시간)`
    : rows.length
      ? `전체 기간 · ${esc(first === last ? first : `${first} ~ ${last}`)} (한국 시간)`
      : "전체 기간";
  const scores = join(
    evaluationQuestions(course)
      .filter((question) => question.scored)
      .map((question) => {
        const score = ratingAverage(question, answerCounts(question, rows));
        return score === null
          ? ""
          : `<div class="summary-score"><span>${ratingLabels[question.key]}</span><strong>${score.toFixed(2)}</strong> / 5점</div>`;
      }),
  );
  const summary = scores
    ? `<section class="report-summary"><h3>핵심 요약</h3><div class="summary-scores">${scores}</div></section>`
    : "";
  return page(
    "강의 후 설문 결과 보고서",
    `<div class="report-tools"><a class="back-link" href="/admin/evaluations/${course.slug}?date=${day ?? "all"}">← 강의 후 설문 응답 현황</a><p>브라우저 인쇄(Ctrl+P)에서 PDF로 저장할 수 있습니다.</p></div><article class="evaluation-report"><header class="report-heading"><h1>강의 후 설문 결과 보고서</h1><h2>${esc(course.title)}</h2><div class="report-meta"><span>응답 ${rows.length}건</span><span>${period}</span></div></header>${summary}${renderResults(course, rows, true)}</article>`,
    true,
  );
}

export function message(title: string, details: string, admin = false) {
  return page(
    title,
    `<section class="message-panel"><h1>${esc(title)}</h1><p>${esc(details)}</p><a class="button primary" href="/">${admin ? "응답 현황으로" : "강의 안내로"}</a></section>`,
    admin,
  );
}
