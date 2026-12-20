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
