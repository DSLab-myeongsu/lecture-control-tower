import { CalendarDays } from "lucide-react";
import { LectureSignals } from "../../shared/components/LectureSignals";
import { LayoutDashboard, WifiOff } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import DashboardSummary from "./components/DashboardSummary";
import SeatLayout from "./components/SeatLayout";
import SeatDetailPanel from "./components/SeatDetailPanel";
import { useSeatLayout } from "./hooks/useSeatLayout";
import type { useLiveDashboard } from "../../shared/hooks/useLiveDashboard";
import type { Seat } from "../../shared/types/dashboard";
import { numberSavedSeats } from "./utils/seatLayout";

type DashboardPageProps = ReturnType<typeof useLiveDashboard> & {
  onOpenHelpRequests: (seat: Seat) => void;
  focusSeat: { id: string; snapshotId?: string } | null;
  viewingEnabled: boolean;
};

export default function DashboardPage({
  seatLayout,
  applySavedSeatLayout,
  studentStatuses,
  lastKnownStudentStatuses,
  helpRequests,
  connectionStatus,
  serverRun,
  onOpenHelpRequests,
  viewingEnabled,
  focusSeat,
}: DashboardPageProps) {
  const layout = useSeatLayout(
    seatLayout,
    connectionStatus === "connected",
    serverRun?.id,
    studentStatuses,
    applySavedSeatLayout,
  );
  const [selectedMonitoringSeatId, setSelectedMonitoringSeatId] = useState<
    string | null
  >(null);
  const layoutGroupRef = useRef<HTMLElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const allSeats = layout.seats;
  const selectedSeat = allSeats.find(
    (seat) => seat.id === selectedMonitoringSeatId,
  );
  const isEditing = layout.isEditing;
  const selectedStudent = selectedSeat
    ? lastKnownStudentStatuses[selectedSeat.id]
    : undefined;

  const activeRequest =
    connectionStatus === "connected" &&
    (selectedStudent?.isConnected || selectedStudent?.isRecovering)
      ? helpRequests.find(
          (request) =>
            request.id === selectedStudent.activeHelpRequestId &&
            ["pending", "in_progress"].includes(request.status),
        )
      : undefined;
  const committedSeats = seatLayout
    ? numberSavedSeats(seatLayout.seatPositions)
    : allSeats;
  const committedSeatIds = new Set(committedSeats.map((seat) => seat.id));
  const unplacedStudents = Object.keys(studentStatuses).filter(
    (seatId) => !committedSeatIds.has(seatId),
  );
  function focusSection(section: HTMLElement | null) {
    if (!section) return;
    const notifications = section
      .closest(".dashboard-content")
      ?.querySelector<HTMLElement>(".lct-help-notifications");
    section.style.scrollMarginTop = `${(notifications?.offsetHeight ?? 0) + 12}px`;
    section.focus({ preventScroll: true });
    section.scrollIntoView({ block: "start" });
  }
  const openSeatDetails = useCallback((seatId: string) => {
    setSelectedMonitoringSeatId(seatId);
    requestAnimationFrame(() => {
      focusSection(detailRef.current);
    });
  }, []);
  useEffect(() => {
    if (!focusSeat) return;
    const id = requestAnimationFrame(() => openSeatDetails(focusSeat.id));
    return () => cancelAnimationFrame(id);
  }, [focusSeat, openSeatDetails]);
  function closeSeatDetails() {
    setSelectedMonitoringSeatId(null);
    focusSection(layoutGroupRef.current);
  }
  return (
    <div className="lct-dashboard-page">
      <header className="lct-page-heading">
        <div className="lct-page-title">
          <span className="lct-page-icon">
            <LayoutDashboard size={23} aria-hidden="true" />
          </span>
          <div>
            <h2>대시보드</h2>
            <p>수강생의 실습 상황과 도움이 필요한 좌석을 확인해요.</p>
          </div>
        </div>
        <div className="class-date">
          <CalendarDays size={16} aria-hidden />
          {new Date().toLocaleDateString("ko-KR", {
            month: "long",
            day: "numeric",
            weekday: "long",
          })}
        </div>
      </header>
      <DashboardSummary
        seats={committedSeats}
        studentStatuses={studentStatuses}
        helpRequests={helpRequests}
        connectionStatus={connectionStatus}
      />
      {connectionStatus === "connected" && (
        <LectureSignals students={studentStatuses} />
      )}
      {connectionStatus !== "connected" && (
        <div className="lct-connection-notice" role="status">
          <WifiOff size={17} aria-hidden="true" />
          <span>
            서버 연결 {connectionStatus === "connecting" ? "대기 중" : "끊김"} ·
            좌석 접속 및 지원 상태를 확인할 수 없습니다.
          </span>
        </div>
      )}
      {unplacedStudents.length > 0 && (
        <section className="lct-card">
          배치도에 없는 연결 좌석:{" "}
          {unplacedStudents
            .map(
              (seatId) =>
                `${seatId.startsWith("online-") ? "온라인-" : ""}${studentStatuses[seatId].seatNumber}번 (기존 좌석)`,
            )
            .join(", ")}
        </section>
      )}
      <section
        ref={layoutGroupRef}
        tabIndex={-1}
        className="lct-card lct-seat-layout-group"
        aria-label="수강생 좌석 배치도"
      >
        <div className="lct-seat-group-heading">
          <div>
            <h3>좌석 배치도</h3>
          </div>
          <div className="lct-legend" aria-label="좌석 상태 범례">
            {[
              ["normal", "접속 중"],
              ["help", "조교 호출"],
              ["in_progress", "지원 중"],
              ["error", "오류 발생"],
              ["recovering", "재접속 대기"],
              ["offline", "미접속"],
              ["unknown", "확인 불가"],
            ].map(([tone, label]) => (
              <span key={tone}>
                <i className={tone} aria-hidden="true" />
                {label}
              </span>
            ))}
          </div>
        </div>
        <SeatLayout
          statusKnown={connectionStatus === "connected"}
          layout={layout}
          selectedMonitoringSeatId={selectedMonitoringSeatId}
          onSelectMonitoringSeat={openSeatDetails}
          studentStatuses={studentStatuses}
          helpRequests={connectionStatus === "connected" ? helpRequests : []}
        />
      </section>
      {!isEditing && selectedSeat && (
        <div ref={detailRef} className="lct-detail-anchor" tabIndex={-1}>
          <SeatDetailPanel
            key={`${selectedSeat.id}:${selectedStudent?.sessionId ?? "empty"}`}
            seat={selectedSeat}
            studentStatus={selectedStudent}
            viewingEnabled={viewingEnabled}
            helpRequest={activeRequest}
            selectedCall={
              focusSeat?.id === selectedSeat.id ? focusSeat : undefined
            }
            connectionStatus={connectionStatus}
            serverRunId={serverRun?.id}
            onOpenHelpRequests={onOpenHelpRequests}
            onClose={closeSeatDetails}
          />
        </div>
      )}
    </div>
  );
}
