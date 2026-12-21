const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { requestJson } = require("./httpClient");

// Never use a server address supplied by the ticket. Only the configured origin is trusted.
async function findFloating(serverUrl, directory = process.env.LOCALAPPDATA) {
  if (!directory) return null;
  try {
    const address = new URL(serverUrl);
    const file =
      address.port && address.port !== "3000"
        ? "pair-" + address.port + ".json"
        : "pair.json";
    const ticket = JSON.parse(
      await readFile(join(directory, "LectureControlTower", file), "utf8"),
    );
    if (
      address.origin !== ticket.serverUrl ||
      !Number.isFinite(ticket.expires) ||
      ticket.expires <= Date.now() ||
      !/^(seat|online)-[1-9]\d*$/.test(ticket.seatId) ||
      !/^[\w-]{43}$/.test(ticket.value)
    )
      return null;
    return ticket;
  } catch {
    return null;
  }
}

async function pairFloating(serverUrl, ticket, extensionHostId) {
  const { clientId, seatId, runId } = ticket;
  const response = await requestJson(serverUrl + "/api/student/companion", {
    method: "POST",
    timeoutMs: 5000,
    headers: {
      Authorization: "Bearer " + ticket.value,
      "X-LCT-Client-Id": clientId,
      "X-LCT-Seat-Id": seatId,
      "X-LCT-Run-Id": runId,
      "X-LCT-Host-Id": extensionHostId,
    },
  });
  if (!response.ok)
    throw Error("플로팅의 연결 정보를 확인한 후 Connect를 다시 실행해 주세요.");
  const result = await response.json();
  return {
    ...result,
    serverUrl,
    clientId,
    seatId,
    runId,
    extensionHostId,
    companion: true,
    attendanceMode: seatId.startsWith("online-") ? "online" : "onsite",
    workAbort: new AbortController(),
    binaryChunks: true,
    heartbeatPingAck: true,
    heartbeatTelemetry: true,
    acknowledgedPing: null,
    questionReplyCount: 0,
  };
}
// Repeated heartbeats carry the same ID until storage is acknowledged.
// Only queue one capture per ID, even if the upload is retried.
function captureFloatingHelp(session, state, log) {
  const id = state.helpCaptureId;
  if (
    !session.companion ||
    !session.workSharingAllowed ||
    !state.activeHelpRequestId ||
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      id,
    ) ||
    session.lastHelpCaptureId === id ||
    !session.workSnapshots?.canCaptureHelp()
  )
    return;
  try {
    if (session.workSnapshots.captureHelpRequest(id) === id)
      session.lastHelpCaptureId = id;
  } catch (error) {
    log("warn", "floating_help_capture_failed", error);
  }
}

module.exports = { findFloating, pairFloating, captureFloatingHelp };
