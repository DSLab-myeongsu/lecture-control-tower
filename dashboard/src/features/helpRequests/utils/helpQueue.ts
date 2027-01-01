import { seatNumberText } from "../../../../../shared/seat-number.mjs";
import type {
  HelpRequest,
  StudentStatus,
} from "../../../shared/types/dashboard";

export function isCurrentHelpRequest(
  request: HelpRequest,
  student?: StudentStatus,
) {
  return Boolean(
    student &&
    (student.isConnected || student.isRecovering) &&
    student.activeHelpRequestId === request.id,
  );
}

export function canStartHelp(request: HelpRequest, student?: StudentStatus) {
  return Boolean(
    student?.isConnected && student.activeHelpRequestId === request.id,
  );
}

export function sortHelpRequests(requests: readonly HelpRequest[]) {
  // 지원 대기 호출부터 오래 기다린 순으로 정렬하고 나머지 이력은 최신순으로 표시한다.
  return [...requests].sort((first, second) => {
    const firstPending = first.status === "pending";
    const secondPending = second.status === "pending";
    if (firstPending !== secondPending) return firstPending ? -1 : 1;
    const timeOrder = first.requestedAt.localeCompare(second.requestedAt);
    return (
      (firstPending ? timeOrder : -timeOrder) ||
      first.id.localeCompare(second.id)
    );
  });
}
// 수강생이 현재 호출 중이면 배정된 번호를, 아니면 호출 당시의 번호를 표시한다.
export function helpSeatLabel(request: HelpRequest, student?: StudentStatus) {
  const seatNumber =
    student?.activeHelpRequestId === request.id
      ? student.seatNumber
      : request.seatNumber;
  return `${request.seatId.startsWith("online-") ? "온라인 " : ""}${seatNumberText(request.seatId, seatNumber)}번 좌석`;
}

export function helpWaitingText(request: HelpRequest, now: number) {
  const minutes = Math.floor((now - Date.parse(request.requestedAt)) / 60_000);
  return minutes > 0 ? `${minutes}분째 대기` : "방금 호출";
}
