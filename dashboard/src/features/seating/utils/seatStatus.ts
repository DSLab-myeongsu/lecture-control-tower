import type {
  HelpRequest,
  HelpRequestStatus,
  StudentStatus,
} from "../../../shared/types/dashboard";

export type ActiveSeatHelpStatus = Extract<
  HelpRequestStatus,
  "pending" | "in_progress"
>;

export function getSeatHelpStatuses(
  helpRequests: readonly HelpRequest[],
  studentStatuses: Record<string, StudentStatus>,
): Map<string, ActiveSeatHelpStatus> {
  const statuses = new Map<string, ActiveSeatHelpStatus>();
  for (const request of helpRequests) {
    // 현재 접속 세션의 호출만 좌석 상태에 반영한다. 과거 호출 이력은 별도로 유지한다.
    const student = studentStatuses[request.seatId];
    if (
      (!student?.isConnected && !student?.isRecovering) ||
      student.activeHelpRequestId !== request.id
    )
      continue;
    if (request.status === "in_progress") {
      statuses.set(request.seatId, "in_progress");
    } else if (request.status === "pending" && !statuses.has(request.seatId)) {
      statuses.set(request.seatId, "pending");
    }
  }
  return statuses;
}

export function getSeatConnectionLabel(
  studentStatus?: StudentStatus,
  statusKnown = true,
) {
  if (!statusKnown) return "확인 불가";
  return studentStatus?.isConnected
    ? "접속 중"
    : studentStatus?.isRecovering
      ? "재접속 대기"
      : "미접속";
}

export function getSeatTone(
  studentStatus?: StudentStatus,
  helpStatus?: ActiveSeatHelpStatus,
  statusKnown = true,
) {
  if (!statusKnown) return "unknown";
  if (studentStatus?.isRecovering) return "recovering";
  if (!studentStatus?.isConnected) return "offline";
  if (helpStatus === "in_progress") return "in_progress";
  if (helpStatus === "pending") return "help";
  if (studentStatus?.hasError) return "error";
  return "normal";
}

export const isSeatProtected = (student?: StudentStatus) =>
  Boolean(student?.isConnected || student?.isRecovering);

export type SeatScreenShareBadgeState =
  | "student_pending"
  | "accepted"
  | "active";

const ACTIVE_SEAT_SCREEN_SHARE_STATES = new Set<string>([
  "student_pending",
  "accepted",
  "active",
]);

export function getSeatScreenShareState(
  studentStatus?: StudentStatus,
  statusKnown = true,
): SeatScreenShareBadgeState | null {
  if (!statusKnown || !studentStatus?.isConnected) return null;
  const state = studentStatus.screenShareRequestState;
  if (typeof state === "string" && ACTIVE_SEAT_SCREEN_SHARE_STATES.has(state))
    return state as SeatScreenShareBadgeState;
  return null;
}

export function getSeatScreenShareLabel(
  state: SeatScreenShareBadgeState | null,
): string | null {
  if (state === "student_pending") return "화면 공유 요청";
  if (state === "accepted") return "화면 공유 대기";
  if (state === "active") return "화면 공유 중";
  return null;
}
