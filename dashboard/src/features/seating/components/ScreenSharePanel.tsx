import { createScreenPlaybackHealth } from "../utils/screenPlaybackHealth";
import { stunIceServers } from "../utils/stunIceServers";
import {
  decodeScreenFrameResponse,
  retryInterval,
} from "../../../shared/remoteDashboardTransport";
import {
  createRandomId,
  dashboardEvents,
  dashboardMutation,
  subscribeScreen,
} from "../../../shared/dashboardEvents";
import { useEffect, useRef, useState } from "react";
import { Maximize2, MonitorUp } from "lucide-react";

export default function ScreenSharePanel({
  seatId,
  sessionId,
  available,
  controlConnected,
  requestState,
  operationId,
}: {
  seatId: string;
  sessionId?: string;
  available: boolean;
  controlConnected: boolean;
  requestState?: string | null;
  operationId?: string | null;
}) {
  const [incomingStream, setIncomingStream] = useState<MediaStream | null>(
    null,
  );
  const [frame, setFrame] = useState(false);
  const [relayFrame, setRelayFrame] = useState<string | null>(null);
  const [relayMode, setRelayMode] = useState(false);
  const requestShareControllerRef = useRef<AbortController | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = incomingStream;
    if (incomingStream) void video.play().catch(() => {});
    return () => {
      if (video.srcObject === incomingStream) video.srcObject = null;
    };
  }, [incomingStream]);
  const viewerRef = useRef<HTMLDivElement>(null);
  const [message, setMessage] = useState("");
  const [requesting, setRequesting] = useState(false);
  const incomingRequest = requestState === "student_pending";
  const [retryVersion, setRetryVersion] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!available || !controlConnected) return;
    let cancelled = false;
    // 좌석 변경 시 진행 중인 시그널링 조회와 대기 중인 재시도를 함께 취소한다.
    const signalingController = new AbortController();
    let connection: RTCPeerConnection | null = null;
    let peerStream: MediaStream | null = null;
    const playbackHealth = createScreenPlaybackHealth();
    let directPlaying = false;
    let lastDirectFrameAt = 0;
    let shareId: string | null = null;
    let timer: ReturnType<typeof setTimeout>;
    let offer: RTCSessionDescriptionInit | null = null;
    let connectionId = createRandomId();
    let trickle = false;
    let localCandidates: RTCIceCandidateInit[] = [];
    let appliedCandidates = 0;
    let sentCandidates = 0;
    let localIceComplete = false;
    let sentIceComplete = false;
    let appliedIceComplete = false;
    let offeredAt = 0;
    let attempts = 0;
    let relayRetryBackoffLevel = 0;
    let signalingFailures = 0;
    let lastConfirmedAt = Date.now();
    let idleSignaling = true;
    let disconnectedAt = 0;
    let nextAttemptAt = 0;
    // 연속 실패 후에는 재시도 간격을 늘려 같은 공유 세션도 복구한다.
    let exhausted = false;
    let relayWanted = false;
    let relayVersion = "";
    let relayTimer: ReturnType<typeof setTimeout> | undefined;
    let relaySubscribed = false;
    let relayPolling = false;
    let relayPollUntil = 0;
    let relaySubscribedAt = 0;
    let lastRelayFrameAt = 0;
    let relayObjectUrl: string | null = null;
    let stopIceGathering: (() => void) | undefined;
    const updateRelayFrame = (nextUrl: string | null, isObjectUrl = false) => {
      const previousObjectUrl = relayObjectUrl;
      relayObjectUrl = isObjectUrl ? nextUrl : null;
      setRelayFrame(nextUrl);
      lastRelayFrameAt = nextUrl ? Date.now() : 0;
      if (previousObjectUrl && previousObjectUrl !== relayObjectUrl) {
        URL.revokeObjectURL(previousObjectUrl);
      }
    };
    const onRelayFrame = (payload: unknown) => {
      if (cancelled || !relayWanted) return;
      const data = payload as {
        version?: string;
        seatId?: string;
        frame?: string | null;
        frameBlob?: Blob | null;
      } | null;
      if (
        !data ||
        data.seatId !== seatId ||
        (data.version !== "none" && !data.version?.startsWith(`${shareId}:`))
      )
        return;
      if (data.version) relayVersion = data.version;
      if (data?.frameBlob instanceof Blob) {
        updateRelayFrame(URL.createObjectURL(data.frameBlob), true);
      } else {
        updateRelayFrame(
          data?.frame ? `data:image/jpeg;base64,${data.frame}` : null,
        );
      }
    };
    const onRelayDisconnect = () => {
      if (!relaySubscribed) return;
      dashboardEvents.off("screen:frame", onRelayFrame);
      dashboardEvents.off("disconnect", onRelayDisconnect);
      dashboardEvents.off("screen:disconnect", onRelayDisconnect);
      relaySubscribed = false;
      subscribeScreen(null);
      // 프레임 조회 실패는 소켓 연결 여부와 별도로 HTTP에서 복구한다.
      relayPollUntil = Date.now() + 5000;
      if (!cancelled && relayWanted && shareId) startRelayPoll();
    };
    const stopRelayPoll = () => {
      if (relayTimer) {
        clearTimeout(relayTimer);
        relayTimer = undefined;
      }
      if (relaySubscribed) {
        dashboardEvents.off("screen:frame", onRelayFrame);
        dashboardEvents.off("disconnect", onRelayDisconnect);
        dashboardEvents.off("screen:disconnect", onRelayDisconnect);
        subscribeScreen(null);
        relaySubscribed = false;
      }
      relayVersion = "";
      relayPollUntil = 0;
      updateRelayFrame(null);
      setRelayMode(false);
    };
    const subscribeRelay = () => {
      relaySubscribed = true;
      relaySubscribedAt = Date.now();
      dashboardEvents.on("screen:frame", onRelayFrame);
      dashboardEvents.on("disconnect", onRelayDisconnect);
      dashboardEvents.on("screen:disconnect", onRelayDisconnect);
      subscribeScreen(seatId);
    };
    const startRelayPoll = () => {
      if (
        relayTimer ||
        relayPolling ||
        relaySubscribed ||
        cancelled ||
        !shareId
      )
        return;
      const activeShareId = shareId;
      setRelayMode(true);
      // WebSocket 연결 시에는 서버 푸시 알림(screen:frame-available) 기반으로만 프레임을 조회한다.
      if (dashboardEvents.socketConnected && Date.now() >= relayPollUntil) {
        subscribeRelay();
        return;
      }
      let pollFailures = 0;
      const tick = async () => {
        relayTimer = undefined;
        let succeeded = false;
        if (cancelled || !relayWanted || shareId !== activeShareId) return;
        if (dashboardEvents.socketConnected && Date.now() >= relayPollUntil) {
          subscribeRelay();
          return;
        }
        relayPolling = true;
        try {
          const params = new URLSearchParams({ seatId });
          if (relayVersion) params.set("version", relayVersion);
          const response = await fetch(
            `/api/dashboard/screen-frame?${params.toString()}`,
            {
              headers: { Accept: "image/jpeg, application/json" },
              signal: AbortSignal.any([
                signalingController.signal,
                AbortSignal.timeout(5000),
              ]),
              cache: "no-store",
              redirect: "error",
            },
          );
          if (cancelled || !relayWanted || shareId !== activeShareId) return;
          if (response.status === 200) {
            succeeded = true;
            const decoded = await decodeScreenFrameResponse(
              seatId,
              response,
              signalingController.signal,
            );
            if (
              !decoded ||
              cancelled ||
              !relayWanted ||
              shareId !== activeShareId
            )
              return;
            if (
              decoded.version !== "none" &&
              !decoded.version.startsWith(`${activeShareId}:`)
            )
              return;
            if (decoded.version) relayVersion = decoded.version;
            if (decoded.frameBlob) {
              updateRelayFrame(URL.createObjectURL(decoded.frameBlob), true);
            } else {
              updateRelayFrame(
                decoded.frame
                  ? `data:image/jpeg;base64,${decoded.frame}`
                  : null,
              );
            }
          } else if (response.status === 204) {
            succeeded = true;
          }
        } catch {
          // 다음 주기에 지수 백오프로 다시 조회한다.
        } finally {
          relayPolling = false;
          pollFailures = succeeded ? 0 : Math.min(pollFailures + 1, 3);
          const nextDelayMs = succeeded ? 500 : 500 * 2 ** pollFailures;
          if (
            !cancelled &&
            relayWanted &&
            !relaySubscribed &&
            shareId === activeShareId
          ) {
            relayTimer = setTimeout(() => void tick(), nextDelayMs);
          } else if (!cancelled && relayWanted && shareId !== activeShareId) {
            startRelayPoll();
          }
        }
      };
      void tick();
    };
    // P2P 재협상과 별도로 중계 시청권을 유지해 연결 ID 교체의 영향을 받지 않는다.
    let relayConnectionId: string | null = null;
    let relayRenewedAt = 0;
    const closeViewer = (id: string, activeShareId: string) => {
      void dashboardMutation("screen-share/signal", {
        seatId,
        sessionId,
        shareId: activeShareId,
        connectionId: id,
        close: true,
      }).catch(() => {});
    };
    const releaseRelay = () => {
      relayWanted = false;
      if (relayConnectionId && shareId) closeViewer(relayConnectionId, shareId);
      relayConnectionId = null;
      relayRenewedAt = 0;
      stopRelayPoll();
    };
    const ensureRelay = async () => {
      if (cancelled || !shareId) return;
      relayWanted = true;
      // 소켓이 살아 있어도 프레임 알림이 장시간 없다면 HTTP 조회로 복구한다.
      if (
        relaySubscribed &&
        Date.now() - Math.max(relaySubscribedAt, lastRelayFrameAt) >= 15000
      )
        onRelayDisconnect();
      if (lastRelayFrameAt && Date.now() - lastRelayFrameAt >= 20000)
        updateRelayFrame(null);
      startRelayPoll();
      if (relayConnectionId && Date.now() - relayRenewedAt < 8000) return;
      const activeShareId = shareId;
      const id = (relayConnectionId ??= createRandomId());
      try {
        const response = await dashboardMutation(
          "screen-share/signal",
          {
            seatId,
            sessionId,
            shareId: activeShareId,
            connectionId: id,
            relayRequested: true,
          },
          { signal: signalingController.signal },
        );
        if (cancelled || relayConnectionId !== id || shareId !== activeShareId)
          return;
        if (response.status === 200) relayRenewedAt = Date.now();
        else if (response.status === 409) relayConnectionId = null;
      } catch {
        // 다음 시그널링 주기에 중계 요청을 갱신한다.
      }
    };
    const reset = () => {
      stopIceGathering?.();
      if (shareId && connection) closeViewer(connectionId, shareId);
      connection?.close();
      connection = null;
      peerStream = null;
      playbackHealth.reset();
      directPlaying = false;
      lastDirectFrameAt = 0;
      connectionId = createRandomId();
      offer = null;
      localCandidates = [];
      appliedCandidates = 0;
      sentCandidates = 0;
      localIceComplete = sentIceComplete = appliedIceComplete = false;
      trickle = false;
      disconnectedAt = 0;
      setIncomingStream(null);
      setFrame(false);
    };
    async function poll() {
      try {
        if (shareId) {
          const playing =
            connection?.connectionState === "connected" &&
            playbackHealth.check(videoRef.current, peerStream);
          if (playing) {
            lastDirectFrameAt = Date.now();
            if (!directPlaying) {
              directPlaying = true;
              setFrame(true);
              attempts = 0;
              relayRetryBackoffLevel = 0;
              releaseRelay();
              setFailed(false);
              setMessage("");
            }
          } else {
            if (directPlaying) {
              directPlaying = false;
              setFrame(false);
            }
            await ensureRelay();
          }
          if (cancelled) return;
        }
        const outgoingCandidates =
          trickle && shareId && offer && localCandidates.length > sentCandidates
            ? localCandidates.slice(sentCandidates)
            : [];
        const outgoingComplete =
          trickle &&
          Boolean(shareId && offer) &&
          localIceComplete &&
          !sentIceComplete;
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
          releaseRelay();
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
          !["student_pending", "accepted"].includes(
            result.data.requestState ?? "",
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
        else if (
          !result.data.shareId &&
          result.data.requestState === "accepted"
        )
          setMessage("수강생이 공유할 화면을 선택하는 중입니다.");
        if (shareId !== result.data.shareId) {
          releaseRelay();
          reset();
          shareId = result.data.shareId;
          attempts = 0;
          relayRetryBackoffLevel = 0;
          exhausted = false;
          nextAttemptAt = 0;
          setFailed(false);
          if (shareId) {
            setMessage("");
            await ensureRelay();
            if (cancelled) return;
          }
        }
        if (connection?.connectionState === "disconnected")
          disconnectedAt ||= Date.now();
        else disconnectedAt = 0;
        const needsConnection =
          !connection ||
          result.data.viewerRegistered === false ||
          connection.connectionState === "failed" ||
          (connection.connectionState === "connected" &&
            !directPlaying &&
            Date.now() - (lastDirectFrameAt || offeredAt) > 15000) ||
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
            const retryDelayMs = Math.min(
              60000 * 2 ** relayRetryBackoffLevel,
              300000,
            );
            relayRetryBackoffLevel = Math.min(relayRetryBackoffLevel + 1, 4);
            nextAttemptAt = Date.now() + retryDelayMs;
            await ensureRelay();
            if (cancelled) return;
            setFailed(true);
            setMessage(
              "직접 연결 실패로 서버 중계 모드(P2P 대체)로 전환합니다.",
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
          peer.ontrack = (event) => {
            if (!cancelled && connection === peer) {
              peerStream = event.streams[0] ?? new MediaStream([event.track]);
              playbackHealth.reset();
              setIncomingStream(peerStream);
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
      } catch (error) {
        if (!cancelled) {
          signalingFailures++;
          // 제어 채널 단절은 잠시 허용하되 인증 상태를 장시간 확인할 수 없으면 종료한다.
          if (Date.now() - lastConfirmedAt >= 30000) {
            releaseRelay();
            reset();
            shareId = null;
          } else if (
            connection &&
            connection.connectionState !== "connected" &&
            connection.connectionState !== "disconnected"
          ) {
            reset();
          }
          const stunError =
            error instanceof Error && error.message.includes("STUN")
              ? error.message
              : null;
          if (!exhausted)
            setMessage(stunError ?? "화면 공유 연결을 복구하는 중입니다.");
        }
      } finally {
        if (!cancelled)
          timer = setTimeout(
            poll,
            signalingFailures
              ? retryInterval(
                  1000,
                  Math.min(signalingFailures, 4),
                  Math.random,
                  10000,
                )
              : exhausted
                ? 5000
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
      requestShareControllerRef.current?.abort();
      requestShareControllerRef.current = null;
      clearTimeout(timer);
      releaseRelay();
      reset();
      setFailed(false);
      setMessage("");
    };
  }, [seatId, sessionId, available, controlConnected, retryVersion]);
  const stoppable = Boolean(
    operationId && ["accepted", "active"].includes(requestState ?? ""),
  );
  async function requestShare(reject = false, stop = false) {
    if (
      !controlConnected ||
      requesting ||
      (stop ? !stoppable : !incomingRequest)
    )
      return;
    requestShareControllerRef.current?.abort();
    const controller = new AbortController();
    requestShareControllerRef.current = controller;
    setRequesting(true);
    try {
      const response = await dashboardMutation(
        "screen-share/request",
        {
          seatId,
          sessionId,
          cancel: reject,
          accept: !reject && !stop,
          stop,
          operationId,
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (response.status < 200 || response.status >= 300)
        throw Error(response.data.error || "공유 요청 실패");
      setMessage(
        stop
          ? "화면 공유를 취소했습니다."
          : reject
            ? "수강생의 요청을 거절했습니다."
            : "요청을 수락했습니다. 수강생이 화면을 선택하면 표시됩니다.",
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      setMessage(
        error instanceof Error
          ? error.message
          : "공유 요청 실패. 연결 상태를 확인하세요.",
      );
    } finally {
      if (requestShareControllerRef.current === controller) {
        requestShareControllerRef.current = null;
      }
      if (!controller.signal.aborted) {
        setRequesting(false);
      }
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
        <span
          className={`lct-share-state ${frame || relayFrame ? "live" : ""}`}
        >
          <i aria-hidden="true" />
          {!available
            ? "HTTPS 필요"
            : frame
              ? "공유 중"
              : relayFrame
                ? "중계 중"
                : relayMode
                  ? "중계 대기"
                  : "공유 대기"}
        </span>
      </div>
      {available && (incomingStream || relayFrame) ? (
        <div ref={viewerRef} className="lct-share-viewer">
          <div className="lct-share-toolbar">
            <span>
              {frame
                ? "실시간 공유 화면"
                : relayFrame
                  ? "실시간 공유 화면 (서버 중계 모드)"
                  : "화면 연결 중"}
            </span>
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
              style={{ opacity: frame ? 1 : 0 }}
              autoPlay
              muted
              playsInline
              aria-hidden={!frame}
              aria-label="온라인 수강생이 공유 중인 실습 화면"
            />
            {!frame && relayFrame && (
              <img
                src={relayFrame}
                className="lct-share-frame"
                alt="온라인 수강생이 공유 중인 실습 화면 (서버 중계)"
              />
            )}
            {!frame && !relayFrame && (
              <span className="lct-share-waiting" role="status">
                화면 영상 수신 대기 중입니다.
              </span>
            )}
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
                ? "수강생이 플로팅 UI에서 화면 공유를 요청하면 표시됩니다."
                : "HTTPS 서버 주소로 다시 연결해 주세요."}
          </span>
          {available && incomingRequest && (
            <div className="lct-share-request-actions">
              <button
                type="button"
                className="lct-share-request"
                onClick={() => void requestShare()}
                disabled={requesting || !controlConnected}
              >
                {requesting ? "처리 중" : "요청 수락"}
              </button>
              <button
                type="button"
                className="lct-share-request secondary"
                onClick={() => void requestShare(true)}
                disabled={requesting || !controlConnected}
              >
                요청 거절
              </button>
            </div>
          )}
        </div>
      )}
      {stoppable && (
        <button
          type="button"
          className="lct-share-request secondary"
          disabled={requesting || !controlConnected}
          onClick={() => void requestShare(false, true)}
        >
          {requestState === "active" ? "화면 공유 중단" : "화면 공유 취소"}
        </button>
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
