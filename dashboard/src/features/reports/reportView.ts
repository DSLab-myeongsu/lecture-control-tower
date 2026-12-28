import type { ReportRow } from "./reportsApi";

export type ReportEventScope = "all" | "reports" | "lectures";

export interface ReportChangeEvent {
  scope?: ReportEventScope;
  reason?: string;
  group?: string;
  lectureId?: string;
  available?: boolean;
}

export function matchesReportEvent(
  event: ReportChangeEvent | undefined,
  scope: ReportEventScope,
  lectureId?: string,
) {
  if (!event || !event.scope || event.scope === "all" || scope === "all")
    return true;
  if (event.scope !== scope) return false;
  if (lectureId && event.lectureId && event.lectureId !== lectureId)
    return false;
  return true;
}

export function formatTime(time: string) {
  return new Date(time).toLocaleString("ko-KR", {
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

export function receivers(learners: string[]) {
  return learners.join(", ") || "지금 설문에 없음";
}

// 리포트 상태의 색상과 이름
export function reportState(
  report: Pick<ReportRow, "current" | "held" | "issues">,
): [tone: string, text: string] {
  if (!report.current) return ["cancelled", "다시 만들기 필요"];
  if (!report.held) return ["completed", "승인 완료"];
  if (report.issues) return ["pending", `고칠 점 ${report.issues}개`];
  return ["in_progress", "승인 대기"];
}
