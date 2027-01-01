import { Activity } from "react";
import { TriangleAlert } from "lucide-react";
import type { NavigationId } from "../../app/navigation";
import LectureMaterialsPage from "./LectureMaterialsPage";
import ReportApprovalPage from "./ReportApprovalPage";
import { useReportStatus } from "./reportsApi";
import "./reports.css";

export default function ReportFeature({
  activeMenu,
  visits,
}: {
  activeMenu: NavigationId;
  visits: Partial<Record<NavigationId, number>>;
}) {
  const { costWarning } = useReportStatus();
  return (
    <>
      {costWarning && (
        <p className="lct-connection-notice lct-report-cost" role="alert">
          <TriangleAlert size={16} aria-hidden="true" />
          {costWarning}
        </p>
      )}
      <Activity mode={activeMenu === "report-approval" ? "visible" : "hidden"}>
        <ReportApprovalPage key={visits["report-approval"] ?? 0} />
      </Activity>
      {/* 고치던 초안이 메뉴를 옮겨도 남아 있도록 화면을 유지한다. */}
      <Activity
        mode={activeMenu === "lecture-materials" ? "visible" : "hidden"}
      >
        <LectureMaterialsPage key={visits["lecture-materials"] ?? 0} />
      </Activity>
    </>
  );
}
