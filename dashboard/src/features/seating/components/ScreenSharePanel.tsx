import { stunIceServers } from "../utils/stunIceServers";
import { dashboardMutation } from "../../../shared/dashboardEvents";
import { useEffect, useRef, useState } from "react";
import { Maximize2, MonitorUp } from "lucide-react";

export default function ScreenSharePanel({
  seatId,
  sessionId,
  available,
  controlConnected,
  requestState,
}: {
  seatId: string;
  sessionId?: string;
  available: boolean;
  controlConnected: boolean;
  requestState?: string | null;
}) {
  const [frame, setFrame] = useState<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = frame;
  }, [frame]);
  const viewerRef = useRef<HTMLDivElement>(null);
  const [message, setMessage] = useState("");
  const [requesting, setRequesting] = useState(false);
  const [pending, setPending] = useState(false);
  const incomingRequest = requestState === "student_pending";
  const [retryVersion, setRetryVersion] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    // 좌석 변경 시 진행 중인 시그널링 조회와 대기 중인 재시도를 함께 취소한다.
    const signalingController = new AbortController();
    let connection: RTCPeerConnection | null = null;
    let shareId: string | null = null;
    let timer: ReturnType<typeof setTimeout>;
    let offer: RTCSessionDescriptionInit | null = null;
    let connectionId = crypto.randomUUID();
    let trickle = false;
    let localCandidates: RTCIceCandidateInit[] = [];
    let appliedCandidates = 0;
    let sentCandidates = 0;
    let localIceComplete = false;
    let sentIceComplete = false;
    let appliedIceComplete = false;
    let offeredAt = 0;
    let attempts = 0;
    let signalingFailures = 0;
    let lastConfirmedAt = Date.now();
    let idleSignaling = true;
    let disconnectedAt = 0;
    let nextAttemptAt = 0;
    // 연속 실패 후에는 재시도 간격을 늘려 같은 공유 세션도 복구한다.
    let exhausted = false;
    let stopIceGathering: (() => void) | undefined;
    const reset = () => {
      stopIceGathering?.();
      if (connection && shareId) {
        void dashboardMutation("screen-share/signal", {
          seatId,
          sessionId,
          shareId,
          connectionId,
          close: true,
        }).catch(() => {});
      }
      connection?.close();
      connection = null;
      connectionId = crypto.randomUUID();
      offer = null;
      localCandidates = [];
      appliedCandidates = 0;
      sentCandidates = 0;
      localIceComplete = sentIceComplete = appliedIceComplete = false;
      trickle = false;
      disconnectedAt = 0;
      setFrame(null);
    };
    async function poll() {
      try {
        const outgoingCandidates =
          trickle && shareId && offer && localCandidates.length > sentCandidates
            ? localCandidates.slice(sentCandidates)
            : [];
        const outgoingComplete =
          trickle && localIceComplete && !sentIceComplete;
        const result = await dashboardMutation<{
          shareId: string | null;
          answer?: RTCSessionDescriptionInit;
          iceServers?: RTCIceServer[];
          requestState?: string | null;
          viewerRegistered?: boolean;
          trickle?: boolean;
          answerCandidates?: RTCIceCandidateInit[];
          answerIceComplete?: boolean;
        }>(
          "screen-share/signal",
          {
            seatId,
            sessionId,
            connectionId,
            ...((outgoingCandidates.length || outgoingComplete) && offer
              ? {
                  shareId,
                  offerSdp: offer.sdp,
                  candidates: outgoingCandidates,
                  iceComplete: outgoingComplete,
                }
              : {}),
          },
          { signal: signalingController.signal },
        );
        if (cancelled) return;
        if ([401, 403, 404, 409, 410].includes(result.status)) {
          reset();
          shareId = null;
          setMessage("화면 공유 세션을 다시 확인하는 중입니다.");
          return;
        }
        if (result.status !== 200) throw Error("시그널링 연결 실패");
        sentCandidates += outgoingCandidates.length;
        if (outgoingComplete) sentIceComplete = true;
        if (signalingFailures > 0 && !exhausted) {
          setFailed(false);
          setMessage("");
        }
        signalingFailures = 0;
        lastConfirmedAt = Date.now();
        idleSignaling =
          !result.data.shareId &&
          !["pending", "accepted"].includes(result.data.requestState ?? "");
        setPending(
          !result.data.shareId &&
            ["pending", "accepted"].includes(result.data.requestState ?? ""),
        );
        if (!result.data.shareId && result.data.requestState === "expired")
          setMessage("화면 공유 요청이 만료되었습니다.");
        else if (
          !result.data.shareId &&
          result.data.requestState === "cancelled"
        )
          setMessage("화면 공유 요청이 취소되었습니다.");
        else if (
          !result.data.shareId &&
          result.data.requestState === "declined"
        )
          setMessage("화면 공유 요청이 거절되었습니다.");
        else if (!result.data.shareId && result.data.requestState === "pending")
          setMessage("수강생의 응답을 기다리는 중입니다.");
        else if (
          !result.data.shareId &&
          result.data.requestState === "accepted"
        )
          setMessage("수강생이 공유할 화면을 선택하는 중입니다.");
        if (shareId !== result.data.shareId) {
          reset();
          shareId = result.data.shareId;
          attempts = 0;
          exhausted = false;
          nextAttemptAt = 0;
          setFailed(false);
          if (shareId) setMessage("");
        }
        if (connection?.connectionState === "disconnected")
          disconnectedAt ||= Date.now();
        else disconnectedAt = 0;
        const needsConnection =
          !connection ||
          result.data.viewerRegistered === false ||
          connection.connectionState === "failed" ||
          (disconnectedAt > 0 && Date.now() - disconnectedAt > 10000) ||
          (connection.connectionState !== "connected" &&
            connection.connectionState !== "disconnected" &&
            Date.now() - offeredAt > 35000);
        if (exhausted && Date.now() >= nextAttemptAt) {
          exhausted = false;
          attempts = 0;
        }
        if (
          shareId &&
          !exhausted &&
          needsConnection &&
          Date.now() >= nextAttemptAt
        ) {
          if (attempts >= 3) {
            reset();
            exhausted = true;
            nextAttemptAt = Date.now() + 60000;
            setFailed(true);
            console.warn(
              "LCT: WebRTC direct connection failed after 3 attempts",
            );
            setMessage(
              "화면 공유 직접 연결 실패. 수강생과 조교의 네트워크 상태를 확인하세요.",
            );
            return;
          }
          attempts++;
          nextAttemptAt = Date.now() + 1000 * 2 ** attempts;
          reset();
          const peer = new RTCPeerConnection({
            iceServers: stunIceServers(result.data.iceServers),
          });
          connection = peer;
          trickle = result.data.trickle === true;
          if (trickle) {
            peer.onicecandidate = ({ candidate }) => {
              if (cancelled || connection !== peer) return;
              if (!candidate) localIceComplete = true;
              else if (candidate.candidate && localCandidates.length < 32)
                localCandidates.push(candidate.toJSON());
            };
          }
          offeredAt = Date.now();
          peer.addTransceiver("video", { direction: "recvonly" });
          peer.onconnectionstatechange = () => {
            if (
              !cancelled &&
              connection === peer &&
              peer.connectionState === "connected"
            ) {
              attempts = 0;
              disconnectedAt = 0;
              setFailed(false);
              setMessage("");
            }
          };
          peer.ontrack = (event) => {
            if (!cancelled && connection === peer) {
              setFrame(event.streams[0] ?? new MediaStream([event.track]));
              setMessage("");
            }
          };
          await peer.setLocalDescription(await peer.createOffer());
          // 양쪽이 지원하는 경우 SDP를 먼저 보내고 ICE 후보는 다음 조회에서 전달한다.
          if (!trickle)
            await new Promise<void>((resolve) => {
              if (peer.iceGatheringState === "complete") return resolve();
              const done = () => {
                stopIceGathering = undefined;
                clearTimeout(timeout);
                peer.removeEventListener("icegatheringstatechange", check);
                resolve();
              };
              const check = () => {
                if (peer.iceGatheringState === "complete") done();
              };
              const timeout = setTimeout(done, 10000);
              peer.addEventListener("icegatheringstatechange", check);
              stopIceGathering = done;
            });
          if (cancelled || connection !== peer) return;
          offer = peer.localDescription?.toJSON() ?? null;
          const sent = await dashboardMutation(
            "screen-share/signal",
            {
              seatId,
              sessionId,
              shareId,
              connectionId,
              trickle,
              offer,
            },
            { signal: signalingController.signal },
          );
          if (cancelled) return;
          if (sent.status !== 200) throw Error("공유 연결 요청 실패");
        } else if (
          connection &&
          result.data.answer &&
          connection.signalingState === "have-local-offer"
        ) {
          await connection.setRemoteDescription(result.data.answer);
        }
        if (connection?.remoteDescription && trickle) {
          const peer = connection;
          const candidates = result.data.answerCandidates ?? [];
          for (; appliedCandidates < candidates.length; appliedCandidates++) {
            if (cancelled || connection !== peer) return;
            await peer
              .addIceCandidate(candidates[appliedCandidates])
              .catch(() => {});
          }
          if (
            result.data.answerIceComplete &&
            !appliedIceComplete &&
            !cancelled &&
            connection === peer
          ) {
            await peer.addIceCandidate(null).catch(() => {});
            appliedIceComplete = true;
          }
        }
      } catch {
        if (!cancelled) {
          signalingFailures++;
          // 제어 채널 단절은 잠시 허용하되 인증 상태를 장시간 확인할 수 없으면 종료한다.
          if (
            Date.now() - lastConfirmedAt >= 30000 ||
            (connection?.connectionState !== "connected" &&
              connection?.connectionState !== "disconnected")
          )
            reset();
          if (!exhausted) setMessage("화면 공유 연결을 복구하는 중입니다.");
        }
      } finally {
        if (!cancelled)
          timer = setTimeout(
            poll,
            signalingFailures
              ? Math.min(1000 * 2 ** Math.min(signalingFailures, 4), 10000) *
                  (0.75 + Math.random() * 0.25)
              : exhausted
                ? 10000
                : idleSignaling
                  ? 3000
                  : connection?.connectionState === "connected"
                    ? 2000
                    : 1000,
          );
      }
    }
    void poll();
    return () => {
      cancelled = true;
      signalingController.abort();
      clearTimeout(timer);
      reset();
    };
  }, [seatId, sessionId, available, retryVersion]);
  async function requestShare(reject = false) {
    if (!controlConnected) return;
    setRequesting(true);
    try {
      const response = await dashboardMutation("screen-share/request", {
        seatId,
        sessionId,
        cancel: reject || (!incomingRequest && pending),
        accept: incomingRequest && !reject,
      });
      if (response.status < 200 || response.status >= 300)
        throw Error(response.data.error || "공유 요청 실패");
      setMessage(
        incomingRequest
          ? reject
            ? "수강생의 요청을 거절했습니다."
            : "요청을 수락했습니다. 수강생이 화면을 선택하면 표시됩니다."
          : pending
            ? "화면 공유 요청을 취소했습니다."
            : "요청을 보냈습니다. 수강생이 화면을 선택하면 표시됩니다.",
      );
      setPending(!reject && (incomingRequest || !pending));
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "공유 요청 실패. 연결 상태를 확인하세요.",
      );
    } finally {
      setRequesting(false);
    }
  }
  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement === viewerRef.current)
        await document.exitFullscreen();
      else if (viewerRef.current) await viewerRef.current.requestFullscreen();
    } catch {
      setMessage("전체 화면을 사용할 수 없습니다.");
    }
  }
  return (
    <section className="lct-online-share">
      <div className="lct-section-heading">
        <h3>
          <MonitorUp size={18} /> 화면 공유
        </h3>
        <span className={`lct-share-state ${frame ? "live" : ""}`}>
          <i aria-hidden="true" />
          {!available ? "HTTPS 필요" : frame ? "공유 중" : "공유 대기"}
        </span>
      </div>
      {available && frame ? (
        <div ref={viewerRef} className="lct-share-viewer">
          <div className="lct-share-toolbar">
            <span>실시간 공유 화면</span>
            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              title="전체 화면"
              aria-label="전체 화면"
            >
              <Maximize2 size={16} aria-hidden="true" /> 전체 화면
            </button>
          </div>
          <div className="lct-share-viewport">
            <video
              ref={videoRef}
              className="lct-share-frame"
              autoPlay
              muted
              playsInline
              aria-label="온라인 수강생이 공유 중인 실습 화면"
            />
          </div>
        </div>
      ) : (
        <div className="lct-online-empty">
          <MonitorUp size={30} aria-hidden="true" />
          <strong>
            {incomingRequest
              ? "수강생의 화면 공유 요청"
              : available
                ? "공유 중인 화면이 없습니다"
                : "HTTPS 연결 필요"}
          </strong>
          <span>
            {incomingRequest
              ? "요청을 수락하면 수강생이 공유할 화면을 선택할 수 있습니다."
              : available
                ? "수강생이 요청을 수락하고 화면을 선택하면 표시됩니다."
                : "HTTPS 서버 주소로 다시 연결해 주세요."}
          </span>
          {available && (
            <button
              type="button"
              className="lct-share-request"
              onClick={() => void requestShare()}
              disabled={requesting || !controlConnected}
            >
              {requesting
                ? "처리 중"
                : incomingRequest
                  ? "요청 수락"
                  : pending
                    ? "요청 취소"
                    : "화면 공유 요청"}
            </button>
          )}
          {available && incomingRequest && (
            <button
              type="button"
              className="lct-share-request"
              onClick={() => void requestShare(true)}
              disabled={requesting || !controlConnected}
            >
              요청 거절
            </button>
          )}
        </div>
      )}
      {failed && controlConnected && (
        <button
          type="button"
          onClick={() => {
            setFailed(false);
            setRetryVersion((value) => value + 1);
          }}
        >
          연결 다시 시도
        </button>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
