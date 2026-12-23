import { createLectureServer as productionServer } from "../src/app.js";
export const TEST_ACCESS_CODE = "test-lecture-code-2026";
export const createLectureServer = (options) =>
  productionServer({ studentAccessCode: TEST_ACCESS_CODE, ...options });
const sessions = new Map();
const releasedClients = new Set();
const serverRuns = new Map();
export function authHeaders(action, body, runId, identity = body.clientId) {
  const session = sessions.get(body.clientId);
  if (action === "connect")
    return {
      "X-LCT-Access-Code": TEST_ACCESS_CODE,
      ...(session && !releasedClients.has(body.clientId)
        ? { Authorization: `Bearer ${session.sessionToken}` }
        : {}),
    };
  return {
    "X-LCT-Seat-Id": body.seatId ?? session?.seatId ?? "seat-1",
    "X-LCT-Client-Id": identity,
    ...((runId ?? session?.runId)
      ? { "X-LCT-Run-Id": runId ?? session.runId }
      : {}),
    Authorization: `Bearer ${session?.sessionToken ?? "A".repeat(43)}`,
  };
}
// 실제 인증 헤더와 서버 발급 토큰을 사용하여 기존 업무 회귀 테스트를 실행한다.
export async function authenticatedRequest(request, url, init = {}) {
  const action = /\/api\/student\/(.+)$/.exec(String(url))?.[1];
  if (!action || init.method !== "POST") return request(url, init);
  let packet;
  try {
    packet = JSON.parse(init.body);
  } catch {
    return request(url, init);
  }
  if (!packet?.body || !packet.clientId) return request(url, init);
  const session = sessions.get(packet.body.clientId);
  const origin = new URL(url).origin;
  const runId = packet.runId ?? session?.runId ?? serverRuns.get(origin);
  const headers = {
    ...authHeaders(action, packet.body, runId, packet.clientId),
    ...init.headers,
  };
  const response = await request(url, {
    ...init,
    headers,
    body: JSON.stringify({ ...packet, runId }),
  });
  if (action === "connect" && response.ok) {
    const data = await (response.clone ? response.clone() : response).json();
    if (data.sessionToken) {
      sessions.set(packet.clientId, data);
      serverRuns.set(origin, data.runId);
      releasedClients.delete(packet.clientId);
    }
  }
  // 명시적으로 반납한 이후 새 Connect는 기존 토큰이 없는 새 등록이다.
  // 지연된 일반 요청의 인증 검증을 위해 이전 토큰 자체는 테스트 헬퍼에 유지한다.
  if (action === "disconnect" && response.ok)
    releasedClients.add(packet.clientId);
  return response;
}
export const fetch = (url, init) =>
  authenticatedRequest(globalThis.fetch, url, init);
