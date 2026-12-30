import {
  clearDiagnosisHistory,
  clearPendingDiagnosisSnapshots,
} from "./diagnosisHistory.js";
import { randomBytes } from "node:crypto";
import { matchesSecret } from "./studentAuth.js";

const credentials = new WeakMap();
const secret = () => randomBytes(32).toString("base64url");

// Chrome 세션이 좌석을 소유하며 임시 티켓은 해당 편집기 세션만 연다.
export function ticketFor(student) {
  if (!student.floating || student.floatingShare === false) return null;
  let state = credentials.get(student);
  if (!state) {
    state = {};
    credentials.set(student, state);
  }
  if (state.editor) return null;
  if (!state.ticket || state.ticket.expires <= Date.now() + 5000)
    state.ticket = { value: secret(), expires: Date.now() + 60000 };
  return { ...state.ticket, automatic: student.floatingShare === true };
}
export function validEditorTicket(student, ticket) {
  const state = credentials.get(student);
  return Boolean(
    state?.ticket &&
    !state.editor &&
    state.ticket.expires > Date.now() &&
    matchesSecret(ticket, state.ticket.value),
  );
}
export function pair(student, ticket, host) {
  if (!validEditorTicket(student, ticket)) return null;
  const state = credentials.get(student);
  state.ticket = null;
  state.resumeToken = null;
  state.editor = { host, token: secret(), lastSeen: Date.now() };
  student.editorPreviouslyConnected = true;
  resetLiveWorkspace(student);
  return state.editor.token;
}
// 기존 실습 창이 살아 있는 동안에는 다른 창의 자동 복원이 세션을 가져가지 못한다.
export function editorResumeConflict(student, token, host) {
  const editor = credentials.get(student)?.editor;
  return Boolean(
    editor &&
    editor.host !== host &&
    !editorExpired(student) &&
    matchesSecret(token, editor.token),
  );
}
// 기존 편집기 토큰으로 새 확장 호스트를 연결하고 이전 작업 공간을 무효화한다.
export function resumeEditor(student, token, host) {
  if (!student.floating || student.floatingShare !== true) return false;
  const state = credentials.get(student);
  const editor = state?.editor;
  if (!state || !matchesSecret(token, editor?.token ?? state.resumeToken ?? ""))
    return false;
  state.editor = { host, token, lastSeen: Date.now() };
  state.resumeToken = null;
  state.ticket = null;
  student.workSharingAllowed = false;
  resetLiveWorkspace(student);
  return true;
}
export function resetLiveWorkspace(student) {
  // 편집기 연결 종료 후에도 기존 스냅샷 이력은 보존한다.
  student.liveWorkspaceRevision = (student.liveWorkspaceRevision ?? 0) + 1;
  delete student.telemetry;
}
export function isLiveWorkspaceSnapshot(student, snapshot) {
  return snapshot.liveWorkspaceRevision === student.liveWorkspaceRevision;
}
export function liveWorkspaceSnapshotId(student) {
  if (!editorBound(student) || student.workSharingAllowed !== true) return null;
  return (
    student.workSnapshots?.find((item) =>
      isLiveWorkspaceSnapshot(student, item),
    )?.id ?? null
  );
}
export function editorBound(student) {
  return Boolean(credentials.get(student)?.editor);
}
// 토큰 보유 중인 편집기가 끊긴 경우에만 자동 재연결 상태를 표시한다.
export function editorReconnectPending(student) {
  const state = credentials.get(student);
  return Boolean(
    student.chromeOwner &&
    student.floatingShare === true &&
    !state?.editor &&
    state?.resumeToken,
  );
}
export function editorExpired(student) {
  const editor = credentials.get(student)?.editor;
  return editor && Date.now() - editor.lastSeen > 30000;
}
function captureEditor(student, createDirect = false) {
  if (student.floating) return credentials.get(student)?.editor;
  if (createDirect) return (student.directCapture ??= {});
  return student.directCapture;
}
// 신뢰 및 공유를 명시한 편집기만 수집을 요청받으며 새 편집기에 작업을 승계하지 않는다.
export function advertiseCapture(student, ready) {
  const editor = captureEditor(student, true);
  if (!editor) return;
  editor.ready = ready === true && student.workSharingAllowed === true;
  if (!editor.ready) delete editor.capture;
}
export function canCapture(student) {
  return (
    student.workSharingAllowed === true &&
    captureEditor(student)?.ready === true &&
    !editorExpired(student)
  );
}
export function requestCapture(student, id) {
  const editor = captureEditor(student);
  if (editor && canCapture(student))
    editor.capture = { id, expires: Date.now() + 15000 };
}
export function expireCapture(student) {
  const editor = captureEditor(student);
  if (!editor?.capture || editor.capture.expires > Date.now()) return false;
  delete editor.capture;
  return true;
}
export function captureCommand(student, request) {
  const job = captureEditor(student)?.capture;
  if (
    !job ||
    !canCapture(student) ||
    job.expires <= Date.now() ||
    job.id !== request?.captureSnapshotId ||
    student.seenWorkIds?.has(job.id)
  )
    return null;
  return job.id;
}
export function captureState(student, request) {
  if (!request?.floatingCapture) return undefined;
  const item = student.workSnapshots?.find(
    (s) => s.id === request.captureSnapshotId && s.trigger === "help_requested",
  );
  if (item) return { status: "received", capturedAt: item.capturedAt };
  return {
    status: captureCommand(student, request) ? "pending" : "unavailable",
  };
}
export function editorMatches(student, token, host, { touch = true } = {}) {
  const editor = credentials.get(student)?.editor;
  if (
    !editor ||
    Date.now() - editor.lastSeen > 30000 ||
    editor.host !== host ||
    !matchesSecret(token, editor.token)
  )
    return false;
  if (touch) editor.lastSeen = Date.now();
  return true;
}
export function detachEditor(
  student,
  { preserveSession = false, workspaceTransition = false } = {},
) {
  const state = credentials.get(student);
  // 연결 만료 시에도 현재 Chrome 좌석의 재연동 토큰은 유지한다.
  if (preserveSession && state) {
    if (state.editor) state.resumeToken = state.editor.token;
    state.editor = null;
  } else credentials.delete(student);
  student.workSharingAllowed = false;
  student.aiAllowed = false;
  // 창 전환은 Chrome 동의 철회가 아니므로 기존 진단 이력을 보존한다.
  if (!workspaceTransition) {
    for (const item of student.workSnapshots ?? [])
      item.aiAllowedAtCapture = false;
    for (const item of student.analysisEventReferences?.values() ?? [])
      item.aiAllowedAtCapture = false;
    student.aiResults?.clear();
    clearDiagnosisHistory(student);
    clearPendingDiagnosisSnapshots(student);
  }
  resetLiveWorkspace(student);
  // Chrome 공유는 편집기 연동 해제와 독립적으로 유지한다.
  if (!student.chromeOwner) {
    delete student.screenShare;
    student.screenShareInvite = null;
    student.acceptedScreenShareInvite = null;
    student.screenShareRequestState = null;
    student.screenShareRequestExpiresAt = null;
  } else if (student.screenShare?.channel !== "chrome") {
    delete student.screenShare;
  }
}
