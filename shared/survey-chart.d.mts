export const emptyColor: string;
export interface SurveySegment {
  label: string;
  count: number;
  percent: number;
  color: string;
  fraction: number;
  offset: number;
}
export function surveySegments(
  options: { label: string; count: number; percent: number }[],
  total: number,
): SurveySegment[];
export function donutCircles(
  segments: SurveySegment[],
): Record<string, string>[];
