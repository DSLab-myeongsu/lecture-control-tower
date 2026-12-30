import type { WorkSnapshot } from "../../../shared/types/dashboard";

export type DiagnosticSeverity =
  WorkSnapshot["diagnostics"][number]["severity"];

// 오류가 함께 존재하는 줄도 클릭한 진단의 유형을 선택 강조에 우선 적용한다.
export function diagnosticLineClass(
  hasError: boolean,
  selectedSeverity?: DiagnosticSeverity | null,
): string {
  const baseClass = `lct-work-line${hasError ? " has-error" : ""}`;
  if (!selectedSeverity) return baseClass;
  if (selectedSeverity === "warnings")
    return `${baseClass} focused focused-warning`;
  if (selectedSeverity === "errors") return `${baseClass} focused`;
  return `${baseClass} focused focused-neutral`;
}
