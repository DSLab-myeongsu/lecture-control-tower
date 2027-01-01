import { Bell, CircleAlert, Monitor, Users, LifeBuoy } from "lucide-react";
import type { ConnectionStatus } from "../../../shared/hooks/useLiveDashboard";
import type {
  HelpRequest,
  Seat,
  StudentStatus,
} from "../../../shared/types/dashboard";
import { getSeatHelpStatuses } from "../utils/seatStatus";

interface DashboardSummaryProps {
  seats: Seat[];
  studentStatuses: Record<string, StudentStatus>;
  helpRequests: HelpRequest[];
  connectionStatus: ConnectionStatus;
}

export default function DashboardSummary({
  seats,
  studentStatuses,
  helpRequests,
  connectionStatus,
}: DashboardSummaryProps) {
  const seatHelpStatuses = getSeatHelpStatuses(helpRequests, studentStatuses);
  let connectedCount = 0;
  let pendingCount = 0;
  let supportingCount = 0;
  let errorCount = 0;
  for (const seat of seats) {
    const studentStatus = studentStatuses[seat.id];
    const helpStatus = seatHelpStatuses.get(seat.id);
    if (studentStatus?.isConnected) connectedCount++;
    if (helpStatus === "pending") pendingCount++;
    if (helpStatus === "in_progress") supportingCount++;
    if (studentStatus?.hasError) errorCount++;
  }
  const connected = connectionStatus === "connected";
  const summaryItems = [
    {
      label: "전체 좌석",
      count: seats.length,
      icon: Monitor,
      tone: "neutral",
    },
    {
      label: "접속 중",
      count: connectedCount,
      icon: Users,
      tone: "normal",
    },
    {
      label: "지원 대기",
      count: pendingCount,
      icon: Bell,
      tone: "help",
    },
    {
      label: "지원 중",
      count: supportingCount,
      icon: LifeBuoy,
      tone: "support",
    },
    {
      label: "오류 발생",
      count: errorCount,
      icon: CircleAlert,
      tone: "error",
    },
  ];
  return (
    <section
      className="lct-summary lct-live-summary"
      aria-label="실습 상태 요약"
    >
      {summaryItems.map(({ label, count, icon: Icon, tone }) => {
        const available = connected || tone === "neutral";
        return (
          <article
            className={`lct-card lct-stat ${tone}${available && count > 0 ? " has-activity" : ""}`}
            key={label}
          >
            <div>
              <span className="lct-stat-label">{label}</span>
              <strong>
                {available ? count : "—"}
                <small>석</small>
              </strong>
            </div>
            <span className="lct-stat-icon">
              <Icon size={19} strokeWidth={1.8} aria-hidden="true" />
            </span>
          </article>
        );
      })}
    </section>
  );
}
