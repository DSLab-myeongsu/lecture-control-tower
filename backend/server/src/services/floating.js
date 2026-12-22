import { randomBytes } from "node:crypto";
import { matchesSecret } from "./studentAuth.js";

const credentials = new WeakMap();
const secret = () => randomBytes(32).toString("base64url");

// The desktop owns the seat. Temporary tickets can only open a scoped editor session.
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
  state.editor = { host, token: secret(), lastSeen: Date.now() };
  student.editorPreviouslyConnected = true;
  resetLiveWorkspace(student);
  return state.editor.token;
}
export function resetLiveWorkspace(student) {
  // Keep recorded snapshots available in history when the editor leaves this scope.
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
export function editorExpired(student) {
  const editor = credentials.get(student)?.editor;
  return editor && Date.now() - editor.lastSeen > 30000;
}
// Only an editor that explicitly advertises a trusted, shared workspace may
// accept a capture. A replacement editor never inherits an outstanding job.
export function advertiseCapture(student, ready) {
  const editor = student.floating
    ? credentials.get(student)?.editor
    : (student.directCapture ??= {});
  if (!editor) return;
  editor.ready = ready === true && student.workSharingAllowed === true;
  if (!editor.ready) delete editor.capture;
}
export function canCapture(student) {
  return (
    student.workSharingAllowed === true &&
    (student.floating
      ? credentials.get(student)?.editor
      : student.directCapture
    )?.ready === true &&
    !editorExpired(student)
  );
}
export function requestCapture(student, id) {
  const editor = student.floating
    ? credentials.get(student)?.editor
    : student.directCapture;
  if (editor && canCapture(student))
    editor.capture = { id, expires: Date.now() + 15000 };
}
export function expireCapture(student) {
  const editor = student.floating
    ? credentials.get(student)?.editor
    : student.directCapture;
  if (!editor?.capture || editor.capture.expires > Date.now()) return false;
  delete editor.capture;
  return true;
}
export function captureCommand(student, request) {
  const job = (
    student.floating ? credentials.get(student)?.editor : student.directCapture
  )?.capture;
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
export function detachEditor(student) {
  credentials.delete(student);
  student.workSharingAllowed = false;
  student.aiAllowed = false;
  for (const item of student.workSnapshots ?? [])
    item.aiAllowedAtCapture = false;
  for (const item of student.analysisEventReferences?.values() ?? [])
    item.aiAllowedAtCapture = false;
  student.aiResults?.clear();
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

// JPEG bytes never enter the journal, event stream or dashboard list.
export function createAttachments() {
  const images = new Map();
  const maxSize = 3 * 1024 * 1024;
  let size = 0;
  function remove(id) {
    const item = images.get(id);
    if (!item) return;
    size -= item.image.length;
    clearTimeout(item.timer);
    images.delete(id);
  }
  return {
    validate(image) {
      if (!image) return null;
      if (
        typeof image !== "string" ||
        image.length > maxSize ||
        !/^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]+={0,2}$/.test(image) ||
        !Buffer.from(image.slice(23), "base64")
          .subarray(-2)
          .equals(Buffer.from([255, 217]))
      )
        return "3MB 이하의 JPEG 화면만 첨부할 수 있어요.";
      if (size + image.length > 96 * 1024 * 1024)
        return "화면 저장 공간이 부족해요. 화면을 제외하고 보내 주세요.";
      return null;
    },
    save(id, image) {
      if (!image || images.has(id)) return;
      const timer = setTimeout(() => remove(id), 30 * 60_000);
      timer.unref();
      images.set(id, { image, timer });
      size += image.length;
    },
    get: (id) => images.get(id)?.image,
    remove,
    clear() {
      for (const id of images.keys()) remove(id);
    },
  };
}
