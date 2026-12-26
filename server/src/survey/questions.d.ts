export interface Question {
  key: string;
  title: string;
  options: string[];
  otherLabel?: string;
  required: boolean;
  hint: string;
  scored: boolean;
}
export interface Course {
  slug: string;
  title: string;
  tag: string;
  description: string;
  questions: Question[];
}
export const SEAT_LIMIT: number;
export const SEAT: Question;
export const LEGACY_PACE: Question;
export const COURSES: Course[];
export const COURSE_BY_SLUG: Map<string, Course>;
export function evaluationQuestions(course: Course): Question[];
