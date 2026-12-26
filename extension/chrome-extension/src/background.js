import {
  closeRealtime,
  hostPermission,
  realtimePost as post,
} from "./protocol.js";
import { createInstructorSession } from "./instructorSession.js";
import { captureActiveTab } from "./capture.js";
import { STUDENT_SERVER_URL } from "./server-config.js";

export function initializeBackground({
  developmentLaunchToken = import.meta.env?.VITE_DEV_LAUNCH_TOKEN,
  serverUrl = STUDENT_SERVER_URL,
  clock = Date.now,
} = {}) {
  const alarmName = "lecture-state";
  const storage = chrome.storage.session;
  const recoveryStorage = chrome.storage.local;
  const refreshIntervalMs = 4000;
  const disconnectRetryIntervalMs = 30_000;
  let cachedState;
  let cachedQuestions;
  const instructor = createInstructorSession({
    serverUrl,
    storage,
    permissions: chrome.permissions,
  });
  const ready = recoveryStorage
    .setAccessLevel({
      accessLevel: "TRUSTED_CONTEXTS",
    })
    .then(async () => {
      // 이전 좌석 등록이 남아 있으면 강사 인증을 복원하지 않는다.
      const existing = await recoveryStorage.get("session");
      const pending = await recoveryStorage.get("pendingRegistration");
      if (
        existing.session?.serverUrl === serverUrl ||
        pending.pendingRegistration?.serverUrl === serverUrl
      ) {
        if ((await storage.get("instructorSession")).instructorSession)
          await storage.remove("instructorSession");
        return;
      }
      await instructor.restore();
    });
  let queue = Promise.resolve();
  const serial = (operation) => {
    const next = queue.then(() => ready).then(operation);
    queue = next.catch(() => {});
    return next;
  };

  // 터널·프록시 오류를 서버의 세션 종료 응답으로 오인하지 않는다.
  const sessionEnded = (error) =>
    (error.status === 409 &&
      [
        "SERVER_RUN_CHANGED",
        "REGISTRATION_RETIRED",
        "HOST_ALREADY_ACTIVE",
      ].includes(error.code)) ||
    (error.status === 401 && error.code === "SESSION_AUTH_REQUIRED") ||
    (error.status === 403 &&
      (["SESSION_REVOKED", "SESSION_AUTH_FAILED"].includes(error.code) ||
        error.message === "Chrome pairing required")) ||
    (error.status === 404 &&
      (["SESSION_NOT_FOUND", "SESSION_CHANGED"].includes(error.code) ||
        ["Session not found", "Session changed"].includes(error.message)));

  async function clearSession() {
    closeRealtime();
    cachedState = undefined;
    cachedQuestions = undefined;
    await recoveryStorage.remove(["session", "pendingRegistration"]);
    await clearSessionData();
    await chrome.alarms.clear(alarmName);
    await chrome.action.setBadgeText({ text: "" });
  }
  async function clearSessionData() {
    await storage.remove([
      "pendingQuestion",
      "replyCount",
      "notifiedReplyCount",
      "capture",
    ]);
  }
  async function loadSession() {
    const { session } = await recoveryStorage.get("session");
    if (session && session.serverUrl !== serverUrl) {
      await clearSession();
      return undefined;
    }
    return session;
  }
  async function ensureAlarm() {
    if (!(await chrome.alarms.get(alarmName)))
      await chrome.alarms.create(alarmName, { periodInMinutes: 0.5 });
  }
  async function hasServerPermission(session) {
    return chrome.permissions.contains(hostPermission(session.serverUrl));
  }
  function permissionRequiredView(session) {
    closeRealtime();
    cachedState = undefined;
    cachedQuestions = undefined;
    return {
      ...(session.pendingDisconnect
        ? disconnectPendingView()
        : { ...sessionView(session), state: null }),
      permissionRequired: true,
      warning: "서버 접근 권한을 다시 허용해 주세요.",
    };
  }
  async function retryDisconnect(session, force = false) {
    if (!(await hasServerPermission(session)))
      return permissionRequiredView(session);
    const pendingDisconnect = session.pendingDisconnect;
    if (force || clock() >= pendingDisconnect.nextAttemptAt) {
      // 재전송 전에 요청 ID와 다음 시도 시점을 저장해 워커 재시작에도 유지한다.
      pendingDisconnect.nextAttemptAt = clock() + disconnectRetryIntervalMs;
      await recoveryStorage.set({ session });
      try {
        const result = await post(
          session,
          session.paired ? "chrome/disconnect" : "disconnect",
          {},
          pendingDisconnect.id,
        );
        if (result?.ok !== true) throw Error("연결 해제 응답 확인 실패");
      } catch (error) {
        if (!sessionEnded(error)) return disconnectPendingView();
      }
      await saveConsentRecord(session);
      await clearSession();
      return { connected: false };
    }
    return disconnectPendingView();
  }
  function disconnectPendingView() {
    return {
      connected: false,
      disconnectPending: true,
      warning: "서버 연결 복구 후 좌석 연결 해제를 다시 시도합니다.",
    };
  }
  function fresh(cache, session) {
    return (
      cache?.token === session.sessionToken &&
      clock() - cache.checkedAt < refreshIntervalMs
    );
  }
  function derivePostSurveyPath(surveyPath) {
    if (typeof surveyPath !== "string") return undefined;
    const match = surveyPath.match(
      /^\/surveys\/(data-intelligence|ai-agents|chatgpt)\/survey$/,
    );
    return match ? `/surveys/${match[1]}/evaluation` : undefined;
  }
  function resolvePostSurveyPath(session) {
    return session.postSurveyPath ?? derivePostSurveyPath(session.surveyPath);
  }
  function sessionView(session) {
    const postSurveyPath = resolvePostSurveyPath(session);
    return {
      connected: true,
      helpCaptureConsent: session.helpCaptureConsent,
      editorConsent: session.editorConsent,
      online: session.seatId.startsWith("online-"),
      seatNumber: session.seatNumber ?? Number(session.seatId.split("-")[1]),
      surveyPending: Boolean(session.surveyPath && !session.surveyDismissed),
      surveyAvailable: Boolean(session.surveyPath),
      surveySkipped: Boolean(session.surveySkipped),
      surveyCompleted: Boolean(session.surveyCompleted),
      postSurveyAvailable: Boolean(postSurveyPath),
      postSurveyCompleted: Boolean(session.postSurveyCompleted),
    };
  }
  // 동일 서버 실행 및 좌석의 동의를 연결 세션과 분리해 보존한다.
  function consentRecordKey(session) {
    return JSON.stringify([session.serverUrl, session.runId, session.seatId]);
  }
  async function saveConsentRecord(session) {
    const { consentRecords = {} } = await recoveryStorage.get("consentRecords");
    consentRecords[consentRecordKey(session)] = {
      editorConsent: session.editorConsent,
      helpCaptureConsent: session.helpCaptureConsent,
    };
    await recoveryStorage.set({ consentRecords, session });
  }
  async function restoreConsentRecord(session) {
    const { consentRecords = {} } = await recoveryStorage.get("consentRecords");
    const record = consentRecords[consentRecordKey(session)];
    if (record) Object.assign(session, record);
  }
  // 설문 제출 식별자는 연결 세션과 분리하여 동일 강의 실행 및 좌석에서 복원한다.
  function surveyRecordKey(session) {
    return JSON.stringify([
      session.serverUrl,
      session.runId,
      session.seatId,
      session.surveyPath,
      resolvePostSurveyPath(session),
    ]);
  }
  async function saveSurveyRecord(session) {
    if (!session.surveyPath && !resolvePostSurveyPath(session)) return;
    const { surveyRecords = {} } = await recoveryStorage.get("surveyRecords");
    surveyRecords[surveyRecordKey(session)] = {
      surveySubmissionId: session.surveySubmissionId ?? null,
      postSurveySubmissionId: session.postSurveySubmissionId ?? null,
      surveyCompleted: Boolean(session.surveyCompleted),
      postSurveyCompleted: Boolean(session.postSurveyCompleted),
    };
    await recoveryStorage.set({ surveyRecords });
  }
  async function restoreSurveyRecord(session) {
    const { surveyRecords = {} } = await recoveryStorage.get("surveyRecords");
    const record = surveyRecords[surveyRecordKey(session)];
    if (!record) return;
    Object.assign(session, record);
    await refreshSurveyCompletion(session);
    if (session.surveyCompleted) session.surveyDismissed = true;
  }
  // 제출 식별자로 실제 저장 여부만 확인한다. 설문 응답 내용은 조회하지 않는다.
  async function refreshSurveyCompletion(session) {
    let changed = false;
    for (const [path, idKey, completedKey] of [
      [session.surveyPath, "surveySubmissionId", "surveyCompleted"],
      [
        resolvePostSurveyPath(session),
        "postSurveySubmissionId",
        "postSurveyCompleted",
      ],
    ]) {
      if (!path || !session[idKey] || session[completedKey]) continue;
      try {
        const url = new URL(path + "/status", session.serverUrl);
        if (url.origin !== new URL(session.serverUrl).origin) continue;
        url.searchParams.set("submission_id", session[idKey]);
        const response = await fetch(url, {
          cache: "no-store",
          signal: AbortSignal.timeout(2500),
        });
        if (response.ok && (await response.json()).completed === true) {
          session[completedKey] = true;
          changed = true;
        }
      } catch {
        /* 다음 상태 갱신에서 다시 확인한다. */
      }
    }
    if (changed) {
      await saveSurveyRecord(session);
      await recoveryStorage.set({ session });
    }
  }
  function newSurveySubmissionId() {
    return btoa(
      String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))),
    )
      .replaceAll("+", "-")
      .replaceAll("/", "_");
  }
  async function refresh(
    session,
    readQuestions = true,
    allowPending = false,
    useCache = false,
  ) {
    await refreshSurveyCompletion(session);
    const view = sessionView(session);
    let state;
    try {
      if (useCache && fresh(cachedState, session)) {
        if (cachedState.error) throw cachedState.error;
        state = cachedState.value;
      } else {
        try {
          state = await post(session, "chrome/state");
          cachedState = {
            token: session.sessionToken,
            checkedAt: clock(),
            value: state,
          };
        } catch (error) {
          cachedState = {
            token: session.sessionToken,
            checkedAt: clock(),
            error,
          };
          throw error;
        }
      }
    } catch (error) {
      cachedQuestions = undefined;
      if (!allowPending || sessionEnded(error)) throw error;
      // 등록 성공과 실시간 상태 확인은 별개로 처리한다.
      return {
        ...view,
        state: null,
        warning: "서버 응답을 기다리는 중입니다. 자동으로 다시 확인합니다.",
      };
    }
    const { replyCount = 0 } = await storage.get("replyCount");
    const unreadReplyCount = Math.max(0, state.questionReplyCount - replyCount);
    await chrome.action.setBadgeText({
      text: unreadReplyCount ? String(Math.min(unreadReplyCount, 99)) : "",
    });
    // 조회 여부와 별도로 알림 중복을 방지한다.
    const { notifiedReplyCount = replyCount } =
      await storage.get("notifiedReplyCount");
    if (state.questionReplyCount > notifiedReplyCount && chrome.notifications) {
      try {
        await chrome.notifications.create("lecture-reply", {
          type: "basic",
          iconUrl: chrome.runtime.getURL("notification.png"),
          title: "Application Name",
          message: "질문에 대한 새 답변이 도착했습니다.",
        });
        await storage.set({ notifiedReplyCount: state.questionReplyCount });
      } catch {
        /* 알림 실패가 상태 조회를 중단하지 않도록 처리 */
      }
    }
    const result = {
      ...view,
      seatNumber: state.seatNumber,
      state,
      unreadReplyCount,
    };
    if (!readQuestions) return result;
    try {
      if (
        useCache &&
        fresh(cachedQuestions, session) &&
        cachedQuestions.replyCount === state.questionReplyCount
      ) {
        if (cachedQuestions.error) throw cachedQuestions.error;
        result.questions = cachedQuestions.value;
      } else {
        try {
          result.questions = (await post(session, "questions/list")).questions;
          cachedQuestions = {
            token: session.sessionToken,
            checkedAt: clock(),
            replyCount: state.questionReplyCount,
            value: result.questions,
          };
        } catch (error) {
          cachedQuestions = {
            token: session.sessionToken,
            checkedAt: clock(),
            replyCount: state.questionReplyCount,
            error,
          };
          throw error;
        }
      }
    } catch (error) {
      if (!allowPending) throw error;
      // 질문 이력 조회 실패로 좌석 등록 성공을 취소하지 않는다.
      result.warning = "질문 이력을 다시 확인하는 중입니다.";
    }
    return result;
  }
  async function loadPendingRegistration() {
    const { pendingRegistration } = await recoveryStorage.get(
      "pendingRegistration",
    );
    if (pendingRegistration && pendingRegistration.serverUrl !== serverUrl) {
      await recoveryStorage.remove("pendingRegistration");
      return undefined;
    }
    return pendingRegistration;
  }
  function registrationPendingView() {
    return {
      connected: false,
      registrationPending: true,
      warning:
        "접속 결과가 확인되지 않았습니다. 다시 접속하거나 기존 요청을 취소하세요.",
    };
  }
  async function cancelRegistration(registration, code) {
    const { deviceId } = await recoveryStorage.get("deviceId");
    const result = await post(
      { serverUrl, clientId: registration.clientId },
      "chrome/cancel-registration",
      { deviceId: deviceId ?? registration.clientId },
      registration.id,
      code,
    );
    if (result?.ok !== true) throw Error("등록 취소 응답 확인 실패");
    await recoveryStorage.remove("pendingRegistration");
  }
  async function perform(message, sender) {
    let session = await loadSession();
    const { type } = message;
    if (instructor.active) {
      if (type === "instructor-questions-open") {
        await chrome.tabs.create({
          url: chrome.runtime.getURL("instructor.html"),
          active: true,
        });
        return { opened: true };
      }
      if (type === "instructor-questions-list") return instructor.questions();
      if (type === "instructor-question-complete")
        return instructor.completeQuestion(
          message.id,
          message.expectedRevision,
        );
      if (type === "disconnect") {
        await instructor.logout();
        await chrome.alarms.clear(alarmName);
        return { connected: false };
      }
      if (["state", "alarm", "permission-restored"].includes(type)) {
        await instructor.wake();
        return instructor.view();
      }
      throw Error("강사 연결을 먼저 해제하세요.");
    }
    if (type === "connect" && message.mode === "instructor") {
      // 미확인 등록 및 해제 요청까지 정리한 뒤에만 강사 역할 전환 허용
      if (session || (await loadPendingRegistration()))
        throw Error("기존 좌석 연결 또는 미확인 접속을 먼저 해제하세요.");
      if (typeof message.code !== "string" || !message.code)
        throw Error("강사 접속 코드를 입력해 주세요.");
      await instructor.login(message.code);
      await ensureAlarm();
      return instructor.view();
    }
    if (session?.pendingDisconnect) {
      if (
        !["state", "alarm", "disconnect", "permission-restored"].includes(type)
      )
        throw Object.assign(
          Error("기존 좌석의 연결 해제가 완료될 때까지 기다려 주세요."),
          { status: 409 },
        );
      return retryDisconnect(
        session,
        ["disconnect", "permission-restored"].includes(type),
      );
    }
    // 권한이 사라져도 세션과 해제 의사를 보존하고 사용자 재승인을 기다린다.
    if (
      session &&
      type !== "disconnect" &&
      !(await hasServerPermission(session))
    ) {
      const view = permissionRequiredView(session);
      if (["state", "alarm", "permission-restored"].includes(type)) return view;
      throw Error(view.warning);
    }
    if (!session && type === "cancel-registration") {
      const registration = await loadPendingRegistration();
      if (registration) {
        if (!message.code) throw Error("접속 코드를 입력해 주세요.");
        await cancelRegistration(registration, message.code);
      }
      return { connected: false };
    }
    if (type === "connect") {
      if (session) throw Error("기존 연결을 먼저 해제하세요.");
      const seatNumber = Number(message.seatNumber);
      if (
        !Number.isSafeInteger(seatNumber) ||
        seatNumber < 1 ||
        !["online", "onsite"].includes(message.mode) ||
        !message.code
      )
        throw Error("접속 정보를 확인하세요.");
      // 등록 응답 유실 시 동일 요청 ID로 재시도해 중복 좌석을 방지한다.
      const workSharingAllowed = false;
      const aiAnalysisAllowed = false;
      const key = JSON.stringify([
        serverUrl,
        seatNumber,
        message.mode,
        workSharingAllowed,
        aiAnalysisAllowed,
      ]);
      const pendingRegistration = await loadPendingRegistration();
      if (pendingRegistration && pendingRegistration.key !== key) {
        // 이전 요청의 반납을 확인한 뒤에만 다른 좌석을 등록한다.
        await cancelRegistration(pendingRegistration, message.code);
      }
      let { deviceId } = await recoveryStorage.get("deviceId");
      if (!deviceId) {
        deviceId = crypto.randomUUID();
        await recoveryStorage.set({ deviceId });
      }
      const registration =
        pendingRegistration?.key === key
          ? pendingRegistration
          : {
              key,
              serverUrl,
              clientId: crypto.randomUUID(),
              id: crypto.randomUUID(),
            };
      await recoveryStorage.set({ pendingRegistration: registration });
      let result;
      try {
        result = await post(
          { serverUrl, clientId: registration.clientId },
          "connect",
          {
            seatNumber,
            deviceId,
            attendanceMode: message.mode,
            chromeOwner: true,
            workSharingAllowed,
            aiAnalysisAllowed,
          },
          registration.id,
          message.code,
        );
      } catch (error) {
        // 첫 요청에서 서버가 명확히 등록을 거부한 경우에만 미확인 기록을 제거한다.
        if (
          registration !== pendingRegistration &&
          [
            "ACCESS_CODE_INVALID",
            "REGISTRATION_INVALID",
            "ACCESS_RATE_LIMIT",
            "SEAT_OCCUPIED",
            "SEAT_RESERVED",
            "DEVICE_ALREADY_CONNECTED",
          ].includes(error.code)
        )
          await recoveryStorage.remove("pendingRegistration");
        throw error;
      }
      if (
        typeof result?.seatId !== "string" ||
        !/^(seat|online)-[1-9]\d*$/.test(result.seatId) ||
        typeof result.runId !== "string" ||
        !/^[A-Za-z0-9_-]{1,160}$/.test(result.runId) ||
        typeof result.sessionToken !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(result.sessionToken)
      )
        throw Error("접속 응답을 확인할 수 없습니다.");
      session = {
        serverUrl,
        clientId: registration.clientId,
        seatId: result.seatId,
        seatNumber: result.seatNumber ?? seatNumber,
        runId: result.runId,
        sessionToken: result.sessionToken,
        paired: false,
        surveyPath: result.surveyPath,
        postSurveyPath:
          result.postSurveyPath ??
          result.evaluationPath ??
          derivePostSurveyPath(result.surveyPath),
        surveyCompleted: false,
        postSurveyCompleted: false,
      };
      await restoreConsentRecord(session);
      await restoreSurveyRecord(session);
      // 접속 코드가 아닌 실행 단위 세션만 신뢰된 확장 컨텍스트에 보존한다.
      await recoveryStorage.set({ session });
      await recoveryStorage.remove("pendingRegistration");
      await storage.set({ replyCount: 0, notifiedReplyCount: 0 });
      await ensureAlarm();
    }
    if (!session) {
      return (await loadPendingRegistration())
        ? registrationPendingView()
        : { connected: false };
    }
    if (type === "save-consents") {
      // 기존 동의를 유지하며 새로 선택한 항목만 추가한다.
      const workSharingAllowed =
        session.editorConsent?.workSharingAllowed === true ||
        message.consents?.workSharingAllowed === true;
      session.editorConsent = {
        workSharingAllowed,
        aiAnalysisAllowed:
          workSharingAllowed &&
          (session.editorConsent?.aiAnalysisAllowed === true ||
            message.consents?.aiAnalysisAllowed === true),
      };
      if (message.consents?.captureConsent === true)
        session.helpCaptureConsent = true;
      await saveConsentRecord(session);
      return refresh(session);
    }
    if (type === "survey-next") {
      await refreshSurveyCompletion(session);
      if (
        !session.surveyPath ||
        session.surveyDismissed ||
        (!session.surveyCompleted && !session.surveySkipped)
      )
        throw Error("설문조사에 참여하거나 건너뛰기를 선택해 주세요.");
      // 기존 동의를 유지하고 새로 선택한 항목을 추가한다.
      const workSharingAllowed =
        session.editorConsent?.workSharingAllowed === true ||
        message.consents?.workSharingAllowed === true;
      session.editorConsent = {
        workSharingAllowed,
        aiAnalysisAllowed:
          workSharingAllowed &&
          (session.editorConsent?.aiAnalysisAllowed === true ||
            message.consents?.aiAnalysisAllowed === true),
      };
      session.helpCaptureConsent =
        session.helpCaptureConsent === true ||
        message.consents?.captureConsent === true;
      session.surveyDismissed = true;
      await saveConsentRecord(session);
      return refresh(session);
    }
    if (type === "survey-open" || type === "survey-skip") {
      if (type === "survey-open") {
        if (!session.surveyPath)
          throw Error("강의 전 설문조사 주소가 설정되지 않았습니다.");
        if (session.surveyCompleted)
          throw Error("이미 강의 전 설문조사에 참여했습니다.");
        const current = await refresh(session, true, true);
        if (session.surveyCompleted) return current;
        const url = new URL(session.surveyPath, session.serverUrl);
        if (
          url.origin !== new URL(session.serverUrl).origin ||
          !/^\/surveys\/(data-intelligence|ai-agents|chatgpt)\/survey$/.test(
            url.pathname,
          )
        )
          throw Error("설문조사 주소가 올바르지 않습니다.");
        url.searchParams.set(
          "seat",
          String(current.seatNumber ?? session.seatNumber),
        );
        session.surveySubmissionId ??= newSurveySubmissionId();
        url.searchParams.set("submission_id", session.surveySubmissionId);
        await saveSurveyRecord(session);
        await recoveryStorage.set({ session });
        await chrome.tabs.create({ url: url.href, active: true });
      } else if (session.surveyPath && !session.surveyDismissed) {
        session.surveySkipped = true;
        await recoveryStorage.set({ session });
      }
      return refresh(session);
    }
    if (type === "post-survey-open") {
      const postSurveyPath = resolvePostSurveyPath(session);
      if (!postSurveyPath)
        throw Error("강의 후 설문조사 주소가 설정되지 않았습니다.");
      if (session.postSurveyCompleted)
        throw Error("이미 강의 후 설문조사에 참여했습니다.");
      const current = await refresh(session);
      if (session.postSurveyCompleted) return current;
      const url = new URL(postSurveyPath, session.serverUrl);
      if (
        url.origin !== new URL(session.serverUrl).origin ||
        !/^\/surveys\/(data-intelligence|ai-agents|chatgpt)\/evaluation$/.test(
          url.pathname,
        )
      )
        throw Error("강의 후 설문조사 주소가 올바르지 않습니다.");
      url.searchParams.set("seat", String(current.seatNumber));
      session.postSurveySubmissionId ??= newSurveySubmissionId();
      url.searchParams.set("submission_id", session.postSurveySubmissionId);
      await saveSurveyRecord(session);
      await recoveryStorage.set({ session });
      await chrome.tabs.create({ url: url.href, active: true });
      return refresh(session);
    }
    if (type === "handout-open") {
      if (!session.postSurveyCompleted)
        throw Error("강의 후 설문조사에 먼저 참여해 주세요.");
      let response, result;
      try {
        // 설문 제출 번호가 방문 기록에 남지 않도록 본문으로 보내고 임시 주소를 받는다.
        response = await fetch(new URL("/handouts", session.serverUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            submission: session.surveySubmissionId,
            evaluation: session.postSurveySubmissionId,
          }),
          redirect: "error",
          credentials: "omit",
          signal: AbortSignal.timeout(20000),
        });
        result = await response.json();
      } catch {
        throw Error("추가 자료를 받지 못했습니다. 잠시 후 다시 시도해 주세요.");
      }
      if (!response.ok) throw Error(result.error);
      if (!/^\/handouts\/[A-Za-z0-9_-]{43}$/.test(result.path))
        throw Error("추가 자료 주소가 올바르지 않습니다.");
      await chrome.tabs.create({
        url: new URL(result.path, session.serverUrl).href,
        active: true,
      });
      return refresh(session);
    }
    if (["capture", "read-capture", "remove-capture"].includes(type)) {
      if (type === "capture") {
        const image = await captureActiveTab(sender);
        await storage.set({ capture: image });
        return { image };
      }
      if (type === "remove-capture") {
        await storage.remove("capture");
        return {};
      }
      const { capture } = await storage.get("capture");
      return { image: capture };
    }
    if (type === "share-screen") {
      const current = await refresh(session);
      if (!current.online) throw Error("온라인 수강생 전용 기능입니다.");
      if (current.state.screenShareRequestState === "student_pending") {
        await post(session, "chrome/screen-share/cancel", {
          invite: current.state.screenShareInvite,
        });
      } else if (current.state.screenShareRequestState === "active") {
        return current;
      } else if (current.state.screenShareRequestState === "accepted") {
        await chrome.tabs.create({
          url:
            chrome.runtime.getURL("share.html") +
            "#" +
            current.state.screenShareInvite,
          active: true,
        });
      } else {
        await post(session, "chrome/screen-share/request");
      }
      return refresh(session);
    }
    if (type === "share-control") {
      if (
        !session.seatId.startsWith("online-") ||
        !["start", "signal", "frame", "stop", "cancel"].includes(message.action)
      )
        throw Error("화면 공유 요청이 올바르지 않습니다.");
      return post(session, "chrome/screen-share/" + message.action, {
        invite: message.invite,
        shareId: message.shareId,
        answers: message.answers,
        trickle: message.trickle,
        candidateUpdates: message.candidateUpdates,
        frame: message.frame,
      });
    }
    if (type === "disconnect") {
      // 사용자의 해제 의사를 먼저 보존하고 좌석 활성 상태 조회를 중단한다.
      await saveSurveyRecord(session);
      session.pendingDisconnect = {
        id: crypto.randomUUID(),
        nextAttemptAt: 0,
      };
      await recoveryStorage.set({ session });
      closeRealtime();
      cachedState = undefined;
      cachedQuestions = undefined;
      await clearSessionData();
      await chrome.action.setBadgeText({ text: "" });
      await ensureAlarm();
      return retryDisconnect(session, true);
    }
    if (type === "editor-ticket") {
      const isLocal = session.serverUrl === "http://localhost:3000";
      if (isLocal && !developmentLaunchToken)
        throw Error(
          "npm run dev 실행 후 Chrome 확장 프로그램을 새로고침하세요.",
        );
      const current = await refresh(session, false);
      // 연결 중에는 명시적인 외부 분석 동의 추가 요청만 허용한다.
      if (
        !current.state.editorLinkAvailable ||
        (current.state.editorConnected && message.aiAnalysisAllowed !== true)
      )
        return current;
      const editorConsent =
        message.workSharingAllowed === true
          ? {
              workSharingAllowed: true,
              aiAnalysisAllowed:
                session.editorConsent?.aiAnalysisAllowed === true ||
                message.aiAnalysisAllowed === true,
            }
          : session.editorConsent;
      if (!editorConsent?.workSharingAllowed)
        throw Error("VS Code 실습 정보 공유 동의가 필요합니다.");
      const { ticket, expiresAt } = await post(
        session,
        "chrome/editor-ticket",
        {
          workSharingAllowed: editorConsent.workSharingAllowed,
          aiAnalysisAllowed: editorConsent.aiAnalysisAllowed,
        },
      );
      session.editorConsent = editorConsent;
      await saveConsentRecord(session);
      const updatedCurrent = { ...current, editorConsent };
      const identity = {
        serverUrl: session.serverUrl,
        seatId: session.seatId,
        clientId: session.clientId,
        runId: session.runId,
        ticket,
      };
      if (isLocal) {
        const response = await fetch(
          new URL("/dashboard/dev-editor", session.serverUrl),
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${developmentLaunchToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(identity),
            redirect: "error",
            credentials: "omit",
            signal: AbortSignal.timeout(10000),
          },
        );
        if (response.status !== 204)
          throw Error(
            response.status === 403
              ? "개발 서버 실행 정보가 변경되었습니다. Chrome 확장 프로그램을 새로고침하세요."
              : "VS Code 개발 환경 실행에 실패했습니다. 서버 터미널과 VS Code 설치 상태를 확인하세요.",
          );
        return updatedCurrent;
      }
      if (!Number.isFinite(expiresAt) || expiresAt <= clock())
        throw Error("VS Code 연동 티켓이 만료되었습니다. 다시 연결하세요.");
      // VS Code의 새 창 프로토콜로 직접 연동한다.
      const query = new URLSearchParams({
        identity: JSON.stringify(identity),
        windowId: "_blank",
      });
      return {
        ...updatedCurrent,
        editorUri: `vscode://lecture-control-local.lecture-control-student/connect?${query}`,
        editorExpiresAt: expiresAt,
      };
    }
    if (type === "signal")
      await post(session, "chrome/signal", { signal: message.signal });
    if (type === "floating-help") {
      // 콘텐츠 스크립트의 빠른 호출은 기존 동의와 최신 요청 상태를 확인한다.
      if (
        sessionView(session).surveyPending ||
        session.seatId.startsWith("online-")
      )
        throw Error("플로팅 패널에서 동의 및 연결 상태를 확인하세요.");
      const current = await refresh(session, false);
      if (message.cancel === true) {
        if (!message.id || current.state?.activeHelpRequestId !== message.id)
          return current;
        return perform({ type: "cancel", id: message.id }, sender);
      }
      if (current.state?.activeHelpRequestId) return current;
      if (session.helpCaptureConsent !== true)
        throw Error("화면 전송 동의를 확인하세요.");
      return perform({ type: "help" }, sender);
    }
    if (type === "help") {
      if (session.seatId.startsWith("online-"))
        throw Error("온라인 수강생은 질문 기능을 이용하세요.");
      if (session.helpCaptureConsent !== true) {
        if (typeof message.captureConsent !== "boolean")
          throw Error("화면 자동 캡처 동의 여부를 선택하세요.");
        session.helpCaptureConsent = message.captureConsent;
        await saveConsentRecord(session);
      }
      let image;
      let captureFailed = false;
      if (session.helpCaptureConsent) {
        try {
          image = await captureActiveTab(sender);
        } catch {
          // 캡처 실패가 조교 호출을 막지 않도록 한다.
          captureFailed = true;
        }
      }
      await post(session, "help-request", image ? { image } : {});
      const result = await refresh(session);
      return captureFailed
        ? {
            ...result,
            warning: "화면 캡처에 실패하여 조교 호출만 전송했습니다.",
          }
        : result;
    }
    if (type === "cancel")
      await post(session, "help-cancel", { id: message.id });
    if (type === "question") {
      const text =
        String(message.text ?? "").trim() || (message.image ? "화면 캡처" : "");
      const kind = message.kind === "professor" ? "professor" : "question";
      const image = message.image || undefined;
      if (image && (await storage.get("capture")).capture !== image)
        throw Error(
          "서로 다른 화면에서 첨부가 변경되었습니다. 다시 확인하세요.",
        );
      if (image && kind !== "question")
        throw Error("조교에게 보내는 질문에만 화면을 첨부할 수 있습니다.");
      if (!text || text.length > 1000)
        throw Error("질문은 1~1000자로 입력하세요.");
      const { pendingQuestion } = await storage.get("pendingQuestion");
      const id =
        pendingQuestion?.text === text &&
        pendingQuestion.kind === kind &&
        pendingQuestion.image === image
          ? pendingQuestion.id
          : crypto.randomUUID();
      await storage.set({ pendingQuestion: { text, kind, image, id } });
      await post(
        session,
        "questions/send",
        { text, kind, image, requestId: id },
        id,
      );
      await storage.remove(["pendingQuestion", ...(image ? ["capture"] : [])]);
      const result = await refresh(session);
      return result;
    }
    if (type === "questions-read") {
      const result = await refresh(session);
      if (Array.isArray(result.questions)) {
        await storage.set({ replyCount: result.state.questionReplyCount });
        await chrome.action.setBadgeText({ text: "" });
        result.unreadReplyCount = 0;
      }
      return result;
    }
    return refresh(
      session,
      type !== "alarm",
      ["connect", "state", "alarm", "permission-restored"].includes(type),
      ["state", "alarm"].includes(type),
    );
  }

  async function dispatch(message, sender) {
    try {
      return { ok: true, result: await perform(message, sender) };
    } catch (error) {
      const isFrameUpload =
        message.type === "share-control" && message.action === "frame";
      if (!isFrameUpload) {
        cachedState = undefined;
        cachedQuestions = undefined;
      }
      const session = await loadSession();
      // 폐기된 등록 ID는 사용자 재접속 시에만 새로 발급한다.
      if (
        !session &&
        message.type === "connect" &&
        ["REGISTRATION_RETIRED", "SESSION_REVOKED"].includes(error.code)
      )
        await recoveryStorage.remove("pendingRegistration");
      // 네트워크 장애는 연결 및 재시도 정보를 보존한다.
      if (
        session &&
        !session.pendingDisconnect &&
        ["connect", "state", "alarm", "permission-restored"].includes(
          message.type,
        ) &&
        sessionEnded(error)
      ) {
        await clearSession();
        return {
          ok: false,
          disconnected: true,
          error: "연결이 종료되었습니다. 다시 접속하세요.",
        };
      }
      return {
        ok: false,
        status: error.status,
        ...(!session && (await loadPendingRegistration())
          ? { result: registrationPendingView() }
          : {}),
        error: error.message || "연결에 실패했습니다.",
      };
    }
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (
      sender.id !== chrome.runtime.id ||
      (sender.url !== chrome.runtime.getURL("popup.html") &&
        !(
          sender.url?.split("#")[0] ===
            chrome.runtime.getURL("instructor.html") &&
          [
            "connect",
            "state",
            "disconnect",
            "permission-restored",
            "instructor-questions-list",
            "instructor-question-complete",
          ].includes(message.type)
        ) &&
        !(
          message.type === "instructor-questions-open" &&
          sender.frameId === 0 &&
          /^https?:\/\//.test(sender.url ?? "")
        ) &&
        !(
          message.type === "floating-help" &&
          sender.frameId === 0 &&
          /^https?:\/\//.test(sender.url ?? "")
        ) &&
        !(
          sender.url?.split("#")[0] === chrome.runtime.getURL("share.html") &&
          message.type === "share-control"
        ))
    )
      return false;
    // 중계 프레임 업로드가 제어·상태 요청을 막지 않도록 직렬 큐에서 분리한다.
    const isFrameUpload =
      message.type === "share-control" && message.action === "frame";
    const task = isFrameUpload
      ? ready.then(() => dispatch(message, sender))
      : serial(() => dispatch(message, sender));
    task.then(respond, (error) =>
      respond({
        ok: false,
        error: error.message || "연결 상태를 확인할 수 없습니다.",
      }),
    );
    return true;
  });
  chrome.runtime.onConnect?.addListener((port) => {
    if (
      port.name === "screen-share" &&
      port.sender?.id === chrome.runtime.id &&
      port.sender.url?.split("#")[0] === chrome.runtime.getURL("share.html")
    ) {
      const state = { invite: undefined, shareId: undefined, done: false };
      port.onMessage?.addListener((message) => {
        if (message?.type === "bind") {
          if (typeof message.invite === "string") state.invite = message.invite;
          if (typeof message.shareId === "string")
            state.shareId = message.shareId;
        } else if (message?.type === "done") {
          state.done = true;
        }
      });
      port.onDisconnect?.addListener(() => {
        if (state.done || (!state.shareId && !state.invite)) return;
        void serial(() =>
          dispatch(
            {
              type: "share-control",
              action: state.shareId ? "stop" : "cancel",
              invite: state.invite,
              shareId: state.shareId,
            },
            {
              id: chrome.runtime.id,
              url: chrome.runtime.getURL("share.html"),
            },
          ),
        ).catch(() => {});
      });
      return;
    }
    if (
      port.name !== "instructor-signals" ||
      port.sender?.id !== chrome.runtime.id ||
      port.sender.frameId !== 0 ||
      !(
        /^https?:\/\//.test(port.sender.url ?? "") ||
        port.sender.url?.split("#")[0] ===
          chrome.runtime.getURL("instructor.html")
      )
    )
      return;
    void serial(() => instructor.subscribe(port)).catch(() => {});
  });
  chrome.permissions.onRemoved?.addListener(() => {
    void serial(() => instructor.wake()).catch(() => {});
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === alarmName)
      void serial(() => dispatch({ type: "alarm" })).catch(() => {});
  });
  // 브라우저 재시작 및 확장 갱신 후에도 유효한 세션의 상태 확인을 재개한다.
  const resume = (checkNow = false) =>
    serial(async () => {
      if (!(await loadSession()) && !instructor.active) return;
      await ensureAlarm();
      if (checkNow) await dispatch({ type: "alarm" });
    }).catch(() => {});
  chrome.runtime.onStartup.addListener(() => resume(true));
  chrome.runtime.onInstalled.addListener(() => resume(true));
  void resume();
}
