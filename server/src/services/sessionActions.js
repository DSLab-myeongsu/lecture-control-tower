import {
  clearDiagnosisHistory,
  clearPendingDiagnosisSnapshots,
} from "./diagnosisHistory.js";
import {
  issueSession,
  sessionToken,
  validReconnect,
  validSession,
  rememberRegistration,
  registrationHistory,
  registrationRequestHash,
} from "./studentAuth.js";
import { randomUUID } from "node:crypto";

import { ZERO_ONLINE_NUMBER } from "../../../shared/seat-number.mjs";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_WORK_SYNC_EVENTS = 500;
const MAX_SEEN_WORK_IDS = 2000;
import { processUpload, RequestBodyError } from "../http/json.js";
import {
  applyTelemetrySummary,
  rememberAnalysisEvent,
  workSnapshotValidationError,
} from "../repositories/studentTelemetry.js";

// 저장 시점의 기존 동의를 무효화하고 새 동의 이후의 스냅샷만 분석에 사용한다.
function revokeAnalysisConsent(student) {
  student.aiAllowed = false;
  for (const snapshot of student.workSnapshots ?? [])
    snapshot.aiAllowedAtCapture = false;
  for (const snapshot of student.analysisEventReferences?.values() ?? [])
    snapshot.aiAllowedAtCapture = false;
  student.aiResults?.clear();
  clearDiagnosisHistory(student);
  clearPendingDiagnosisSnapshots(student);
}

import {
  canCapture,
  liveWorkspaceSnapshotId,
  requestCapture,
} from "./editorSession.js";
// 화면 공유 참여자는 서버에서 제공하는 공용 STUN 설정만 사용한다.
function screenIceServers(stunUrls) {
  return stunUrls.map((url) => ({ urls: url }));
}

import {
  pruneScreenViewers,
  closeScreenViewer,
  registerScreenViewer,
  mergeIceCandidates,
  activeRelayViewers,
  updateRelayViewer,
} from "./screenSignaling.js";
const MAX_SCREEN_FRAME_LENGTH = 900_000;
const MAX_SCREEN_FRAME_BODY_BYTES = MAX_SCREEN_FRAME_LENGTH + 8192;
const reply = (status, data) => ({ status, data });

