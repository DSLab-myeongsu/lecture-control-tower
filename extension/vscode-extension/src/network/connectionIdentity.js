const { isChromeRunId } = require("./chromeRunId");

const LOCAL_SERVER = "http://localhost:3000";
const TUNNEL_ORIGIN =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Quick Tunnel의 단일 HTTPS 호스트 또는 개발 환경의 고정 로컬 주소만 허용한다.
function parseConnectionIdentity(query, development) {
  try {
    if (typeof query !== "string" || query.length > 4096) throw Error();
    const identity = JSON.parse(
      query.startsWith("identity=")
        ? new URLSearchParams(query).get("identity")
        : query.startsWith("{") ? query : decodeURIComponent(query),
    );
    if (!identity || typeof identity !== "object" || Array.isArray(identity))
      throw Error();
    const { serverUrl, clientId, runId, seatId, ticket } = identity;
    if (
      typeof serverUrl !== "string" ||
      !(development
        ? serverUrl === LOCAL_SERVER
        : TUNNEL_ORIGIN.test(serverUrl)) ||
      new URL(serverUrl).origin !== serverUrl ||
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

module.exports = { parseConnectionIdentity };
