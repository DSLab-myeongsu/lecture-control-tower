import {
  BellRing,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  WifiOff,
} from "lucide-react";
import { useEffect, useState } from "react";
import { HelpCaptureStatus } from "../../../shared/components/HelpCaptureStatus";
import type { ConnectionStatus } from "../../../shared/hooks/useLiveDashboard";
import type {
  HelpRequest,
  StudentStatus,
} from "../../../shared/types/dashboard";
import {
  canStartHelp,
  helpSeatLabel,
  helpWaitingText,
} from "../utils/helpQueue";
import HelpRequestActions from "./HelpRequestActions";

// 한 줄에 표시하는 호출 수. 나머지는 더 보기를 눌러 펼친다.
const VISIBLE_REQUESTS = 3;
const WAITING_REFRESH_MS = 15_000;

interface HelpRequestNotificationsProps {
  onShowWork: (id: string) => void;
  pendingRequests: HelpRequest[];
  studentStatuses: Record<string, StudentStatus>;
  connectionStatus: ConnectionStatus;
  isExpanded: boolean;
  onFold: () => void;
}

export default function HelpRequestNotifications({
  pendingRequests,
  onShowWork,
  studentStatuses,
  connectionStatus,
  isExpanded,
  onFold,
}: HelpRequestNotificationsProps) {
  const [showsAll, setShowsAll] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const isDisconnected = connectionStatus !== "connected";
  const hiddenCount = pendingRequests.length - VISIBLE_REQUESTS;
  const isVisible = isExpanded && pendingRequests.length > 0;

  useEffect(() => {
    if (!isVisible) return;
    const update = () => setNow(Date.now());
    const initial = setTimeout(update);
    const refresh = setInterval(update, WAITING_REFRESH_MS);
    return () => {
      clearTimeout(initial);
      clearInterval(refresh);
    };
  }, [isVisible, pendingRequests]);

  return (
    <section
      className="lct-help-notifications"
      aria-label="실시간 조교 호출 알림"
      hidden={!isVisible}
    >
      <div className="lct-pending-notifications">
        <div className="lct-notification-heading" role="status">
          <BellRing size={17} aria-hidden="true" />
          <strong>
            조교 지원 요청 <b>{pendingRequests.length}건</b>
          </strong>
        </div>
        <ul id="lct-pending-list" className="lct-notification-list">
          {(showsAll
            ? pendingRequests
            : pendingRequests.slice(0, VISIBLE_REQUESTS)
          ).map((request) => {
            const student = studentStatuses[request.seatId];
            const seatLabel = helpSeatLabel(request, student);
            return (
              <li className="lct-notification-row" key={request.id}>
                <button
                  type="button"
                  className="lct-notification-seat"
                  title="실습 보기"
                  aria-label={`${seatLabel} 실습 보기`}
                  onClick={() => onShowWork(request.seatId)}
                >
                  {seatLabel}
                  <ChevronRight size={15} aria-hidden="true" />
                </button>
                <span
                  className="lct-notification-time"
                  title={`${new Date(request.requestedAt).toLocaleTimeString("ko-KR")} 호출`}
                >
                  {student?.isRecovering
                    ? "재접속 대기"
                    : helpWaitingText(request, now)}
                </span>
                <HelpRequestActions
                  request={request}
                  disabled={isDisconnected}
                  canStart={canStartHelp(request, student)}
                />
                <HelpCaptureStatus student={student} requestId={request.id} />
              </li>
            );
          })}
        </ul>
        <div className="lct-notification-tools">
          {hiddenCount > 0 && (
            <button
              type="button"
              aria-expanded={showsAll}
              aria-controls="lct-pending-list"
              onClick={() => setShowsAll((previous) => !previous)}
            >
              {showsAll ? (
                <ChevronUp size={16} aria-hidden="true" />
              ) : (
                <ChevronDown size={16} aria-hidden="true" />
              )}
              {showsAll ? "줄여 보기" : `${hiddenCount}건 더 보기`}
            </button>
          )}
          <button
            type="button"
            aria-expanded={isExpanded}
            aria-controls="lct-pending-list"
            onClick={onFold}
          >
            <ChevronUp size={16} aria-hidden="true" />
            접기
          </button>
        </div>
        {isDisconnected && (
          <p className="lct-notification-offline">
            <WifiOff size={14} aria-hidden="true" /> 서버 재연결 중 · 최신 상태
            확인 대기
          </p>
        )}
      </div>
    </section>
  );
}