// 통신 방식과 독립적으로 수강생 및 조교의 업무 요청을 처리한다.
export function createSessionActions({
  analyzeHelp = async () => {},
  uploadProcessor = processUpload,
  stunUrls = ["stun:stun.l.google.com:19302"],
  onlineQuestions,
  attachments,
  students,
  recoverableStudents,
  revokedClients = new Set(),
  forceDisconnect,
  releaseRecovery,
  lectureId,
  seatLayout,
  activityLogs,
  helpRequests,
  telemetryStore,
  log,
  broadcastStudents,
  broadcastHelpRequests,
  broadcastActivityLogs,
  removeStudent,
  notify,
  screenFrame,
  wakeStudent = () => {},
}) {
  return async function handleAction({
    role,
    action,
    body,
    secureStudent,
    editor = false,
    chrome = false,
    normalizedWork = false,
    normalizedPath = null,
    connectId,
    recoveringStudent,
    token,
    bodyBytes = null,
    authorized = (student) => validSession(student, token),
  }) {
    const browserShare =
      role === "student" && action.startsWith("chrome/screen-share/");
    const actionKey = `${role}/${browserShare ? action.slice("chrome/".length) : action}`;
    let stage = "handle_action";
    function readBody(maxBytes = 8192) {
      const size =
        typeof bodyBytes === "number" && Number.isFinite(bodyBytes)
          ? bodyBytes
          : Buffer.isBuffer(body.frame)
            ? body.frame.length +
              Buffer.byteLength(JSON.stringify({ ...body, frame: null }))
            : Buffer.byteLength(JSON.stringify(body));
      if (size > maxBytes)
        throw new RequestBodyError(
          "REQUEST_TOO_LARGE",
          "Request too large",
          413,
        );
      return body;
    }
    try {
      if (actionKey === "dashboard/attachment") {
        const {
          id,
          path: attachmentPath = null,
          runId = null,
          lectureName = null,
        } = readBody();
        const targetRunDirectory =
          runId || lectureName
            ? (activityLogs.getRunDirectory?.(runId, lectureName) ?? null)
            : activityLogs.runDirectory;
        if ((runId || lectureName) && !targetRunDirectory) {
          return reply(404, { error: "저장된 실행 기록을 찾을 수 없어요." });
        }
        const image = attachments.get(id, {
          path: attachmentPath,
          runDirectory: targetRunDirectory,
        });
        return image
          ? reply(200, { image })
          : reply(404, { error: "화면이 만료되었거나 이미 처리됐어요." });
      }
      if (
        actionKey === "student/questions/send" ||
        actionKey === "student/questions/list"
      ) {
        const { seatId, clientId, text, requestId, kind, image } = readBody(
          3 * 1024 * 1024 + 16384,
        );
        const student = students.get(seatId);
        if (!student || student.clientId !== clientId)
          return reply(404, { error: "Session not found" });
        if (action === "questions/list")
          return reply(200, {
            questions: onlineQuestions.forStudent(student),
          });
        if (kind !== undefined && !["question", "professor"].includes(kind))
          return reply(400, { error: "Invalid question kind" });
        if (image && kind !== "question")
          return reply(403, {
            error: "조교에게 보내는 질문에만 화면을 첨부할 수 있습니다.",
          });
        if (image) {
          const error = attachments.validate(image);
          if (error) return reply(400, { error });
        }
        const result = onlineQuestions.create(
          student,
          text,
          seatLayout.numberFor(seatId) ?? student.seatNumber,
          requestId ?? connectId,
          {
            kind,
            attached: Boolean(image),
            anonymous: Boolean(body?.anonymous),
          },
        );
        let questionAttachmentPath = null;
        if (!result.error && image && !result.question.answeredAt) {
          questionAttachmentPath = attachments.save(result.question.id, image, {
            category: "questions",
            persist: true,
          });
        }
        if (result.error) return reply(result.status, { error: result.error });
        if (result.question.runId === activityLogs.run.id) {
          activityLogs.recordQuestion(result.question, {
            attachmentPath:
              questionAttachmentPath ??
              (result.question.attached
                ? (attachments.getPath?.(result.question.id, "questions") ??
                  null)
                : null),
          });
          broadcastActivityLogs();
        }
        notify("online-question-changed", result.question);
        return reply(200, { question: result.question });
      }
      if (
        ["dashboard/questions/tags", "dashboard/questions/present"].includes(
          actionKey,
        )
      ) {
        const { id, tags, presented, expectedRevision } = readBody();
        if (typeof id !== "string")
          return reply(400, { error: "질문을 선택하세요." });
        const result =
          action === "questions/tags"
            ? onlineQuestions.setTags(id, tags, expectedRevision)
            : onlineQuestions.present(id, presented, expectedRevision);
        if (result.error) return reply(result.status, { error: result.error });
        notify("online-question-changed", result.question);
        if (action === "questions/tags")
          notify("question-tags", onlineQuestions.tags());
        wakeStudent(students.get(result.question.seatId));
        return reply(200, { question: result.question });
      }
      if (actionKey === "dashboard/questions/answer") {
        const { id, text } = readBody(16384);
        const result = onlineQuestions.answer(id, text);
        if (!result.error) attachments?.remove(id);
        if (result.error) return reply(result.status, { error: result.error });
        if (!result.replayed) {
          notify("online-question-changed", result.question);
          wakeStudent(students.get(result.question.seatId));
        }
        return reply(200, { question: result.question });
      }
      // HTTP에는 SDP와 ICE 후보만 전달하고 영상은 직접 전송한다.
      if (actionKey === "dashboard/screen-share/signal") {
        const {
          seatId,
          viewerId,
          connectionId,
          offer,
          close,
          sessionId,
          shareId,
          trickle,
          candidates,
          iceComplete,
          offerSdp,
          relayRequested,
        } = readBody(131072);
        if (
          connectionId !== undefined &&
          (typeof connectionId !== "string" ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(
              connectionId,
            ))
        )
          return reply(400, { error: "Invalid connection ID" });
        const viewerKey = connectionId
          ? `${viewerId}:${connectionId}`
          : viewerId;
        const student = students.get(seatId);
        const share = student?.screenShare;
        if (
          (sessionId || offer || close || candidates || iceComplete) &&
          sessionId !== student?.telemetrySessionId
        )
          return reply(409, { error: "Session changed" });
        if (
          (offer ||
            close ||
            candidates ||
            iceComplete ||
            (relayRequested !== undefined && shareId !== undefined)) &&
          shareId !== share?.id
        )
          return reply(409, { error: "Share changed" });
        if (!share)
          return reply(200, {
            shareId: null,
            requestState: student?.screenShareRequestState ?? null,
          });
        const { viewers } = pruneScreenViewers(share);
        if (close) {
          closeScreenViewer(share, viewerKey, Boolean(connectionId));
          return reply(200, { ok: true });
        }
        if (offer) {
          if (
            offer.type !== "offer" ||
            typeof offer.sdp !== "string" ||
            offer.sdp.length > 100000
          )
            return reply(400, { error: "Invalid offer" });
          const status = registerScreenViewer(share, viewerKey, offer, trickle);
          if (status !== 200)
            return reply(status, {
              error: status === 429 ? "Too many viewers" : "Viewer closed",
            });
        }
        const now = Date.now();
        if (relayRequested !== undefined) {
          const status = updateRelayViewer(
            share,
            viewerKey,
            relayRequested,
            now,
          );
          if (status !== 200)
            return reply(status, {
              error: status === 429 ? "Too many viewers" : "Viewer closed",
            });
        }
        const viewer = viewers.get(viewerKey);
        if (viewer) {
          viewer.updatedAt = now;
          if (viewer.trickle && offerSdp === viewer.offer.sdp) {
            mergeIceCandidates(viewer.offerCandidates, candidates);
            if (iceComplete === true) viewer.offerIceComplete = true;
          }
        }
        const frameAt = share.frameUpdatedAt ?? share.updatedAt ?? 0;
        return reply(200, {
          shareId: share.id,
          answer: viewer?.answer ?? null,
          viewerRegistered: !!viewer,
          trickle: share.trickle === true,
          relayActive: Boolean(share.frame && Date.now() - frameAt <= 15000),
          ...(viewer?.trickle
            ? {
                answerCandidates: viewer.answerCandidates,
                answerIceComplete: viewer.answerIceComplete === true,
              }
            : {}),
          iceServers: screenIceServers(stunUrls),
        });
      }
      if (actionKey === "dashboard/screen-share/request") {
        const { seatId, cancel, accept, sessionId, stop, operationId } =
          readBody();
        const student = students.get(seatId);
        if (
          !student ||
          (sessionId && sessionId !== student.telemetrySessionId) ||
          !seatId.startsWith("online-")
        )
          return reply(404, { error: "Online session not found" });
        if (!student.screenShareAvailable)
          return reply(409, {
            error:
              "수강생이 HTTPS 서버 주소로 다시 연결해야 화면 공유를 사용할 수 있습니다.",
          });
        if (stop === true) {
          const currentOperationId =
            student.screenShare?.id ?? student.acceptedScreenShareInvite;
          // 오래된 대시보드가 새로운 요청이나 공유를 종료하지 않도록 검증한다.
          if (
            sessionId !== student.telemetrySessionId ||
            typeof operationId !== "string" ||
            operationId !== currentOperationId ||
            (!student.screenShare &&
              student.screenShareRequestState !== "accepted")
          )
            return reply(409, { error: "화면 공유 상태가 변경되었습니다." });
          const wasActive = Boolean(student.screenShare);
          delete student.screenShare;
          student.screenShareInvite = null;
          student.acceptedScreenShareInvite = null;
          student.screenShareRequestState = "cancelled";
          student.screenShareRequestExpiresAt = null;
          broadcastStudents();
          if (wasActive) notify("screen:ended", { seatId });
          wakeStudent(student);
          return reply(200, { ok: true });
        }
        if (accept === true) {
          if (
            sessionId !== student.telemetrySessionId ||
            student.screenShareRequestState !== "student_pending" ||
            student.screenShareRequestExpiresAt <= Date.now()
          )
            return reply(409, { error: "화면 공유 요청이 만료되었습니다." });
          student.acceptedScreenShareInvite = student.screenShareInvite;
          student.screenShareInvite = null;
          student.screenShareRequestState = "accepted";
          student.screenShareRequestExpiresAt = Date.now() + 300000;
          broadcastStudents();
          wakeStudent(student);
          return reply(200, { ok: true });
        }
        if (cancel === true) {
          if (
            sessionId !== student.telemetrySessionId ||
            student.screenShareRequestState !== "student_pending" ||
            student.screenShareRequestExpiresAt <= Date.now()
          )
            return reply(409, { error: "화면 공유 요청이 만료되었습니다." });
          student.screenShareInvite = null;
          student.acceptedScreenShareInvite = null;
          student.screenShareRequestState = "declined";
          student.screenShareRequestExpiresAt = null;
          broadcastStudents();
          wakeStudent(student);
          return reply(200, { ok: true });
        }
        return reply(403, {
          error: "화면 공유 요청은 수강생의 플로팅 UI에서만 가능합니다.",
        });
      }
      if (actionKey.startsWith("student/screen-share/")) {
        if (!secureStudent)
          return reply(403, {
            error: "Secure screen share transport required",
          });
        const action = actionKey.split("/").at(-1);
        const {
          seatId,
          clientId,
          shareId,
          frame,
          invite,
          answers,
          accepted,
          trickle,
          candidateUpdates,
        } = readBody(
          action === "signal"
            ? 131072
            : action === "frame"
              ? MAX_SCREEN_FRAME_BODY_BYTES
              : 8192,
        );
        const student = students.get(seatId);
        if (
          !student ||
          student.clientId !== clientId ||
          !seatId.startsWith("online-")
        )
          return reply(404, { error: "Online session not found" });
        if (!student.screenShareAvailable)
          return reply(403, { error: "Reconnect over HTTPS before sharing" });
        if (browserShare && !student.chromeOwner)
          return reply(403, { error: "Chrome 연결 전용 기능입니다." });
        if (!browserShare && student.chromeOwner && !editor)
          return reply(403, { error: "Chrome 화면 공유 경로를 사용하세요." });
        if (action === "request" && browserShare) {
          if (student.screenShare)
            return reply(409, { error: "이미 화면을 공유하고 있습니다." });
          if (
            ["student_pending", "pending", "accepted"].includes(
              student.screenShareRequestState,
            ) &&
            student.screenShareRequestExpiresAt > Date.now()
          )
            return reply(200, { ok: true });
          student.screenShareInvite = randomUUID();
          student.acceptedScreenShareInvite = null;
          student.screenShareRequestState = "student_pending";
          student.screenShareRequestExpiresAt = Date.now() + 120000;
          broadcastStudents();
          return reply(200, { ok: true });
        }
        if (action === "cancel" && browserShare) {
          if (
            !invite ||
            ![
              student.screenShareInvite,
              student.acceptedScreenShareInvite,
            ].includes(invite)
          )
            return reply(409, { error: "화면 공유 요청이 변경되었습니다." });
          student.screenShareInvite = null;
          student.acceptedScreenShareInvite = null;
          student.screenShareRequestState = "cancelled";
          student.screenShareRequestExpiresAt = null;
          broadcastStudents();
          wakeStudent(student);
          return reply(200, { ok: true });
        }
        if (action === "dismiss") {
          if (browserShare && student.screenShareRequestState !== "pending")
            return reply(409, { error: "조교 요청이 변경되었습니다." });
          if (
            !invite ||
            student.screenShareInvite !== invite ||
            student.screenShareRequestExpiresAt <= Date.now()
          )
            return reply(409, {
              error: "화면 공유 요청이 만료되었거나 취소되었습니다.",
            });
          student.acceptedScreenShareInvite = accepted === true ? invite : null;
          student.screenShareInvite = null;
          student.screenShareRequestState =
            accepted === true ? "accepted" : "declined";
          student.screenShareRequestExpiresAt =
            accepted === true ? Date.now() + 300000 : null;
          broadcastStudents();
          return reply(200, { ok: true });
        }
        if (action === "start") {
          if (browserShare && !invite)
            return reply(403, { error: "수락된 화면 공유 요청이 필요합니다." });
          if (
            !browserShare &&
            student.chromeOwner &&
            ["student_pending", "pending", "accepted"].includes(
              student.screenShareRequestState,
            )
          )
            return reply(409, {
              error: "Chrome 화면 공유 요청이 대기 중입니다.",
            });
          // 공유 요청은 수락된 유효한 초대와 일치해야 한다.
          if (
            invite != null &&
            (student.acceptedScreenShareInvite !== invite ||
              student.screenShareRequestState !== "accepted" ||
              student.screenShareRequestExpiresAt <= Date.now())
          )
            return reply(409, {
              error: "화면 공유 요청이 만료되었거나 취소되었습니다.",
            });
          if (student.screenShare)
            return reply(409, { error: "이미 화면을 공유하고 있습니다." });
          student.acceptedScreenShareInvite = null;
          student.screenShareRequestExpiresAt = null;
          student.screenShareInvite = null;
          student.screenShareRequestState = null;
          student.screenShare = {
            id: randomUUID(),
            updatedAt: Date.now(),
            frame: null,
            trickle: trickle === true,
            ...(browserShare ? { channel: "chrome" } : {}),
          };
          broadcastStudents();
          if (browserShare) wakeStudent(student);
          return reply(200, {
            shareId: student.screenShare.id,
            iceServers: screenIceServers(stunUrls),
          });
        }
        const share = student.screenShare;
        if (
          !share ||
          share.id !== shareId ||
          (share.channel === "chrome") !== browserShare
        )
          return reply(409, { error: "Share ended" });
        if (action === "signal") {
          share.updatedAt = Date.now();
          const { viewers } = pruneScreenViewers(share);
          for (const entry of Array.isArray(answers) ? answers : []) {
            const viewer = viewers.get(entry?.viewerId);
            if (
              viewer &&
              entry.answer?.type === "answer" &&
              typeof entry.answer.sdp === "string" &&
              entry.answer.sdp.length <= 100000 &&
              entry.offerSdp === viewer.offer.sdp
            )
              viewer.answer = entry.answer;
          }
          for (const entry of Array.isArray(candidateUpdates)
            ? candidateUpdates
            : []) {
            const viewer = viewers.get(entry?.viewerId);
            if (viewer?.trickle && entry.offerSdp === viewer.offer.sdp) {
              mergeIceCandidates(viewer.answerCandidates, entry.candidates);
              if (entry.iceComplete === true) viewer.answerIceComplete = true;
            }
          }
          return reply(200, {
            relayRequested: activeRelayViewers(share).size > 0,
            viewers: [...viewers].map(([viewerId, viewer]) => ({
              viewerId,
              offer: viewer.offer,
              answered: !!viewer.answer,
              ...(viewer.trickle
                ? {
                    trickle: true,
                    offerCandidates: viewer.offerCandidates,
                    offerIceComplete: viewer.offerIceComplete === true,
                  }
                : {}),
            })),
          });
        }
        if (action === "stop") {
          delete student.screenShare;
          broadcastStudents();
          notify("screen:ended", { seatId });
          wakeStudent(student);
          return reply(200, { ok: true });
        }
        if (
          action !== "frame" ||
          !Buffer.isBuffer(frame) ||
          frame.length < 4 ||
          frame.length > MAX_SCREEN_FRAME_LENGTH ||
          frame[0] !== 255 ||
          frame[1] !== 216 ||
          frame.at(-2) !== 255 ||
          frame.at(-1) !== 217
        )
          return reply(400, { error: "Invalid frame" });
        const now = Date.now();
        const lastFrameAt = share.frameUpdatedAt ?? 0;
        share.updatedAt = now;
        if (!share.frame || now - lastFrameAt >= 150) {
          share.frame = frame;
          share.frameUpdatedAt = now;
          screenFrame(seatId, share);
        }
        return reply(200, { ok: true });
      }
      if (actionKey === "dashboard/seat-layout") {
        const candidate = body;

        if (candidate.runId !== activityLogs.run.id) {
          return reply(409, {
            error: "서버가 재시작되었습니다. 최신 배치에서 다시 편집하세요.",
          });
        }
        const protectedSeatIds = new Set(students.keys());
        for (const [seatId, entry] of recoverableStudents) {
          if (entry.expiresAt > Date.now()) protectedSeatIds.add(seatId);
        }
        const result = seatLayout.update(candidate, protectedSeatIds);
        if (result.error) return reply(result.status, { error: result.error });
        notify("seat-layout", result.layout);
        broadcastStudents();
        for (const student of students.values()) wakeStudent(student);
        log("info", "seat_layout_updated", {
          revision: result.layout.revision,
          seats: result.layout.seatPositions.length,
        });
        return reply(200, result.layout);
      }
      if (actionKey === "dashboard/student-disconnect") {
        const { seatId, sessionId, runId } = readBody();
        if (
          runId !== activityLogs.run.id ||
          typeof seatId !== "string" ||
          typeof sessionId !== "string"
        ) {
          return reply(409, { error: "최신 서버 및 접속 상태를 확인하세요." });
        }
        if (!forceDisconnect(seatId, sessionId))
          return reply(409, {
            error: "이미 좌석의 접속 세션이 변경되었습니다.",
          });
        return reply(200, { ok: true });
      }
      if (actionKey === "student/chrome/cancel-registration") {
        const { clientId } = readBody();
        // 등록 요청의 비밀 식별자가 일치할 때만 기존 좌석까지 반납한다.
        const student = [
          ...students.values(),
          ...[...recoverableStudents.values()].map((entry) => entry.student),
        ].find((candidate) => candidate.clientId === clientId);
        if (
          student &&
          (!student.chromeOwner ||
            !registrationHistory(student).has(
              registrationRequestHash(clientId, connectId),
            ))
        )
          return reply(403, { error: "Invalid registration credentials" });
        // 먼저 폐기 기록을 저장하여 뒤늦게 도착하는 등록 요청도 차단한다.
        revokedClients.closeRegistrationRequest?.(clientId, connectId);
        if (student) {
          if (students.get(student.seatId) === student)
            removeStudent(student, "미확인 Chrome 등록 취소");
          else
            releaseRecovery(
              student.seatId,
              student,
              "미확인 Chrome 등록 취소",
              {
                explicit: true,
              },
            );
        }
        return reply(200, { ok: true });
      }
      if (actionKey === "student/connect") {
        const {
          seatNumber,
          attendanceMode,
          seatId: previousSeatId,
          clientId,
          deviceId: requestedDeviceId = clientId,
          extensionHostId = null,
          resetConsent,
          lectureId: previousLectureId,
          runId: previousRunId,
          layoutGeneration: previousLayoutGeneration,
        } = readBody();

        const deviceId =
          typeof requestedDeviceId === "string"
            ? requestedDeviceId.toLowerCase()
            : requestedDeviceId;
        if (revokedClients.has(clientId))
          return reply(403, {
            error: "조교가 연결을 해제했습니다.",
            code: "SESSION_REVOKED",
          });
        if (previousLectureId !== undefined && previousLectureId !== lectureId)
          return reply(409, {
            error: "강의가 변경되었습니다. 접속 정보를 다시 입력하세요.",
            code: "LECTURE_CHANGED",
          });
        const layoutGeneration = seatLayout.snapshot().generation;
        if (
          previousLayoutGeneration !== undefined &&
          previousLayoutGeneration !== layoutGeneration
        )
          return reply(409, {
            error: "좌석 배치가 변경되었습니다. 다시 연결하세요.",
            code: "SEAT_LAYOUT_CHANGED",
          });
        if (revokedClients.isRegistrationClosed?.(clientId, connectId, token))
          return reply(409, {
            error: "이미 반납된 연결입니다. 새로 연결하세요.",
            code: "REGISTRATION_RETIRED",
          });
        // 이전 서버 실행의 인증 정보로 새 실행에 자동 등록하지 않는다.
        if (
          (previousRunId !== undefined &&
            previousRunId !== activityLogs.run.id) ||
          (token && previousRunId !== activityLogs.run.id)
        )
          return reply(409, {
            error: "서버가 재실행되었습니다. 접속 코드를 다시 입력하세요.",
            code: "SERVER_RUN_CHANGED",
          });
        let seatId =
          previousSeatId ??
          (Number.isSafeInteger(seatNumber) && seatNumber > 0
            ? attendanceMode === "online"
              ? seatLayout.onlineSeatFor(seatNumber, deviceId)
              : seatLayout.seatIdFor(seatNumber)
            : null);
        const isReserved = (entry) => entry?.expiresAt > Date.now();
        const sessionOnDevice = () =>
          [
            ...students.values(),
            ...[...recoverableStudents.values()]
              .filter(isReserved)
              .map((entry) => entry.student),
          ].find(
            (student) =>
              student.deviceId === deviceId && student.seatId !== seatId,
          );
        const deviceAlreadyConnected = () =>
          reply(409, {
            error: "이 기기에 이미 등록된 좌석이 있습니다.",
            code: "DEVICE_ALREADY_CONNECTED",
          });
        // 처음 접속한 온라인 수강생에게는 입력한 번호로 좌석을 배정한다.
        if (
          !seatId &&
          attendanceMode === "online" &&
          Number.isSafeInteger(seatNumber) &&
          seatNumber > 0 &&
          seatNumber <= ZERO_ONLINE_NUMBER &&
          UUID.test(clientId) &&
          UUID.test(deviceId)
        ) {
          if (sessionOnDevice()) return deviceAlreadyConnected();
          const revision = seatLayout.snapshot().revision;
          seatId = seatLayout.claimOnlineSeat(
            seatNumber,
            (id) => students.has(id) || isReserved(recoverableStudents.get(id)),
            deviceId,
          );
          if (!seatId)
            return reply(409, {
              error:
                "온라인 좌석이 모두 사용 중입니다. 조교에게 문의해 주세요.",
              code: "ONLINE_SEATS_FULL",
            });
          notify("seat-layout", seatLayout.snapshot());
          if (seatLayout.snapshot().revision !== revision)
            log("info", "online_seat_added", { seatId });
        }
        if (
          typeof seatId !== "string" ||
          !/^(?:seat-[1-9]\d{0,8}|online-[1-9]\d{0,8})$/.test(seatId) ||
          !seatLayout.numberFor(seatId) ||
          (attendanceMode !== undefined &&
            (!["onsite", "online"].includes(attendanceMode) ||
              seatId.startsWith("online-") !==
                (attendanceMode === "online"))) ||
          typeof clientId !== "string" ||
          !/^[a-f0-9-]{36}$/i.test(clientId) ||
          typeof deviceId !== "string" ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(deviceId) ||
          (extensionHostId !== null &&
            (typeof extensionHostId !== "string" ||
              !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
                extensionHostId,
              )))
        ) {
          return reply(400, {
            error: "Invalid seat or client ID",
            code: "REGISTRATION_INVALID",
          });
        }
        // 공식 확장 프로그램의 설치 식별자당 한 좌석만 유지한다.
        if (sessionOnDevice()) return deviceAlreadyConnected();
        const existing = students.get(seatId);
        if (existing && existing.clientId !== clientId) {
          return reply(409, {
            error: "이미 연결된 좌석입니다.",
            code: "SEAT_OCCUPIED",
          });
        }

        if (existing) {
          if (
            Boolean(existing.chromeOwner) !== (body.chromeOwner === true) ||
            existing.deviceId !== deviceId ||
            !validReconnect(existing, token, connectId)
          )
            return reply(403, {
              error: "Invalid session credentials",
              code: "SESSION_AUTH_FAILED",
            });
          // 다른 창의 자동 복구가 현재 창의 세션과 동의를 변경하지 않도록 한다.
          if ((existing.extensionHostId ?? null) !== extensionHostId) {
            return reply(409, {
              error: "다른 VS Code 창이 이미 이 좌석에 연결되어 있습니다.",
              code: "HOST_ALREADY_ACTIVE",
            });
          }
          if (existing.screenShareAvailable !== secureStudent)
            return reply(409, {
              error: "Reconnect using a new session to change transport",
            });
          rememberRegistration(existing, connectId, token);
          existing.lastSeen = Date.now();
          if (resetConsent === true) {
            existing.workSharingAllowed = false;
            revokeAnalysisConsent(existing);
            notify("work:changed", { seatId });
          }
          broadcastStudents();
          return reply(200, {
            ok: true,
            seatId,
            seatNumber: seatLayout.numberFor(seatId),
            runId: activityLogs.run.id,
            lectureId,
            layoutGeneration,
            sessionToken: sessionToken(existing),
            screenShareId: existing.screenShare?.id ?? null,
            binaryChunks: true,
            heartbeatPingAck: true,
            heartbeatTelemetry: true,
          });
        }
        let recovery = recoverableStudents.get(seatId);
        const recoveryCheckedAt = Date.now();
        if (recovery && recovery.expiresAt <= recoveryCheckedAt) {
          releaseRecovery(seatId, recovery.student, "재접속 대기 시간 만료");
          recovery = undefined;
          if (revokedClients.isRegistrationClosed?.(clientId, connectId, token))
            return reply(409, {
              error: "이미 반납된 연결입니다. 새로 연결하세요.",
              code: "REGISTRATION_RETIRED",
            });
        }
        if (recovery && recovery.student.clientId !== clientId) {
          return reply(409, {
            error: "기존 수강생의 재접속 대기 중인 좌석입니다.",
            code: "SEAT_RESERVED",
          });
        }
        const restored =
          recovery &&
          recovery.student.clientId === clientId &&
          recovery.student.deviceId === deviceId &&
          Boolean(recovery.student.chromeOwner) ===
            (body.chromeOwner === true) &&
          recovery.student.screenShareAvailable === secureStudent;
        if (recovery && !restored)
          return reply(409, {
            error: "기존 세션을 해제한 후 연결하세요.",
            code: "SEAT_RESERVED",
          });
        if (
          recoveringStudent &&
          (!restored ||
            recovery.student !== recoveringStudent ||
            !recoveringStudent.chromeOwner ||
            !validSession(recoveringStudent, token))
        )
          return reply(404, { error: "Session changed" });
        if (restored && !validReconnect(recovery.student, token, connectId))
          return reply(403, {
            error: "Invalid session credentials",
            code: "SESSION_AUTH_FAILED",
          });
        const student = restored
          ? recovery.student
          : {
              seatId,
              seatNumber: seatLayout.numberFor(seatId),
              clientId,
              deviceId,
              extensionHostId,
              screenShareAvailable: secureStudent,
              chromeOwner: body.chromeOwner === true,
              ...(body.chromeOwner === true
                ? {
                    floating: body.workSharingAllowed === true,
                    floatingShare: body.workSharingAllowed === true,
                    floatingAi: body.aiAnalysisAllowed === true,
                  }
                : {}),
              lastSeen: Date.now(),
              telemetrySessionId: randomUUID(),
              pendingPing: null,
              lastPingAt: null,
            };
        // 재접속 대기 상태에서 새 창이 이어받을 때는 이전 창의 토큰을 폐기한다.
        const changedHost =
          restored && (student.extensionHostId ?? null) !== extensionHostId;
        if (!restored || changedHost) {
          student.extensionHostId = extensionHostId;
          issueSession(student, connectId, token);
        } else rememberRegistration(student, connectId, token);
        if (changedHost) {
          delete student.telemetry;
          delete student.directCapture;
          student.workSharingAllowed = false;
        }
        if (resetConsent === true || changedHost)
          revokeAnalysisConsent(student);
        student.lastSeen = Date.now();
        student.seatNumber = seatLayout.numberFor(seatId);
        if (restored) helpRequests.refreshRecovery(student);
        activityLogs.recordConnection(
          student,
          "student_connected",
          restored ? "일시적 연결 단절 후 복구" : "",
        );
        recoverableStudents.delete(seatId);
        students.set(seatId, student);
        if (restored) notify("work:changed", { seatId });
        log("info", "student_connected", {
          seatId,
          seatNumber: student.seatNumber,
        });
        broadcastStudents();
        broadcastActivityLogs();
        return reply(200, {
          ok: true,
          seatId,
          seatNumber: student.seatNumber,
          runId: activityLogs.run.id,
          lectureId,
          layoutGeneration,
          sessionToken: sessionToken(student),
          screenShareId: student.screenShare?.id ?? null,
          binaryChunks: true,
          heartbeatPingAck: true,
          heartbeatTelemetry: true,
        });
      }
      if (
        actionKey === "student/work:sync" ||
        actionKey === "student/disconnect" ||
        actionKey === "student/suspend"
      ) {
        const {
          seatId,
          clientId,
          acknowledgedPing,
          telemetry,
          workSnapshots,
          aiAnalysisAllowed,
        } = body;
        const student = students.get(seatId);
        if (!student || student.clientId !== clientId)
          return reply(404, { error: "Session not found" });
        if (
          actionKey === "student/disconnect" ||
          actionKey === "student/suspend"
        ) {
          const suspended = actionKey === "student/suspend";
          const logged = removeStudent(
            student,
            suspended ? "VS Code 종료 · 재접속 대기" : "연결 해제 요청",
            suspended,
          );
          return reply(200, { ok: true, logged });
        }
        if (!editor) student.lastSeen = Date.now();
        const liveWorkspaceRevision = editor
          ? student.liveWorkspaceRevision
          : undefined;
        const hadLiveWorkspace =
          editor && Boolean(liveWorkspaceSnapshotId(student));
        // 외부 분석 동의는 현재 연결과 동의 이후 수집된 스냅샷에만 적용한다.
        const previousAiAllowed = student.aiAllowed;
        student.aiAllowed = aiAnalysisAllowed === true;
        if (!student.aiAllowed) {
          // 동의 철회 시 보존된 스냅샷 권한과 AI 결과 캐시를 무효화한다.
          revokeAnalysisConsent(student);
        }
        const acknowledgedSnapshotIds = [];
        const acceptedSnapshots = [];
        const rejectedSnapshotIds = [];
        const rejectedSnapshots = [];
        if (Array.isArray(workSnapshots)) {
          student.workSnapshots ??= [];
          student.workSyncEvents ??= [];
          student.workSyncOffset ??= 0;
          student.workSyncById ??= new Map();
          student.seenWorkIds ??= new Set(student.workSyncById.keys());
          student.seatNumber =
            seatLayout.numberFor(seatId) ?? student.seatNumber;
          for (const input of workSnapshots.slice(0, 2)) {
            stage = "normalize_snapshot";
            const validation = normalizedWork
              ? { snapshot: input, reason: null }
              : await uploadProcessor({ snapshot: input, normalize: true });
            if (students.get(seatId) !== student || !authorized(student))
              return reply(404, { error: "Session changed" });
            const item = validation?.snapshot;
            if (!item) {
              // 내부 오류로 정상 입력을 영구 거부하지 않는다.
              const reason = workSnapshotValidationError(input);
              if (!reason || validation?.reason !== reason)
                throw Object.assign(
                  new Error("Snapshot processing returned no result"),
                  { code: "SNAPSHOT_PROCESSING_FAILED" },
                );
              const snapshotId =
                typeof input?.id === "string" ? input.id.slice(0, 80) : null;
              if (snapshotId) rejectedSnapshotIds.push(snapshotId);
              rejectedSnapshots.push({
                id: snapshotId,
                code: "INVALID_SNAPSHOT",
                reason,
              });
              log("warn", "work_snapshot_rejected", {
                seatId,
                snapshotId,
                code: "INVALID_SNAPSHOT",
                reason,
              });
              continue;
            }
            if (!student.seenWorkIds.has(item.id)) {
              stage = "persist_snapshot";
              await telemetryStore.recordWork(
                student,
                item,
                helpRequests.requestForSnapshot(student, item)?.id ?? null,
                normalizedPath,
              );
              if (students.get(seatId) !== student || !authorized(student))
                return reply(404, { error: "Session not found" });
              // 병렬 재전송도 단일 수신 순번만 부여한다.
              if (student.seenWorkIds.has(item.id)) {
                acknowledgedSnapshotIds.push(item.id);
                acceptedSnapshots.push(item);
                continue;
              }
              log("debug", "work_snapshot_stored", {
                seatId,
                snapshotId: item.id,
                trigger: item.trigger,
                sourceCount: item.sourceCount ?? item.sources?.length ?? 0,
                projectFileCount:
                  item.projectFileCount ?? item.projectFiles?.length ?? 0,
              });
              const snapshotMetadata = {
                id: item.id,
                capturedAt: item.capturedAt,
                trigger: item.trigger,
                hasError: item.hasError,
                analysisTargetId:
                  item.analysisTarget?.id ?? item.analysisTargetId ?? null,
                aiAllowedAtCapture: student.aiAllowed,
                workspaceRoots: item.workspaceRoots,
                liveWorkspaceRevision,
                hasCompleteProject: Boolean(
                  item.projectTruncated !== true &&
                  item.projectUnchanged !== true &&
                  (item.projectFiles?.length || item.projectFileCount > 0),
                ),
              };
              // 실시간 동기화는 최근 20건의 화면 이력과 분리한다. 본문은 기존 저장소를 재사용한다.
              student.workSyncEvents.push(snapshotMetadata);
              student.workSyncById.set(item.id, snapshotMetadata);
              student.seenWorkIds.add(item.id);
              student.workSnapshots.unshift(snapshotMetadata);
              rememberAnalysisEvent(student, snapshotMetadata);
            }
            acknowledgedSnapshotIds.push(item.id);
            acceptedSnapshots.push(item);
          }
          const activeHelpSnapshotId =
            helpRequests.activeFor(student)?.captureSnapshotId;
          const recentCallSnapshots = helpRequests.captureIdsFor(student);
          student.workSnapshots = student.workSnapshots
            .sort(
              (first, second) =>
                Date.parse(second.capturedAt) - Date.parse(first.capturedAt),
            )
            .filter(
              (item, index) =>
                index < 20 ||
                item.id === activeHelpSnapshotId ||
                recentCallSnapshots.has(item.id),
            );
          if (
            (activeHelpSnapshotId &&
              acknowledgedSnapshotIds.includes(activeHelpSnapshotId)) ||
            (editor &&
              hadLiveWorkspace !== Boolean(liveWorkspaceSnapshotId(student)))
          )
            broadcastStudents();
          const retainedIds = new Set(
            student.workSnapshots.map((item) => item.id),
          );
          // 실시간 동기화 버퍼를 슬라이딩 윈도로 제한해 장시간 세션 메모리 누적을 방지한다.
          if (student.workSyncEvents.length > MAX_WORK_SYNC_EVENTS) {
            const overflow =
              student.workSyncEvents.length - MAX_WORK_SYNC_EVENTS;
            const evicted = student.workSyncEvents.splice(0, overflow);
            student.workSyncOffset += overflow;
            for (const evictedItem of evicted) {
              if (!retainedIds.has(evictedItem.id)) {
                student.workSyncById.delete(evictedItem.id);
              }
            }
          }
          while (student.seenWorkIds.size > MAX_SEEN_WORK_IDS) {
            const oldestId = student.seenWorkIds.values().next().value;
            student.seenWorkIds.delete(oldestId);
          }
          for (const id of student.aiResults?.keys() ?? [])
            if (!retainedIds.has(id)) student.aiResults.delete(id);
        }
        if (
          previousAiAllowed !== student.aiAllowed ||
          acknowledgedSnapshotIds.length
        )
          notify("work:changed", { seatId });
        if (
          telemetry !== undefined &&
          (!editor ||
            (student.workSharingAllowed &&
              liveWorkspaceRevision === student.liveWorkspaceRevision))
        ) {
          stage = "normalize_telemetry";
          const result = applyTelemetrySummary(student, telemetry);
          if (result.accepted) {
            student.seatNumber =
              seatLayout.numberFor(seatId) ?? student.seatNumber;
            if (result.changed) {
              broadcastStudents();
              notify("work:changed", { seatId });
            }
          } else log("warn", "invalid_telemetry", { seatId });
        } else if (
          acceptedSnapshots.length &&
          student.telemetry?.monitoring &&
          (!editor ||
            (student.workSharingAllowed &&
              liveWorkspaceRevision === student.liveWorkspaceRevision))
        ) {
          stage = "sync_terminal_coverage";
          const newestAccepted = acceptedSnapshots
            .filter((item) =>
              ["none", "integrated", "partial", "unknown"].includes(
                item.terminalCoverage,
              ),
            )
            .sort(
              (first, second) =>
                Date.parse(second.capturedAt) - Date.parse(first.capturedAt),
            )[0];
          if (
            newestAccepted &&
            (!student.telemetry.capturedAt ||
              newestAccepted.capturedAt >= student.telemetry.capturedAt) &&
            student.telemetry.monitoring.terminalCoverage !==
              newestAccepted.terminalCoverage
          ) {
            student.telemetry = {
              ...student.telemetry,
              monitoring: {
                ...student.telemetry.monitoring,
                terminalCoverage: newestAccepted.terminalCoverage,
              },
              receivedAt: new Date().toISOString(),
            };
            broadcastStudents();
          }
        }

        if (student.pendingPing && acknowledgedPing === student.pendingPing) {
          student.pendingPing = null;
          student.lastPingAt = new Date().toISOString();
          broadcastStudents();
        }
        return reply(200, {
          ok: true,
          acknowledgedSnapshotIds,
          rejectedSnapshotIds,
          rejectedSnapshots,
          pingId: student.pendingPing,
          screenShareInvite: student.chromeOwner
            ? null
            : (student.screenShareInvite ?? null),
          seatNumber:
            seatLayout.numberFor(student.seatId) ?? student.seatNumber,
          helpRequestStatus: helpRequests.activeFor(student)?.status ?? null,
          activeHelpRequestId: helpRequests.activeFor(student)?.id ?? null,
        });
      }
      if (actionKey === "student/help-cancel") {
        const { seatId, clientId, id } = readBody();
        const student = students.get(seatId);
        if (!student || student.clientId !== clientId)
          return reply(404, { error: "Session not found" });
        if (seatId.startsWith("online-"))
          return reply(403, {
            error: "온라인 수강생은 질문 기능을 이용하세요.",
          });
        if (typeof id !== "string")
          return reply(400, { error: "호출 ID가 필요합니다." });
        const result = helpRequests.cancel(student, id);
        if (result.error) return reply(result.status, { error: result.error });
        attachments?.remove(result.request.id);
        const publicRequest = helpRequests.publicRequest(result.request);

        log("info", "help_cancelled", {
          seatId,
          seatNumber: publicRequest.seatNumber,
          requestId: id,
        });
        broadcastHelpRequests();
        broadcastStudents();
        return reply(200, { ok: true, request: publicRequest });
      }
      if (actionKey === "student/help-request") {
        const { seatId, clientId, snapshotId, image } = readBody(
          3 * 1024 * 1024 + 16384,
        );
        if (image) {
          const error = attachments.validate(image);
          if (error) return reply(400, { error });
        }
        const student = students.get(seatId);
        if (!student || student.clientId !== clientId)
          return reply(404, { error: "Session not found" });
        if (seatId.startsWith("online-"))
          return reply(403, {
            error: "온라인 수강생은 질문 기능을 이용하세요.",
          });
        const existingRequest = helpRequests.activeFor(student);
        const floatingCapture =
          !existingRequest &&
          (student.floating || chrome) &&
          !editor &&
          canCapture(student);
        const helpRequest = helpRequests.create(
          student,
          null,
          seatLayout.numberFor(student.seatId) ?? student.seatNumber,
          floatingCapture
            ? randomUUID()
            : !chrome &&
                !student.chromeOwner &&
                (editor || !student.floating) &&
                typeof snapshotId === "string" &&
                /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
                  snapshotId,
                )
              ? snapshotId
              : null,
          Boolean(image),
          floatingCapture,
        );
        if (floatingCapture) {
          requestCapture(student, helpRequest.captureSnapshotId);
          wakeStudent(student);
        }
        if (!existingRequest && image) {
          attachments.save(helpRequest.id, image, {
            retain: true,
            category: "help",
            persist: false,
          });
        }
        // 호출 통지는 작업 로그의 비동기 저장 완료를 기다리지 않는다.
        if (!existingRequest) {
          void analyzeHelp(student, helpRequest);
          void helpRequests.flushLinks(
            telemetryStore.writePendingHelpLink,
            (error) =>
              log("error", "telemetry_link_failed", {
                seatId,
                code: error.code ?? "unknown",
              }),
          );
          log("info", "help_requested", {
            seatId,
            seatNumber: helpRequest.seatNumber,
            requestId: helpRequest.id,
          });
        }
        broadcastHelpRequests();
        broadcastStudents();
        return reply(200, {
          ok: true,
          request:
            helpRequests.getPublic(helpRequest.id) ??
            helpRequests.publicRequest(helpRequest),
        });
      }
      if (
        ["start", "requeue", "complete", "record", "label"].some(
          (action) => actionKey === `dashboard/help-requests/${action}`,
        )
      ) {
        const {
          id,
          runId = activityLogs.run.id,
          expectedRevision,
          errorRelated = null,
          reason = "",
          notes = "",
          errorType = "",
          captureNote = "",
        } = readBody();
        const action = actionKey.split("/").at(-1);
        if (
          (action === "label" &&
            (typeof errorType !== "string" ||
              typeof captureNote !== "string" ||
              errorType.length > 300 ||
              captureNote.length > 1000)) ||
          typeof id !== "string" ||
          typeof runId !== "string" ||
          (expectedRevision !== undefined &&
            (!Number.isSafeInteger(expectedRevision) ||
              expectedRevision < 0)) ||
          (["complete", "record"].includes(action) &&
            (![null, true, false].includes(errorRelated) ||
              typeof reason !== "string" ||
              typeof notes !== "string" ||
              reason.length > 300 ||
              notes.length > 1000))
        ) {
          return reply(400, {
            error: "호출 기록의 입력값을 확인하세요.",
          });
        }
        const result = helpRequests.transition(
          id,
          action,
          ["complete", "record"].includes(action)
            ? { errorRelated, reason: reason.trim(), notes: notes.trim() }
            : action === "label"
              ? { errorType: errorType.trim(), captureNote: captureNote.trim() }
              : {},
          runId,
          expectedRevision,
          (request) => {
            const student = students.get(request.seatId);
            return Boolean(
              student &&
              student.clientId === request.clientId &&
              student.telemetrySessionId === request.sessionId,
            );
          },
        );
        if (result.error)
          return reply(result.status, {
            error: result.error,
            ...(result.code ? { code: result.code } : {}),
          });
        if (action === "complete" || action === "record") {
          // 미라벨 호출 이미지가 volatileBytes에 영구 누적되지 않도록 지원 완료 시 디스크·LRU 캐시로 전환한다.
          if (action === "complete" && result.request.attached) {
            attachments.persist?.(result.request.id, "help");
          }
          activityLogs.recordHelpCompleted(result.request);
          broadcastActivityLogs();
        } else if (
          action === "label" &&
          (result.request.errorType || result.request.captureNote)
        ) {
          const attachmentPath = result.request.attached
            ? (attachments.persist?.(result.request.id, "help") ?? null)
            : null;
          activityLogs.recordHelpCapture(result.request, { attachmentPath });
          broadcastActivityLogs();
        }
        broadcastHelpRequests();
        broadcastStudents();
        wakeStudent(students.get(result.request.seatId));
        // 이전 실행의 기록은 별도 조회이므로 로그 장애 중에도 화면을 갱신할 수 있게 한다.
        if (runId !== activityLogs.run.id) broadcastActivityLogs();
        log(
          "info",
          {
            start: "help_started",
            requeue: "help_requeued",
            complete: "help_completed",
            record: "help_record_updated",
            label: "help_capture_labeled",
          }[action],
          {
            runId,
            seatId: result.request.seatId,
            seatNumber:
              seatLayout.numberFor(result.request.seatId) ??
              result.request.seatNumber,
            requestId: result.request.id,
          },
        );
        return reply(200, {
          ok: true,
          request: helpRequests.publicRequest(result.request),
        });
      }
      if (actionKey === "dashboard/ping") {
        const { seatId } = readBody();
        const student = students.get(seatId);
        if (!student) return reply(404, { error: "Student not connected" });
        student.pendingPing = randomUUID();
        student.lastPingAt = null;
        broadcastStudents();
        wakeStudent(student);
        return reply(200, { ok: true });
      }
      return reply(404, { error: "Not found" });
    } catch (error) {
      if (error instanceof RequestBodyError)
        return reply(error.status, { error: error.message, code: error.code });
      const code =
        stage === "persist_snapshot"
          ? "SNAPSHOT_WRITE_FAILED"
          : stage === "normalize_snapshot"
            ? "SNAPSHOT_PROCESSING_FAILED"
            : "ACTION_PROCESSING_FAILED";
      log("error", "request_failed", {
        endpoint: actionKey,
        code: error.code ?? code,
        stage: error.stage ?? stage,
        errorType: error.name,
        filePath: error.path,
        syscall: error.syscall,
        statusCode: 500,
      });
      return reply(500, { error: "서버 내부 처리 실패", code });
    }
  };
}
