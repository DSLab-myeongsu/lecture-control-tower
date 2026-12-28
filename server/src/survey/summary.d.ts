import type { Course } from "./questions.js";
import type { ResponseRow } from "./results.js";

export interface SurveyRun {
  id: string;
  startedAt: string | null;
  lectureName: string;
  label: string;
  current: boolean;
}

export interface SurveyQuestionResult {
  key: string;
  title: string;
  average: number | null;
  answered: number;
  options: { label: string; count: number; percent: number }[];
}

export interface SurveyCommentResult {
  key: string;
  title: string;
  values: string[];
}

export interface SurveyResultModel {
  runs: SurveyRun[];
  selectedRunId: string;
  courseSlug: string;
  courseTitle: string;
  evaluation: boolean;
  current: boolean;
  courses: { slug: string; tag: string; title: string; count: number }[];
  count: number;
  participation: {
    total: number | null;
    participated: number | null;
    rate: number | null;
    unmatched: number | null;
  };
  questions: SurveyQuestionResult[];
  comments: SurveyCommentResult[];
}

export function summarizeResponses(
  course: Course,
  rows: ResponseRow[],
  evaluation: boolean,
): Pick<SurveyResultModel, "count" | "questions" | "comments">;
