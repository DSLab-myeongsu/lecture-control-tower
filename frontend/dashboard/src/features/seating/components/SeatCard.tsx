import { levels } from "../../../shared/levels";
import {
  Bell,
  CircleAlert,
  Monitor,
  CheckCircle,
  LifeBuoy,
  Lock,
  Globe,
} from "lucide-react";
import type { Seat, StudentStatus } from "../../../shared/types/dashboard";
import {
  getSeatTone,
  getSeatConnectionLabel,
  isSeatProtected,
  type ActiveSeatHelpStatus,
} from "../utils/seatStatus";

interface SeatCardProps {
  seat: Seat;
  studentStatus?: StudentStatus;
  helpStatus?: ActiveSeatHelpStatus;
  isSelected: boolean;
  isEditing: boolean;
  disabled?: boolean;
  statusKnown: boolean;
  onSelect: () => void;
}

export default function SeatCard({
  seat,
  studentStatus,
  helpStatus,
  isSelected,
  isEditing,
  statusKnown,
  disabled = false,
  onSelect,
}: SeatCardProps) {
  const isOnline = seat.id.startsWith("online-");
  const SeatIcon = isOnline ? Globe : Monitor;
  const hasHelpRequest = helpStatus === "pending";
  const isSupporting = helpStatus === "in_progress";
  const hasError = !!studentStatus?.hasError;
  const isConnected = !!studentStatus?.isConnected;

  const isRecovering = Boolean(studentStatus?.isRecovering);
  const isProtected = isSeatProtected(studentStatus);
  const connectionLabel = getSeatConnectionLabel(studentStatus, statusKnown);
  const tone = !statusKnown
    ? "unknown"
    : isEditing && !isOnline
      ? isProtected
        ? isRecovering
          ? "recovering protected"
          : "normal protected"
        : "offline"
      : getSeatTone(studentStatus, helpStatus);
  const statusLabel = !statusKnown
    ? connectionLabel
    : [
        connectionLabel,
        isSupporting && "지원 중",
        hasHelpRequest && "조교 호출",
        studentStatus?.screenShareRequestState === "student_pending" &&
          "화면 공유 요청",
        hasError && "오류 발생",
        studentStatus?.signal && levels[studentStatus.signal],
      ]
        .filter(Boolean)
        .join(", ");
  return (
    <button
      type="button"
      className={`lct-seat ${isOnline ? `online-seat ${!statusKnown ? "" : isConnected ? "online-connected" : "online-disconnected"}` : ""} ${tone} ${isEditing && isOnline && isProtected ? "protected" : ""} ${isSelected ? "selected" : ""} ${isEditing ? "editable" : ""}`}
      title={`${seat.label} · ${statusLabel}${isEditing && statusKnown ? (isProtected ? " · 번호 유지 · 이동·삭제 불가" : " · 클릭: 삭제 · 오른쪽 클릭: 선택 · 드래그: 이동") : ""}`}
      aria-label={`${seat.label}, ${statusLabel}`}
      aria-pressed={isSelected}
      disabled={disabled}
      onClick={onSelect}
    >
      {studentStatus?.signal && isConnected && (
        <i
          className={"floating-dot " + studentStatus.signal}
          aria-hidden="true"
        />
      )}
      <SeatIcon size={22} aria-hidden="true" />
      <strong>{seat.label}</strong>
      <span className="lct-seat-indicators">
        {!statusKnown ? (
          <small>확인 불가</small>
        ) : isEditing ? (
          isProtected ? (
            <>
              <Lock size={12} />
              <small>{connectionLabel}</small>
            </>
          ) : (
            <small>미접속</small>
          )
        ) : (
          <>
            {isSupporting && (
              <span className="lct-seat-help-label">
                <LifeBuoy size={11} aria-hidden="true" /> 지원 중
              </span>
            )}
            {studentStatus?.screenShareRequestState === "student_pending" &&
              isConnected && (
                <span className="lct-seat-help-label">
                  <Bell size={11} aria-hidden="true" /> 화면 공유 요청
                </span>
              )}
            {hasHelpRequest && (
              <span className="lct-seat-help-label">
                <Bell size={11} aria-hidden="true" /> 호출
              </span>
            )}
            {hasError && (
              <CircleAlert
                size={13}
                className="error lct-seat-error-icon"
                aria-label="오류 발생"
              />
            )}
            {isOnline ? (
              <small className="lct-online-connection">
                <i aria-hidden="true" />
                {connectionLabel}
              </small>
            ) : (
              <>
                {isConnected &&
                  !isSupporting &&
                  !hasHelpRequest &&
                  !hasError && <CheckCircle size={14} aria-label="접속 중" />}
                {!isConnected && <small>{connectionLabel}</small>}
              </>
            )}
          </>
        )}
      </span>
    </button>
  );
}
