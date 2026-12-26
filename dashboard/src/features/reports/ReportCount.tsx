import { useReportStatus } from "./reportsApi";

// 사이드바에 승인 대기 중인 리포트 수를 표시한다.
export default function ReportCount() {
  const { waiting = 0 } = useReportStatus();
  if (!waiting) return null;
  const label = `승인 대기 리포트 ${waiting}종`;
  return (
    <span
      className="sidebar-help-count lct-report-count"
      aria-label={label}
      title={label}
    >
      {waiting > 99 ? "99+" : waiting}
    </span>
  );
}
