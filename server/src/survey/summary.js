import { COURSES, evaluationQuestions } from "./questions.js";
import { ratingAverage, surveyResultQuestions } from "./results.js";
import { parseOnlineCode } from "../../../shared/seat-number.mjs";
import { resolveSurveyCourse } from "../repositories/surveyCourses.js";

const formatRunTime = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  dateStyle: "medium",
  timeStyle: "medium",
});

function surveyRunOptions(
  store,
  currentRun,
  knownRuns = [],
  currentOnly = false,
) {
  const runs = new Map(
    currentOnly ? [] : store.surveyRuns().map((run) => [run.id, run]),
  );
  for (const run of [...(currentOnly ? [] : knownRuns), currentRun].filter(
    Boolean,
  )) {
    runs.set(run.id, {
      id: run.id,
      startedAt: run.startedAt,
      lectureName: run.lectureName ?? run.lectureId,
    });
  }
  return [...runs.values()]
    .sort((first, second) =>
      String(second.startedAt ?? "").localeCompare(
        String(first.startedAt ?? ""),
      ),
    )
    .map((run) => {
      const current = run.id === currentRun?.id;
      return {
        ...run,
        current,
        label:
          run.id === "legacy"
            ? "기존 응답 (실행 정보 없음)"
            : `${run.lectureName} · ${Number.isFinite(Date.parse(run.startedAt)) ? formatRunTime.format(new Date(run.startedAt)) : "시작 시각 미기록"}${current ? " · 현재 실행" : ""}`,
      };
    });
}

function summarizeResponses(course, rows, evaluation) {
  const questionList = evaluation
    ? evaluationQuestions(course)
    : surveyResultQuestions(course, rows);
  const questions = [];
  const comments = [];
  for (const question of questionList) {
    if (question.key === "seat") continue;
    if (!question.options.length) {
      comments.push({
        key: question.key,
        title: question.title,
        values: rows
          .map(([, answers]) => answers[question.key])
          .filter(Boolean),
      });
      continue;
    }
    const counts = new Map();
    for (const [, answers] of rows) {
      const answer = answers[question.key] || null;
      counts.set(answer, (counts.get(answer) ?? 0) + 1);
    }
    const choices = [
      ...new Set(
        [...question.options, question.otherLabel, ...counts.keys()].filter(
          Boolean,
        ),
      ),
    ];
    const skipped = counts.get(null) ?? 0;
    const options = choices.map((label) => ({
      label,
      count: counts.get(label) ?? 0,
    }));
    if (skipped) options.push({ label: "미응답", count: skipped });
    if (question.otherLabel) {
      const details = rows
        .map(([, answers]) =>
          answers[question.key] === question.otherLabel
            ? answers[question.key + "_other"]
            : "",
        )
        .filter(Boolean);
      if (details.length)
        comments.push({
          key: question.key + "_other",
          title: question.title + " · 기타 의견",
          values: details,
        });
    }
    questions.push({
      key: question.key,
      title: question.title,
      average: question.scored ? ratingAverage(question, counts) : null,
      answered: rows.length - skipped,
      options: options.map((option) => ({
        ...option,
        percent: rows.length
          ? Math.round((option.count * 1000) / rows.length) / 10
          : 0,
      })),
    });
  }
  return { count: rows.length, questions, comments };
}

export function summarizeParticipation(rows, seatRoster) {
  if (seatRoster === null)
    return { total: null, participated: null, rate: null, unmatched: null };
  const seatIds = new Set();
  const seatsByNumber = new Map();
  for (const { seatId, seatNumber } of seatRoster) {
    if (
      typeof seatId !== "string" ||
      !Number.isSafeInteger(seatNumber) ||
      seatNumber < 1
    )
      continue;
    seatIds.add(seatId);
    if (!seatsByNumber.has(seatNumber))
      seatsByNumber.set(seatNumber, new Set());
    seatsByNumber.get(seatNumber).add(seatId);
  }
  const participants = new Set();
  let unmatched = 0;
  for (const [, answers] of rows) {
    const candidates = [
      ...(seatsByNumber.get(
        answers.seat_area === "online"
          ? (parseOnlineCode(answers.seat) ?? Number(answers.seat))
          : Number(answers.seat),
      ) ?? []),
    ].filter(
      (seatId) =>
        !answers.seat_area ||
        (answers.seat_area === "online"
          ? seatId.startsWith("online-")
          : answers.seat_area === "onsite" && !seatId.startsWith("online-")),
    );
    if (candidates.length === 1) participants.add(candidates[0]);
    else unmatched++;
  }
  return {
    total: seatIds.size,
    participated: participants.size,
    rate: seatIds.size
      ? Math.round((participants.size * 1000) / seatIds.size) / 10
      : null,
    unmatched,
  };
}

// 두 화면이 동일한 집계 기준을 사용하며 좌석·제출 ID 등 개별 식별 정보는 반환하지 않는다.
export function surveyResults(
  store,
  {
    currentRun,
    knownRuns,
    seatRoster = null,
    currentOnly = false,
    requestedRunId,
    courseSlug,
    evaluation = false,
  },
) {
  const runs = surveyRunOptions(store, currentRun, knownRuns, currentOnly);
  const selectedRun = runs.find(
    (run) => run.id === (requestedRunId ?? currentRun?.id ?? "legacy"),
  );
  if (!selectedRun) return null;
  const runId = selectedRun.id === "legacy" ? null : selectedRun.id;
  const table = evaluation ? "evaluations" : "responses";
  const course =
    COURSES.find(
      (entry) =>
        entry.slug ===
        (courseSlug ?? resolveSurveyCourse(selectedRun.lectureName)),
    ) ?? COURSES[0];
  const rows = store.responseRows(table, course, { runId });
  const counts = store.countsByCourse(table, { runId });
  return {
    rows,
    course,
    model: {
      runs,
      selectedRunId: selectedRun.id,
      courseSlug: course.slug,
      courseTitle: course.tag,
      evaluation,
      current: selectedRun.current,
      courses: (currentOnly ? [course] : COURSES).map(
        ({ slug, tag, title }) => ({
          slug,
          tag,
          title,
          count: counts[slug] ?? 0,
        }),
      ),
      ...summarizeResponses(course, rows, evaluation),
      participation: summarizeParticipation(rows, seatRoster),
    },
  };
}
