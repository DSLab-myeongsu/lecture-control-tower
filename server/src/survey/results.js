import { LEGACY_PACE, SEAT_LIMIT } from "./questions.js";

export const TEXT_LIMIT = 600;

export function answerText(question, answers) {
  const value = answers[question.key] ?? "";
  const detail = answers[question.key + "_other"];
  return question.otherLabel && value === question.otherLabel && detail
    ? `${value} · ${detail}`
    : value;
}

export const validSeat = (value) =>
  typeof value === "string" &&
  value.length <= SEAT_LIMIT &&
  /^[0-9]+$/.test(value);

export function ratingAverage(question, counts) {
  let answered = 0;
  let points = 0;
  for (const [index, label] of question.options.entries()) {
    const count = counts.get(label) ?? 0;
    answered += count;
    points += (index + 1) * count;
  }
  return answered ? points / answered : null;
}

export const surveyResultQuestions = (course, rows) =>
  rows.some(([, answers]) => Object.hasOwn(answers, LEGACY_PACE.key))
    ? [...course.questions, LEGACY_PACE]
    : course.questions;

export function seatResponseGroups(surveyRows, evaluationRows, seatSearch) {
  const groups = new Map();
  for (const [category, entries] of [
    ["survey", surveyRows],
    ["evaluation", evaluationRows],
  ]) {
    for (const [timestamp, answers] of entries) {
      const seat = String(answers.seat ?? "").trim();
      const key = seat.toLowerCase();
      if (!key.includes(seatSearch.toLowerCase())) continue;
      if (!groups.has(key))
        groups.set(key, { seat, survey: [], evaluation: [] });
      groups.get(key)[category].push([timestamp, answers]);
    }
  }
  return [...groups.entries()]
    .sort(
      ([first], [second]) =>
        Number(!first) - Number(!second) ||
        (first < second ? -1 : first > second ? 1 : 0),
    )
    .map(([, group]) => group);
}

// CSV 파일에서 수식으로 실행될 수 있는 응답을 일반 텍스트로 처리한다.
export function csvCell(value) {
  value = String(value ?? "");
  return /^[=+\-@＝＋－＠]/u.test(value.trimStart()) ? "'" + value : value;
}

export function encodeCsv(rows) {
  return (
    "\uFEFF" +
    rows
      .map((row) =>
        row
          .map((value) => {
            const text = String(value ?? "");
            return /[",\r\n]/.test(text)
              ? '"' + text.replaceAll('"', '""') + '"'
              : text;
          })
          .join(","),
      )
      .join("\r\n") +
    "\r\n"
  );
}
