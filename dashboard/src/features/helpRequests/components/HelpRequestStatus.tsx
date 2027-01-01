import { ChevronDown, CircleCheck } from "lucide-react";
import type {
  HelpRequest,
  StudentStatus,
} from "../../../shared/types/dashboard";
import { helpSeatLabel } from "../utils/helpQueue";

interface HelpRequestStatusProps {
  pendingCount: number;
  studentStatuses: Record<string, StudentStatus>;
  acceptedNotices: HelpRequest[];
  isExpanded: boolean;
  onExpand: () => void;
}

// 접은 호출 알림의 건수와 지원 시작 및 완료 안내를 상단에 표시한다.
export default function HelpRequestStatus({
  pendingCount,
  studentStatuses,
  acceptedNotices,
  isExpanded,
  onExpand,
}: HelpRequestStatusProps) {
  return (
    <>
      <div
        className="lct-accepted-notifications"
        role="status"
        aria-live="polite"
      >
        {acceptedNotices.map((request) => (
          <div className="lct-accepted-notice" key={request.id}>
            <CircleCheck size={18} aria-hidden="true" />
            <span>
              <strong>
                {helpSeatLabel(request, studentStatuses[request.seatId])}
              </strong>{" "}
              ·{" "}
              {request.status === "completed"
                ? "지원이 완료되었습니다."
                : "지원을 시작했습니다."}
            </span>
            <span className={`lct-request-status ${request.status}`}>
              {request.status === "completed" ? "지원 완료" : "지원 중"}
            </span>
          </div>
        ))}
      </div>
      {!isExpanded && pendingCount > 0 && (
        <button
          type="button"
          className="lct-notification-folded"
          aria-expanded={false}
          aria-controls="lct-pending-list"
          aria-label={`조교 지원 요청 미수락 ${pendingCount}건 펼치기`}
          onClick={onExpand}
        >
          <span className="lct-request-status pending">
            조교 지원 요청 · 미수락 {pendingCount}건
          </span>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
      )}
    </>
  );
}
