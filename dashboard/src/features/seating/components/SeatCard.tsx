import { memo } from "react";
import {
  Bell,
  CircleAlert,
  Monitor,
  CheckCircle,
  LifeBuoy,
  Lock,
  Globe,
  MonitorUp,
} from "lucide-react";
import type { Seat, StudentStatus } from "../../../shared/types/dashboard";
import {
  getSeatTone,
  getSeatConnectionLabel,
  getSeatScreenShareLabel,
  getSeatScreenShareState,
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

function SeatCard({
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
  const screenShareState = !isEditing
    ? getSeatScreenShareState(studentStatus, statusKnown)
    : null;
  const hasScreenShareIndicator = screenShareState !== null;
  const screenShareLabel = getSeatScreenShareLabel(screenShareState);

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
        screenShareLabel,
        hasError && "오류 발생",
      ]
        .filter(Boolean)
        .join(", ");
  return (
    <button
      type="button"
      className={`lct-seat ${isOnline ? `online-seat ${!statusKnown ? "" : isConnected ? "online-connected" : "online-disconnected"}` : ""} ${tone} ${hasScreenShareIndicator ? "share-pending" : ""} ${isEditing && isOnline && isProtected ? "protected" : ""} ${isSelected ? "selected" : ""} ${isEditing ? "editable" : ""}`}
      title={`${seat.label} · ${statusLabel}${isEditing && statusKnown ? (isProtected ? " · 번호 유지 · 이동·삭제 불가" : " · 클릭: 삭제 · 오른쪽 클릭: 선택 · 드래그: 이동") : ""}`}
      aria-label={`${seat.label}, ${statusLabel}`}
      aria-pressed={isSelected}
      disabled={disabled}
      onClick={onSelect}
    >
      {hasScreenShareIndicator && (
        <span
          className="lct-seat-share-notification"
          title={screenShareLabel ?? "화면 공유"}
        >
          <MonitorUp size={12} aria-hidden="true" />
        </span>
      )}
      <SeatIcon size={22} aria-hidden="true" />
      {/* 온라인 여부는 아이콘으로 구분하므로 좁은 칸에는 번호만 표시한다. */}
      <strong>{seat.label.replace(/^온라인 /, "")}</strong>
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

export default memo(SeatCard);
