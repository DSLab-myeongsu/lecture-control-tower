const element = (id) => document.getElementById(id);
const invite = location.hash.slice(1);
const serverUrl = new URL(location.href).searchParams.get("server");
const preview = element("preview");
const selectButton = element("select");
const startButton = element("start");
const stopButton = element("stop");
const statusRow = element("status-row");
const loadingIndicator = element("loading");
const peers = new Map();
let stream;
let shareId;
let finished = false;
let selecting = false;
let starting = false;
let startRequest;
let statusTimer;
let checkingStatus = false;
let relayActive = false;
let relayTimer = null;
let relayInFlight = false;
let relayCanvas = null;
let lastRelayFrame = null;
let lastRelayFrameAt = 0;
let cancelTransmitSleep = null;
function waitTransmit(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cancelTransmitSleep = null;
      resolve();
    }, ms);
    cancelTransmitSleep = () => {
      clearTimeout(timer);
      cancelTransmitSleep = null;
      resolve();
    };
  });
}
let sharePort = null;
function bindSharePort() {
  if (!chrome.runtime.connect) return;
  try {
    if (!sharePort) {
      sharePort = chrome.runtime.connect({ name: "screen-share" });
      sharePort.onDisconnect?.addListener(() => {
        sharePort = null;
      });
    }
    sharePort.postMessage({ type: "bind", invite, shareId });
  } catch {
    sharePort = null;
  }
}
bindSharePort();

