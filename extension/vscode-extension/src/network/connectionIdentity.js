const { isChromeRunId } = require("./chromeRunId");

const LOCAL_SERVER = "http://localhost:3000";
const PRODUCTION_SERVER = "https://dslab-teaching-assistant.com";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// 일반 창과 디버그 호스트 모두 두 고정 주소만 허용한다.
function parseConnectionIdentity(query) {
  try {
    if (typeof query !== "string" || query.length > 4096) throw Error();
    const identity = JSON.parse(
      query.startsWith("identity=")
        ? new URLSearchParams(query).get("identity")
        : query.startsWith("{")
          ? query
          : decodeURIComponent(query),
    );
    if (!identity || typeof identity !== "object" || Array.isArray(identity))
      throw Error();
    const { serverUrl, clientId, runId, seatId, ticket } = identity;
    if (
      ![LOCAL_SERVER, PRODUCTION_SERVER].includes(serverUrl) ||
      typeof clientId !== "string" ||
      clientId.length !== 36 ||
      !UUID.test(clientId) ||
      !isChromeRunId(runId) ||
      runId.trim() !== runId ||
      typeof seatId !== "string" ||
      !/^(seat|online)-[1-9]\d*$/.test(seatId) ||
      seatId.trim() !== seatId ||
      !Number.isSafeInteger(Number(seatId.split("-")[1])) ||
      typeof ticket !== "string" ||
      ticket.length !== 43 ||
      !/^[A-Za-z0-9_-]{43}$/.test(ticket)
    )
      throw Error();
    return { serverUrl, clientId, runId, seatId, ticket };
  } catch {
    // 파싱 실패 시 URI 및 티켓 원문을 오류 메시지에 포함하지 않는다.
    throw Error("Chrome 연결 요청 또는 강의 서버 주소가 올바르지 않습니다.");
  }
}

module.exports = {
  LOCAL_SERVER,
  PRODUCTION_SERVER,
  UUID,
  parseConnectionIdentity,
};
