import {
  instructorRequest,
  socketUrl,
  validSnapshot,
} from "./instructorProtocol.js";
import { hostPermission } from "./protocol.js";

const storageKey = "instructorSession";

function isServerShutdownClose(event) {
  return (
    event?.code === 1001 ||
    /server shutting down/i.test(String(event?.reason ?? ""))
  );
}

// 강사 세션은 수강생 좌석 인증과 독립적으로 브라우저 세션에서만 유지한다.
export function createInstructorSession({
  serverUrl,
  storage,
  permissions,
  WebSocketClass = globalThis.WebSocket,
  request = instructorRequest,
}) {
  const subscribers = new Set();
  let session;
  let socket;
  let retryTimer;
  let watchdog;
  let generation = 0;
  let recovering = false;
  let retryDelay = 1000;
  let state = { status: "signed-out", snapshot: null };

  function publish(status, snapshot = null) {
    // 집계와 조교가 선택한 질문 본문만 전달하며 인증·수강생 식별 정보는 제외한다.
    state = {
      status,
      snapshot: snapshot
        ? {
            counts: {
              green: snapshot.counts.green,
              yellow: snapshot.counts.yellow,
              red: snapshot.counts.red,
            },
            connected: snapshot.connected,
            responded: snapshot.responded,
            ...(snapshot.surveyRevision !== undefined
              ? { surveyRevision: snapshot.surveyRevision }
              : {}),
            ...(snapshot.questions
              ? {
                  questions: snapshot.questions.map(
                    ({ id, text, presentedAt }) => ({ id, text, presentedAt }),
                  ),
                }
              : {}),
          }
        : null,
    };
    for (const port of subscribers) {
      try {
        port.postMessage(state);
      } catch {
        subscribers.delete(port);
      }
    }
  }

  function stopTransport() {
    generation++;
    clearTimeout(retryTimer);
    clearTimeout(watchdog);
    retryTimer = undefined;
    recovering = false;
    const previous = socket;
    socket = undefined;
    if (previous) {
      previous.onmessage = null;
      previous.onerror = null;
      previous.onclose = null;
      try {
        previous.close();
      } catch {
        /* 이미 종료 중인 소켓은 무시한다. */
      }
    }
  }

  async function logout() {
    stopTransport();
    session = undefined;
    publish("signed-out");
    await storage.remove(storageKey);
  }

  async function permissionGranted() {
    return await permissions.contains(hostPermission(serverUrl));
  }

  async function wake() {
    if (!session) return;
    const attempt = generation;
    const permitted = await permissionGranted();
    if (attempt !== generation || !session) return;
    if (!permitted) {
      stopTransport();
      publish("permission-required");
      return;
    }
    if (session && !socket && !recovering && !retryTimer) {
      publish("reconnecting", state.snapshot);
      connect();
    }
  }

  function scheduleRetry(attempt) {
    if (attempt !== generation || !session) return;
    recovering = false;
    const jitteredDelay = Math.max(
      250,
      Math.round(retryDelay * (0.75 + Math.random() * 0.5)),
    );
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void wake().catch(() => scheduleRetry(attempt));
    }, jitteredDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
  }

  async function recover(attempt) {
    if (attempt !== generation || !session) return;
    recovering = true;
    // 대체 통신(HTTP) 전환·재시도 중 직전 유효 스냅샷을 유지해 상태 유실과 깜빡임을 방지한다.
    publish("reconnecting", state.snapshot);
    try {
      if (!(await permissionGranted())) {
        if (attempt === generation) {
          stopTransport();
          publish("permission-required");
        }
        return;
      }
      if (attempt !== generation || !session) return;
      const snapshot = await request(serverUrl, "signals", {
        token: session.token,
      });
      if (attempt !== generation) return;
      if (validSnapshot(snapshot)) publish("fallback", snapshot);
    } catch (error) {
      if (attempt !== generation) return;
      // 터널 장애로 받은 일반 401/403 응답은 인증 만료로 간주하지 않는다.
      if (
        [
          "INSTRUCTOR_AUTH_REQUIRED",
          "INSTRUCTOR_DISABLED",
          "LOCAL_DEVELOPMENT_ONLY",
        ].includes(error.code)
      )
        return logout();
    }
    scheduleRetry(attempt);
  }

  function connect() {
    if (!session || socket || recovering) return;
    const attempt = generation;
    let connection;
    try {
      connection = new WebSocketClass(socketUrl(serverUrl), [
        "lct-instructor",
        session.token,
      ]);
    } catch {
      void recover(attempt);
      return;
    }
    socket = connection;
    const current = () => generation === attempt && socket === connection;
    const resetWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (current()) connection.close();
      }, 40000);
    };
    resetWatchdog();
    connection.onmessage = ({ data }) => {
      if (!current()) return;
      try {
        const snapshot = JSON.parse(data);
        if (snapshot?.event === "realtime:heartbeat") {
          resetWatchdog();
          return;
        }
        if (!validSnapshot(snapshot)) return connection.close();
        retryDelay = 1000;
        publish("connected", snapshot);
        resetWatchdog();
      } catch {
        connection.close();
      }
    };
    connection.onerror = () => {
      try {
        connection.close();
      } catch {
        /* 이미 종료 중인 소켓은 무시한다. */
      }
    };
    connection.onclose = (event) => {
      if (!current()) return;
      socket = undefined;
      clearTimeout(watchdog);
      if (isServerShutdownClose(event)) {
        publish("reconnecting", state.snapshot);
        scheduleRetry(attempt);
        return;
      }
      void recover(attempt);
    };
  }

  async function restore() {
    const stored = (await storage.get(storageKey))[storageKey];
    if (!stored) return;
    if (
      stored.serverUrl !== serverUrl ||
      !/^[A-Za-z0-9_-]{43}$/.test(stored.token ?? "")
    ) {
      await storage.remove(storageKey);
      return;
    }
    session = stored;
    await wake();
  }

  async function login(code) {
    if (session) throw Error("기존 연결을 먼저 해제하세요.");
    if (!(await permissionGranted()))
      throw Error("서버 접근 권한이 필요합니다.");
    const { token } = await request(serverUrl, "login", { accessCode: code });
    if (!/^[A-Za-z0-9_-]{43}$/.test(token ?? ""))
      throw Error("강사 인증 응답을 확인할 수 없습니다.");
    const nextSession = { serverUrl, token };
    await storage.set({ [storageKey]: nextSession });
    session = nextSession;
    retryDelay = 1000;
    await wake();
  }

  function subscribe(port) {
    subscribers.add(port);
    const unsubscribe = () => {
      subscribers.delete(port);
      port.onDisconnect?.removeListener?.(unsubscribe);
    };
    try {
      port.postMessage(state);
    } catch {
      subscribers.delete(port);
      return unsubscribe;
    }
    port.onDisconnect.addListener(unsubscribe);
    return unsubscribe;
  }

  function view() {
    if (!session) return { connected: false };
    return {
      connected: true,
      role: "instructor",
      instructorStatus: state.status,
      permissionRequired: state.status === "permission-required",
    };
  }
  async function questions() {
    if (!session || !(await permissionGranted()))
      throw Error("강사 접속 및 서버 접근 권한을 확인하세요.");
    return request(serverUrl, "questions", { token: session.token });
  }
  async function surveyResults({ phase } = {}) {
    if (!session || !(await permissionGranted()))
      throw Error("강사 접속 및 서버 접근 권한을 확인하세요.");
    const query = new URLSearchParams({
      phase: phase === "evaluation" ? "evaluation" : "survey",
    });
    return request(serverUrl, "survey-results?" + query, {
      token: session.token,
    });
  }
  async function completeQuestion(id, expectedRevision) {
    if (!session || !(await permissionGranted()))
      throw Error("강사 접속 및 서버 접근 권한을 확인하세요.");
    return request(serverUrl, "questions/complete", {
      token: session.token,
      body: { id, expectedRevision },
    });
  }
  return {
    restore,
    login,
    logout,
    wake,
    subscribe,
    view,
    questions,
    surveyResults,
    completeQuestion,
    get active() {
      return Boolean(session);
    },
  };
}