function setLoading(active) {
  const busy = Boolean(active);
  if (loadingIndicator) loadingIndicator.hidden = !busy;
  if (statusRow) statusRow.setAttribute("aria-busy", String(busy));
}
function status(message) {
  element("status").textContent = message;
}
async function call(action, body = {}) {
  const response = await chrome.runtime.sendMessage({
    type: "share-control",
    serverUrl,
    action,
    invite,
    shareId,
    ...body,
  });
  if (!response?.ok)
    throw Object.assign(Error(response?.error || "화면 공유 연결 실패"), {
      status: response?.status,
    });
  return response.result;
}
function stopRelay() {
  relayActive = false;
  lastRelayFrame = null;
  lastRelayFrameAt = 0;
  if (relayTimer) {
    clearTimeout(relayTimer);
    relayTimer = null;
  }
}
const MAX_RELAY_FRAME_BASE64 = 1_200_000;
function captureJpegBase64() {
  if (!stream || !preview.videoWidth || !preview.videoHeight) return null;
  if (!relayCanvas) relayCanvas = document.createElement("canvas");
  const ctx = relayCanvas.getContext("2d");
  if (!ctx) return null;
  for (const [maxWidth, quality] of [
    [1280, 0.6],
    [960, 0.55],
    [640, 0.5],
  ]) {
    const scale = Math.min(1, maxWidth / preview.videoWidth);
    const width = Math.max(1, Math.round(preview.videoWidth * scale));
    const height = Math.max(1, Math.round(preview.videoHeight * scale));
    if (relayCanvas.width !== width) relayCanvas.width = width;
    if (relayCanvas.height !== height) relayCanvas.height = height;
    ctx.drawImage(preview, 0, 0, width, height);
    const dataUrl = relayCanvas.toDataURL("image/jpeg", quality);
    const comma = dataUrl.indexOf(",");
    const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : null;
    if (base64 && base64.length <= MAX_RELAY_FRAME_BASE64) return base64;
  }
  return null;
}
function scheduleRelay() {
  if (!relayActive || finished || relayTimer) return;
  relayTimer = setTimeout(async () => {
    relayTimer = null;
    if (!relayActive || finished || relayInFlight) return;
    relayInFlight = true;
    try {
      const frame = captureJpegBase64();
      // 정지 화면도 15초의 서버 프레임 만료 전에 갱신해 늦게 접속한 조교에게 전달한다.
      if (
        frame &&
        (frame !== lastRelayFrame || Date.now() - lastRelayFrameAt >= 5000)
      ) {
        await call("frame", { frame });
        lastRelayFrame = frame;
        lastRelayFrameAt = Date.now();
      }
    } catch (error) {
      if ([400, 401, 403, 404, 409, 410].includes(error?.status)) {
        stopRelay();
        if (!finished)
          status(error.message || "화면 중계 전송에 실패했습니다.");
        return;
      }
      // 시그널링 루프에서 세션 종료 여부를 판단하므로 일시적 단일 프레임 실패는 무시한다.
    } finally {
      relayInFlight = false;
      scheduleRelay();
    }
  }, 500);
}
function setRelay(enabled) {
  if (relayActive === enabled) return;
  relayActive = enabled;
  if (enabled) scheduleRelay();
  else stopRelay();
}
function releaseCapture() {
  stopRelay();
  cancelTransmitSleep?.();
  if (relayCanvas) {
    relayCanvas.width = 0;
    relayCanvas.height = 0;
    relayCanvas = null;
  }
  for (const peer of peers.values()) peer.connection.close();
  peers.clear();
  stream?.getTracks().forEach((track) => {
    track.onended = null;
    track.stop();
  });
  stream = undefined;
  preview.srcObject = null;
  preview.hidden = true;
}
async function finish(
  message = "화면 공유가 종료되었습니다.",
  notifyServer = true,
) {
  if (finished) return;
  finished = true;
  clearInterval(statusTimer);
  releaseCapture();
  setLoading(false);
  selectButton.hidden = startButton.hidden = stopButton.hidden = true;
  status(message);
  // 시작 응답이 늦게 도착하더라도 등록된 공유를 종료한다.
  if (startRequest && !shareId) await startRequest.catch(() => {});
  if (notifyServer) await call(shareId ? "stop" : "cancel").catch(() => {});
  if (sharePort) {
    try {
      sharePort.postMessage({ type: "done" });
      sharePort.disconnect();
    } catch {
      /* 이미 닫힌 포트는 무시 */
    }
    sharePort = null;
  }
}
selectButton.onclick = async () => {
  if (selecting || starting || finished) return;
  selecting = true;
  selectButton.disabled = startButton.disabled = true;
  setLoading(true);
  status("공유할 화면을 선택하는 중입니다.");
  try {
    // Chrome의 조건부 포커스를 지원할 때 선택한 탭/창으로 이동하지 않는다.
    let controller;
    if (typeof CaptureController === "function") {
      try {
        controller = new CaptureController();
        controller.setFocusBehavior("no-focus-change");
      } catch {
        controller = undefined;
      }
    }
    const selected = await navigator.mediaDevices.getDisplayMedia({
      ...(controller ? { controller } : {}),
      video: { frameRate: { ideal: 20, max: 30 } },
      audio: false,
      selfBrowserSurface: "exclude",
    });
    if (finished) {
      selected.getTracks().forEach((track) => track.stop());
      return;
    }
    releaseCapture();
    stream = selected;
    const track = stream.getVideoTracks()[0];
    if ("contentHint" in track) track.contentHint = "text";
    track.onended = () => void finish();
    preview.srcObject = stream;
    preview.hidden = false;
    await preview.play().catch(() => {});
    startButton.hidden = false;
    status("선택한 화면을 확인한 후 공유를 시작하세요.");
  } catch (error) {
    if (!finished) status(error.message);
  } finally {
    selecting = false;
    setLoading(false);
    selectButton.disabled = startButton.disabled = finished;
  }
};
function gatherIce(connection) {
  if (connection.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      connection.removeEventListener("icegatheringstatechange", check);
      resolve();
    };
    const check = () => {
      if (connection.iceGatheringState === "complete") done();
    };
    const timer = setTimeout(done, 10000);
    connection.addEventListener("icegatheringstatechange", check);
  });
}
async function transmit(iceServers) {
  let failureSince = null;
  let consecutiveFailures = 0;
  while (!finished) {
    try {
      const {
        viewers,
        relayRequested,
        iceServers: nextIceServers,
      } = await call("signal");
      if (finished) return;
      if (Array.isArray(nextIceServers) && nextIceServers.length) {
        const nextUrls = extractStunUrls(nextIceServers);
        if (nextUrls.length) iceServers = [{ urls: nextUrls }];
      }
      setRelay(relayRequested === true);
      for (const [id, peer] of peers) {
        if (!viewers.some((viewer) => viewer.viewerId === id)) {
          peer.connection.close();
          peers.delete(id);
        }
      }
      const connectViewer = async (viewer) => {
        let peer = peers.get(viewer.viewerId);
        if (peer?.offerSdp !== viewer.offer.sdp) {
          peer?.connection.close();
          const connection = new RTCPeerConnection({ iceServers });
          peer = {
            connection,
            offerSdp: viewer.offer.sdp,
            trickle: viewer.trickle === true,
            localCandidates: [],
            appliedCandidates: 0,
            sentCandidates: 0,
            localIceComplete: false,
            sentIceComplete: false,
            appliedIceComplete: false,
            answer: null,
          };
          connection.onconnectionstatechange = () => {
            if (finished || peers.get(viewer.viewerId) !== peer) return;
            if (connection.connectionState === "connected") {
              setLoading(false);
              status("화면 공유 중");
            }
          };
          if (peer.trickle) {
            connection.onicecandidate = ({ candidate }) => {
              if (finished || peers.get(viewer.viewerId) !== peer) return;
              if (!candidate) peer.localIceComplete = true;
              else if (candidate.candidate && peer.localCandidates.length < 32)
                peer.localCandidates.push(candidate.toJSON());
            };
          }
          peers.set(viewer.viewerId, peer);
          try {
            await connection.setRemoteDescription(viewer.offer);
            if (finished) return;
            for (const track of stream.getTracks())
              connection.addTrack(track, stream);
            await connection.setLocalDescription(
              await connection.createAnswer(),
            );
            if (!peer.trickle) await gatherIce(connection);
            peer.answer = connection.localDescription?.toJSON();
          } catch {
            connection.close();
            if (peers.get(viewer.viewerId) === peer)
              peers.delete(viewer.viewerId);
            return;
          }
        }
        if (finished) return;
        if (peer.trickle) {
          const candidates = viewer.offerCandidates ?? [];
          for (
            ;
            peer.appliedCandidates < candidates.length;
            peer.appliedCandidates++
          )
            await peer.connection
              .addIceCandidate(candidates[peer.appliedCandidates])
              .catch(() => {});
          if (viewer.offerIceComplete && !peer.appliedIceComplete) {
            await peer.connection.addIceCandidate(null).catch(() => {});
            peer.appliedIceComplete = true;
          }
        }
        if (!viewer.answered && peer.answer) {
          pendingAnswers.push({
            viewerId: viewer.viewerId,
            offerSdp: peer.offerSdp,
            answer: peer.answer,
          });
        }
        if (
          peer.trickle &&
          (peer.localCandidates.length > peer.sentCandidates ||
            (peer.localIceComplete && !peer.sentIceComplete))
        ) {
          const candidates = peer.localCandidates.slice(peer.sentCandidates);
          const iceComplete = peer.localIceComplete;
          pendingCandidateUpdates.push({
            peer,
            payload: {
              viewerId: viewer.viewerId,
              offerSdp: peer.offerSdp,
              candidates,
              iceComplete,
            },
          });
        }
      };
      const pendingAnswers = [];
      const pendingCandidateUpdates = [];
      // 한 조교의 ICE 수집 지연이나 실패가 다른 조교의 연결을 막지 않도록 제한적으로 병렬 처리한다.
      for (let index = 0; index < viewers.length && !finished; index += 4) {
        await Promise.allSettled(
          viewers.slice(index, index + 4).map(connectViewer),
        );
      }
      if (
        !finished &&
        (pendingAnswers.length > 0 || pendingCandidateUpdates.length > 0)
      ) {
        const signalPayload = {};
        if (pendingAnswers.length > 0) signalPayload.answers = pendingAnswers;
        if (pendingCandidateUpdates.length > 0) {
          signalPayload.candidateUpdates = pendingCandidateUpdates.map(
            (entry) => entry.payload,
          );
        }
        await call("signal", signalPayload);
        for (const { peer, payload } of pendingCandidateUpdates) {
          peer.sentCandidates += payload.candidates.length;
          if (payload.iceComplete) peer.sentIceComplete = true;
        }
      }
      if (finished) return;
      failureSince = null;
      consecutiveFailures = 0;
      const connected = [...peers.values()].some(
        ({ connection }) => connection.connectionState === "connected",
      );
      setLoading(!connected && !relayActive);
      status(
        connected
          ? "화면 공유 중"
          : relayActive
            ? "서버 중계 모드로 화면 공유 중 (P2P 대체)"
            : "조교의 화면 연결을 기다리는 중입니다.",
      );
    } catch (error) {
      if (finished) return;
      failureSince ??= Date.now();
      if (
        [401, 403, 404, 409, 410].includes(error.status) ||
        Date.now() - failureSince >= 30000
      )
        throw error;
      consecutiveFailures++;
      setLoading(true);
      status("화면 공유 연결을 복구하는 중입니다.");
      await waitTransmit(
        Math.min(1000 * 2 ** Math.min(consecutiveFailures, 3), 8000) *
          (0.75 + Math.random() * 0.25),
      );
      continue;
    }
    const allConnected =
      peers.size > 0 &&
      [...peers.values()].every(
        (peer) => peer.connection.connectionState === "connected",
      );
    await waitTransmit(allConnected ? 2000 : 800);
  }
}
function extractStunUrls(servers) {
  return (servers ?? [])
    .flatMap(({ urls }) => (Array.isArray(urls) ? urls : [urls]))
    .filter((url) => typeof url === "string" && /^stuns?:[^\s]+$/i.test(url));
}

