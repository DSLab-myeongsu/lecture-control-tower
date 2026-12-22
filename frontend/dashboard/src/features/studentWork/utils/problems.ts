import type { WorkSnapshot } from "../../../shared/types/dashboard";
import { getRelativeFilePath } from "./projectPaths.ts";

type Problem = WorkSnapshot["diagnostics"][number];

// Problems에는 프로젝트 상대 경로와 행 번호만 표시한다. 원본 진단 정보는 유지한다.
export function formatProblemLocation(
  problem: Problem,
  projectRootNames: string[] = [],
): string {
  const file = getRelativeFilePath(problem.file, projectRootNames);
  const position = problem.line != null ? `:${problem.line}` : "";
  return `/${file}${position}`;
}
