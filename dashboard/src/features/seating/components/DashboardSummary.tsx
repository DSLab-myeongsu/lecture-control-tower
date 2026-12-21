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
  let onlineCount = 0;
  let connectedCount = 0;
  let recoveringCount = 0;
  let telemetryCount = 0;
  let pendingCount = 0;
  let supportingCount = 0;
  let errorCount = 0;
  for (const seat of seats) {
    const studentStatus = studentStatuses[seat.id];
    const helpStatus = seatHelpStatuses.get(seat.id);
    if (seat.id.startsWith("online-")) onlineCount++;
    if (studentStatus?.isConnected) connectedCount++;
    if (studentStatus?.isRecovering) recoveringCount++;
    if (studentStatus?.telemetrySummary) telemetryCount++;
    if (helpStatus === "pending") pendingCount++;
    if (helpStatus === "in_progress") supportingCount++;
    if (studentStatus?.hasError) errorCount++;
  }
  const connected = connectionStatus === "connected";
  const occupancy = seats.length
    ? Math.round((connectedCount / seats.length) * 100)
    : 0;
  const summaryItems = [
    {
      label: "전체 좌석",
      count: seats.length,
      icon: Monitor,
      tone: "neutral",
      caption: `현장 ${seats.length - onlineCount} · 온라인 ${onlineCount}`,
    },
    {
      label: "접속 중",
      count: connectedCount,
      icon: Users,
      tone: "normal",
      caption: `접속률 ${occupancy}%${recoveringCount ? ` · 재접속 대기 ${recoveringCount}석` : ""}`,
    },
    {
      label: "지원 대기",
      count: pendingCount,
      icon: Bell,
      tone: "help",
      caption: "도움 요청",
    },
    {
      label: "지원 중",
      count: supportingCount,
      icon: LifeBuoy,
      tone: "support",
      caption: "조교가 지원 중",
    },
    {
      label: "오류 발생",
      count: errorCount,
      icon: CircleAlert,
      tone: "error",
      caption: `실습 정보 ${telemetryCount}석`,
    },
  ];
  return (
    <section
      className="lct-summary lct-live-summary"
      aria-label="실습 상태 요약"
    >
      {summaryItems.map(({ label, count, icon: Icon, tone, caption }) => {
        const available = connected || tone === "neutral";
        return (
          <article
            className={`lct-card lct-stat ${tone}${available && count > 0 ? " has-activity" : ""}`}
            key={label}
          >
            <div className="lct-stat-heading">
              <span>{label}</span>
              <span className="lct-stat-icon">
                <Icon size={18} aria-hidden="true" />
              </span>
            </div>
            <strong>
              {available ? count : "—"}
              <small>석</small>
            </strong>
            <span className="lct-stat-caption">
              {available ? caption : "서버 연결 대기"}
            </span>
          </article>
        );
      })}
    </section>
  );
}
