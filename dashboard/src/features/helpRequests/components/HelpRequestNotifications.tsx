import { seatNumberText } from "../../../../../shared/seat-number.mjs";
import {
  BellRing,
  CheckCircle2,
  Clock3,
  Monitor,
  WifiOff,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { useState } from "react";
import { HelpCaptureStatus } from "../../../shared/components/HelpCaptureStatus";
import type { ConnectionStatus } from "../../../shared/hooks/useLiveDashboard";
import type {
  HelpRequest,
  StudentStatus,
} from "../../../shared/types/dashboard";
import { canStartHelp } from "../utils/helpQueue";
import HelpRequestActions from "./HelpRequestActions";
interface HelpRequestNotificationsProps {
  onShowWork: (id: string) => void;
  pendingRequests: HelpRequest[];
  studentStatuses: Record<string, StudentStatus>;
  acceptedNotices: HelpRequest[];
  connectionStatus: ConnectionStatus;
}

export default function HelpRequestNotifications({
  pendingRequests,
  onShowWork,
  studentStatuses,
  acceptedNotices,
  connectionStatus,
}: HelpRequestNotificationsProps) {
  function seatNumberFor(request: HelpRequest) {
    const student = studentStatuses[request.seatId];
    return student?.activeHelpRequestId === request.id
      ? seatNumberText(request.seatId, student.seatNumber)
      : seatNumberText(request.seatId, request.seatNumber);
  }
  const [isExpanded, setIsExpanded] = useState(true);
  const isDisconnected = connectionStatus !== "connected";

  return (
    <section
      className="lct-help-notifications"
      aria-label="실시간 조교 호출 알림"
      hidden={pendingRequests.length === 0 && acceptedNotices.length === 0}
    >
      {pendingRequests.length > 0 && (
        <div className="lct-pending-notifications">
          <div className="lct-notification-heading" role="status">
            <span className="lct-notification-icon">
              <BellRing size={20} aria-hidden="true" />
            </span>
            <div className="lct-notification-title">
              <strong>조교 지원 요청</strong>
              <span>수강생이 지원을 기다리고 있습니다.</span>
            </div>
            <span className="lct-notification-count">
              미수락 {pendingRequests.length}건
            </span>
            <button
              type="button"
              className="lct-notification-toggle"
              aria-expanded={isExpanded}
              aria-controls="lct-pending-list"
              onClick={() => setIsExpanded((previous) => !previous)}
            >
              {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              {isExpanded ? "접기" : "펼치기"}
            </button>
          </div>
          {isDisconnected && (
            <p className="lct-notification-offline">
              <WifiOff size={14} aria-hidden="true" /> 서버 재연결 중 · 최신
              상태 확인 대기
            </p>
          )}
          <ul
            id="lct-pending-list"
            className="lct-notification-list"
            hidden={!isExpanded}
          >
            {pendingRequests.map((request) => (
              <li className="lct-notification-row" key={request.id}>
                <div className="lct-notification-student">
                  <span className="lct-notification-seat-icon">
                    <Monitor size={18} aria-hidden="true" />
                  </span>
                  <div>
                    <strong>
                      {request.seatId.startsWith("online-") ? "온라인 " : ""}
                      {seatNumberFor(request)}번 좌석
                    </strong>
                    <span className="lct-notification-time">
                      <Clock3 size={12} aria-hidden="true" />{" "}
                      {new Date(request.requestedAt).toLocaleTimeString(
                        "ko-KR",
                      )}{" "}
                      호출
                      {studentStatuses[request.seatId]?.isRecovering
                        ? " · 재접속 대기"
                        : ""}
                    </span>
                  </div>
                </div>
                <div className="lct-notification-actions">
                  <HelpCaptureStatus
                    student={studentStatuses[request.seatId]}
                    requestId={request.id}
                  />
                  <button
                    type="button"
                    className="lct-help-work-button"
                    onClick={() => onShowWork(request.seatId)}
                  >
                    <Monitor size={16} aria-hidden="true" /> 실습 보기
                  </button>
                  <HelpRequestActions
                    request={request}
                    disabled={isDisconnected}
                    canStart={canStartHelp(
                      request,
                      studentStatuses[request.seatId],
                    )}
                  />
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div
        className="lct-accepted-notifications"
        role="status"
        aria-live="polite"
      >
        {acceptedNotices.map((request) => (
          <div className="lct-accepted-notice" key={request.id}>
            <CheckCircle2 size={18} aria-hidden="true" />
            <span>
              <strong>
                {request.seatId.startsWith("online-") ? "온라인 " : ""}
                {seatNumberFor(request)}번 좌석
              </strong>{" "}
              ·{" "}
              {request.status === "completed"
                ? "지원이 완료되었습니다."
                : "지원을 시작했습니다."}
            </span>
            <span className="lct-accepted-state">
              {request.status === "completed" ? "지원 완료" : "지원 중"}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
