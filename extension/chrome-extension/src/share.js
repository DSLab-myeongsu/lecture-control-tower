const element = (id) => document.getElementById(id);
const invite = location.hash.slice(1);
const preview = element("preview");
const selectButton = element("select");
const startButton = element("start");
const stopButton = element("stop");
const peers = new Map();
let stream;
let shareId;
let finished = false;
let selecting = false;
let starting = false;
let startRequest;

function status(message) {
  element("status").textContent = message;
}
async function call(action, body = {}) {
  const response = await chrome.runtime.sendMessage({
    type: "share-control",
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
function releaseCapture() {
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
async function finish(message = "화면 공유가 종료되었습니다.") {
  if (finished) return;
  finished = true;
  releaseCapture();
  selectButton.hidden = startButton.hidden = stopButton.hidden = true;
  status(message);
  // 시작 응답이 늦게 도착하더라도 등록된 공유를 종료한다.
  if (startRequest) await startRequest.catch(() => {});
  await call(shareId ? "stop" : "cancel").catch(() => {});
}
selectButton.onclick = async () => {
  if (selecting || starting || finished) return;
  selecting = true;
  selectButton.disabled = startButton.disabled = true;
  try {
    const selected = await navigator.mediaDevices.getDisplayMedia({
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
    stream.getVideoTracks()[0].onended = () => void finish();
    preview.srcObject = stream;
    preview.hidden = false;
    startButton.hidden = false;
    status("선택한 화면을 확인한 후 공유를 시작하세요.");
  } catch (error) {
    if (!finished) status(error.message);
  } finally {
    selecting = false;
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
  while (!finished) {
    try {
      const { viewers } = await call("signal");
      if (finished) return;
      for (const [id, peer] of peers) {
        if (!viewers.some((viewer) => viewer.viewerId === id)) {
          peer.connection.close();
          peers.delete(id);
        }
      }
      await Promise.all(
        viewers.map(async (viewer) => {
          let peer = peers.get(viewer.viewerId);
          if (peer?.offerSdp !== viewer.offer.sdp) {
            peer?.connection.close();
            const connection = new RTCPeerConnection({ iceServers });
            peer = { connection, offerSdp: viewer.offer.sdp };
            peers.set(viewer.viewerId, peer);
            try {
              await connection.setRemoteDescription(viewer.offer);
              if (finished) return;
              for (const track of stream.getTracks())
                connection.addTrack(track, stream);
              await connection.setLocalDescription(
                await connection.createAnswer(),
              );
              await gatherIce(connection);
              peer.answer = connection.localDescription?.toJSON();
            } catch {
              connection.close();
              peers.delete(viewer.viewerId);
              return;
            }
          }
          if (!finished && !viewer.answered && peer.answer)
            await call("signal", {
              answers: [
                {
                  viewerId: viewer.viewerId,
                  offerSdp: peer.offerSdp,
                  answer: peer.answer,
                },
              ],
            });
        }),
      );
      if (finished) return;
      failureSince = null;
      status(
        [...peers.values()].some(
          ({ connection }) => connection.connectionState === "connected",
        )
          ? "화면 공유 중"
          : "조교의 화면 연결을 기다리는 중입니다.",
      );
    } catch (error) {
      failureSince ??= Date.now();
      if (
        [401, 403, 404, 409, 410].includes(error.status) ||
        Date.now() - failureSince >= 30000
      )
        throw error;
      status("화면 공유 연결을 복구하는 중입니다.");
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
startButton.onclick = async () => {
  if (starting || selecting || finished || !stream) return;
  starting = true;
  selectButton.disabled = startButton.disabled = true;
  try {
    startRequest = call("start").then((result) => {
      shareId = result.shareId;
      return result;
    });
    const { iceServers } = await startRequest;
    if (finished) return;
    // 기존 정책과 동일하게 서버에서 제공한 STUN만 허용한다.
    const urls = (iceServers ?? [])
      .flatMap(({ urls }) => (Array.isArray(urls) ? urls : [urls]))
      .filter((url) => typeof url === "string" && /^stuns?:[^\s]+$/i.test(url));
    if (!urls.length) throw Error("STUN 서버 설정을 확인하세요.");
    selectButton.hidden = startButton.hidden = true;
    stopButton.textContent = "공유 중단";
    await transmit([{ urls }]);
  } catch (error) {
    await finish(error.message);
  } finally {
    starting = false;
  }
};
stopButton.onclick = () => void finish();
window.addEventListener("pagehide", () => {
  void finish();
});
