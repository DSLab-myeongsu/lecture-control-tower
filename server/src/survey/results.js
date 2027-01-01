import { parseOnlineCode } from "../../../shared/seat-number.mjs";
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

// 온라인 수강생의 좌석 번호는 전화번호 끝 4자리이며 같은 번호가 있으면 1234-2로 구분한다.
export const validSeatIn = (value, area) =>
  area === "online" ? parseOnlineCode(value) !== null : validSeat(value);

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
