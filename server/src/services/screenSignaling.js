// 늦게 도착한 시그널링 요청이 새 연결을 변경하지 않도록 연결별로 관리한다.
const VIEWER_TIMEOUT_MS = 120_000;
const MAX_VIEWERS = 16;
const MAX_CANDIDATES = 32;
const MAX_CLOSED_IDS = 256;

export function pruneScreenViewers(share, now = Date.now()) {
  const viewers = (share.viewers ??= new Map());
  const closed = (share.closedViewers ??= new Map());
  for (const [id, viewer] of viewers)
    if (now - viewer.updatedAt > VIEWER_TIMEOUT_MS) viewers.delete(id);
  for (const [id, expires] of closed) if (expires <= now) closed.delete(id);
  return { viewers, closed };
}

export function closeScreenViewer(share, viewerId, scoped, now = Date.now()) {
  const { viewers, closed } = pruneScreenViewers(share, now);
  viewers.delete(viewerId);
  share.relayViewers?.delete(viewerId);
  if (scoped) {
    closed.set(viewerId, now + VIEWER_TIMEOUT_MS);
    while (closed.size > MAX_CLOSED_IDS)
      closed.delete(closed.keys().next().value);
  }
}

export function registerScreenViewer(
  share,
  viewerId,
  offer,
  trickle,
  now = Date.now(),
) {
  const { viewers, closed } = pruneScreenViewers(share, now);
  if (closed.has(viewerId)) return 409;
  if (!viewers.has(viewerId) && viewers.size >= MAX_VIEWERS) return 429;
  const current = viewers.get(viewerId);
  // 동일한 SDP 재전송 시 기존 answer와 ICE 후보를 보존한다.
  if (current?.offer.sdp === offer.sdp) {
    current.updatedAt = now;
    return 200;
  }
  // 연결 ID가 있는 새 클라이언트는 한 ID에서 SDP를 교체하지 않는다.
  if (current && typeof viewerId === "string" && viewerId.includes(":"))
    return 409;
  viewers.set(viewerId, {
    offer,
    answer: null,
    updatedAt: now,
    trickle: share.trickle === true && trickle === true,
    offerCandidates: [],
    answerCandidates: [],
    relayRequested: false,
  });
  return 200;
}

export function mergeIceCandidates(previous, incoming) {
  if (!Array.isArray(incoming)) return;
  const seen = new Set(previous.map((candidate) => JSON.stringify(candidate)));
  for (const item of incoming.slice(0, MAX_CANDIDATES)) {
    if (previous.length >= MAX_CANDIDATES) break;
    if (
      !item ||
      typeof item.candidate !== "string" ||
      !item.candidate.startsWith("candidate:") ||
      item.candidate.length > 1024 ||
      (item.sdpMid != null &&
        (typeof item.sdpMid !== "string" || item.sdpMid.length > 64)) ||
      (item.sdpMLineIndex != null &&
        (!Number.isInteger(item.sdpMLineIndex) ||
          item.sdpMLineIndex < 0 ||
          item.sdpMLineIndex > 64)) ||
      (item.usernameFragment != null &&
        (typeof item.usernameFragment !== "string" ||
          item.usernameFragment.length > 256))
    )
      continue;
    const candidate = {
      candidate: item.candidate,
      sdpMid: item.sdpMid ?? null,
      sdpMLineIndex: item.sdpMLineIndex ?? null,
      usernameFragment: item.usernameFragment ?? null,
    };
    if (candidate.sdpMid === null && candidate.sdpMLineIndex === null) continue;
    const key = JSON.stringify(candidate);
    if (!seen.has(key)) {
      seen.add(key);
      previous.push(candidate);
    }
  }
}
