import type { Course, Question } from "./questions.js";
export type Answers = Record<string, string>;
export type ResponseRow = [timestamp: string, answers: Answers];
export const TEXT_LIMIT: number;
export function answerText(question: Question, answers: Answers): string;
export function ratingAverage(
  question: Question,
  counts: Map<string | null, number>,
): number | null;
export function surveyResultQuestions(
  course: Course,
  rows: ResponseRow[],
): Question[];
export function validSeat(value: unknown): boolean;
export function csvCell(value: unknown): string;
export function encodeCsv(rows: unknown[][]): string;