startButton.onclick = async () => {
  if (starting || selecting || finished || !stream) return;
  starting = true;
  startButton.disabled = true;
  selectButton.disabled = true;
  setLoading(true);
  status("화면 공유를 연결하는 중입니다.");
  try {
    startRequest = call("start", { trickle: true }).then((result) => {
      shareId = result.shareId;
      bindSharePort();
      return result;
    });
    const { iceServers } = await startRequest;
    if (finished) return;
    // 기존 정책과 동일하게 서버에서 제공한 STUN만 허용한다.
    const urls = extractStunUrls(iceServers);
    if (!urls.length) throw Error("STUN 서버 설정을 확인하세요.");
    selectButton.hidden = startButton.hidden = true;
    stopButton.textContent = "공유 중단";
    await transmit([{ urls }]);
  } catch (error) {
    await finish(
      error.status === 409 && shareId
        ? "화면 공유가 종료되었습니다."
        : error.message,
      ![401, 403, 404, 409, 410].includes(error.status),
    );
  } finally {
    starting = false;
  }
};
// 시작 전 미리보기 상태에서도 조교나 플로팅의 취소를 반영한다.
async function checkShareStatus(force = false) {
  if (
    finished ||
    (starting && !shareId) ||
    (!force && shareId) ||
    checkingStatus
  )
    return;
  checkingStatus = true;
  const checkedShareId = shareId;
  try {
    const state = await call("status");
    // 시작 전 조회 결과가 시작 완료 후 도착하더라도 새 공유를 취소하지 않는다.
    if (
      finished ||
      (starting && !shareId) ||
      shareId !== checkedShareId ||
      !state
    )
      return;
    if (
      shareId
        ? state.screenShareId !== shareId
        : state.screenShareRequestState !== "accepted" ||
          state.screenShareInvite !== invite
    )
      await finish("화면 공유가 취소되었습니다.", false);
  } catch (error) {
    if (
      !finished &&
      shareId === checkedShareId &&
      !(starting && !shareId) &&
      [401, 403, 404, 409, 410].includes(error.status)
    )
      await finish("화면 공유가 종료되었습니다.", false);
  } finally {
    checkingStatus = false;
  }
}
statusTimer = setInterval(() => void checkShareStatus(), 4000);
chrome.runtime.onMessage?.addListener((message) => {
  if (message?.type === "state-updated") void checkShareStatus(true);
});
stopButton.onclick = () => void finish();
window.addEventListener("pagehide", () => {
  void finish();
});
