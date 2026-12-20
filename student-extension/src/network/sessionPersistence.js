const { createHash } = require("node:crypto");

const SESSION_KEY = "lectureControl.resume.v1";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const isStringMatching = (value, pattern) =>
  typeof value === "string" && pattern.test(value);
const SEAT_ID = /^(seat|online)-[1-9]\d{0,8}$/;

// 원본 기기 식별자는 외부에 전송하지 않는다. LCT 전용 가명 식별자를 사용해 서버 주소가 바뀌어도 같은 기기를 식별한다.
function deviceIdFor(machineId) {
  const hexadecimal = createHash("sha256")
    .update(JSON.stringify(["lct-device-v1", machineId]))
    .digest("hex");
  return [
    hexadecimal.slice(0, 8),
    hexadecimal.slice(8, 12),
    hexadecimal.slice(12, 16),
    hexadecimal.slice(16, 20),
    hexadecimal.slice(20, 32),
  ].join("-");
}

// 재접속 응답을 받지 못해도 같은 저장 기록에서는 항상 같은 복구 요청 ID를 사용한다.
// 이전 버전의 저장 기록에는 별도 복구 ID가 없으므로 기존 인증 정보에서 안정적으로 파생한다.
function recoveryRequestIdFor(record) {
  if (!record.sessionToken) return record.connectRequestId;
  if (record.nextConnectRequestId) return record.nextConnectRequestId;
  const hexadecimal = createHash("sha256")
    .update(
      JSON.stringify([
        "lct-recovery-request-v1",
        record.sessionToken,
        record.connectRequestId,
      ]),
    )
    .digest("hex");
  return [
    hexadecimal.slice(0, 8),
    hexadecimal.slice(8, 12),
    hexadecimal.slice(12, 16),
    hexadecimal.slice(16, 20),
    hexadecimal.slice(20, 32),
  ].join("-");
}

function createSessionStore(secrets) {
  function validSession(record) {
    return (
      record &&
      typeof record.serverUrl === "string" &&
      isStringMatching(record.clientId, UUID) &&
      isStringMatching(record.deviceId, UUID) &&
      isStringMatching(record.connectRequestId, UUID) &&
      (record.nextConnectRequestId === undefined ||
        isStringMatching(record.nextConnectRequestId, UUID)) &&
      (record.extensionHostId === undefined ||
        isStringMatching(record.extensionHostId, UUID)) &&
      ["onsite", "online"].includes(record.attendanceMode) &&
      Number.isSafeInteger(record.seatNumber) &&
      record.seatNumber > 0 &&
      typeof record.accessCode === "string" &&
      record.accessCode.length > 0 &&
      (record.releasePending === undefined ||
        typeof record.releasePending === "boolean") &&
      (record.layoutGeneration === undefined ||
        record.layoutGeneration === "initial" ||
        isStringMatching(record.layoutGeneration, UUID)) &&
      (record.seatId === undefined ||
        isStringMatching(record.seatId, SEAT_ID)) &&
      (record.sessionToken === undefined ||
        (isStringMatching(record.sessionToken, TOKEN) &&
          record.seatId &&
          typeof record.runId === "string"))
    );
  }
  return {
    async load() {
      const raw = await secrets.get(SESSION_KEY);
      if (!raw) return null;
      let record;
      try {
        record = JSON.parse(raw);
      } catch {
        /* 손상된 저장 정보로 연결하지 않는다. */
      }
      if (!validSession(record)) {
        await secrets.delete(SESSION_KEY);
        return null;
      }
      return record;
    },
    async save(session, { pending = false } = {}) {
      const {
        serverUrl,
        attendanceMode,
        seatNumber,
        seatId,
        clientId,
        deviceId,
        extensionHostId,
        connectRequestId,
        nextConnectRequestId,
        accessCode,
        sessionToken,
        runId,
        lectureId,
        layoutGeneration,
        releasePending,
      } = session;
      const record = {
        serverUrl,
        attendanceMode,
        seatNumber,
        seatId,
        clientId,
        deviceId,
        extensionHostId,
        connectRequestId,
        nextConnectRequestId,
        accessCode,
        sessionToken,
        runId,
        lectureId,
        layoutGeneration,
        releasePending,
      };
      if (!validSession(record)) throw Error("Invalid session recovery record");
      // 최초 등록의 임시 정보가 다른 창의 확정된 세션 정보를 덮어쓰지 않도록 한다.
      if (pending) {
        const current = await this.load();
        if (current && (current.clientId !== clientId || current.sessionToken))
          return;
      }
      // 오래된 창의 연결 해제 기록이 새 소유자의 인증 정보를 덮어쓰지 않도록 한다.
      if (releasePending) {
        const current = await this.load();
        if (
          current &&
          (current.clientId !== clientId ||
            (current.extensionHostId ?? null) !== (extensionHostId ?? null))
        )
          return;
      }
      // 작업 공유 및 외부 AI 분석 동의는 저장하지 않으며 재실행 시 다시 확인한다.
      await secrets.store(SESSION_KEY, JSON.stringify(record));
    },
    async clear(clientId, expectedHostId) {
      if (clientId) {
        const record = await this.load();
        if (
          record &&
          (record.clientId !== clientId ||
            (expectedHostId !== undefined &&
              (record.extensionHostId ?? null) !== expectedHostId))
        )
          return;
      }
      await secrets.delete(SESSION_KEY);
    },
  };
}

module.exports = { createSessionStore, deviceIdFor, recoveryRequestIdFor };
