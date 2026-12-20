import { dashboardMutation } from "../../../shared/dashboardEvents";
import { useEffect, useRef, useState } from "react";
import { Maximize2, MonitorUp } from "lucide-react";

export default function ScreenSharePanel({
  seatId,
  sessionId,
  available,
}: {
  seatId: string;
  sessionId?: string;
  available: boolean;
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
  const [retryVersion, setRetryVersion] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    let connection: RTCPeerConnection | null = null;
    let shareId: string | null = null;
    let timer: ReturnType<typeof setTimeout>;
    let offer: RTCSessionDescriptionInit | null = null;
    let offeredAt = 0;
    let attempts = 0;
    let signalingFailures = 0;
    let disconnectedAt = 0;
    let nextAttemptAt = 0;
    // 연결 실패 후에는 느린 상태 조회만 유지하여 새 공유 세션을 감지한다.
    let exhausted = false;
    let stopIceGathering: (() => void) | undefined;
    const reset = () => {
      stopIceGathering?.();
      connection?.close();
      connection = null;
      offer = null;
      disconnectedAt = 0;
      setFrame(null);
    };
    async function poll() {
      try {
        const result = await dashboardMutation<{
          shareId: string | null;
          answer?: RTCSessionDescriptionInit;
          iceServers?: RTCIceServer[];
          requestState?: string | null;
          viewerRegistered?: boolean;
        }>("screen-share/signal", { seatId, sessionId });
        if (cancelled) return;
        if (result.status !== 200) throw Error("시그널링 연결 실패");
        if (signalingFailures > 0 && !exhausted) {
          setFailed(false);
          setMessage("");
        }
        signalingFailures = 0;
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
          setMessage("수강생이 화면 공유 요청을 거절했습니다.");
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
        if (
          shareId &&
          !exhausted &&
          needsConnection &&
          Date.now() >= nextAttemptAt
        ) {
          if (attempts >= 3) {
            reset();
            exhausted = true;
            setFailed(true);
            setMessage(
              "화면 공유 연결 실패. 네트워크 또는 TURN 설정을 확인하세요.",
            );
            return;
          }
          attempts++;
          nextAttemptAt = Date.now() + 1000 * 2 ** attempts;
          reset();
          const peer = new RTCPeerConnection({
            iceServers: result.data.iceServers ?? [
              { urls: "stun:stun.l.google.com:19302" },
            ],
          });
          connection = peer;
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
          const sent = await dashboardMutation("screen-share/signal", {
            seatId,
            sessionId,
            shareId,
            offer,
          });
          if (cancelled) return;
          if (sent.status !== 200) throw Error("공유 연결 요청 실패");
        } else if (
          connection &&
          result.data.answer &&
          connection.signalingState === "have-local-offer"
        ) {
          await connection.setRemoteDescription(result.data.answer);
        }
      } catch {
        if (!cancelled) {
          signalingFailures++;
          // HTTP 장애만으로 정상적인 P2P 영상 연결을 종료하지 않는다.
          if (
            connection?.connectionState !== "connected" &&
            connection?.connectionState !== "disconnected"
          )
            reset();
          if (!exhausted) setMessage("화면 공유 연결을 복구하는 중입니다.");
        }
      } finally {
        if (!cancelled)
          timer = setTimeout(
            poll,
            signalingFailures
              ? Math.min(1000 * 2 ** Math.min(signalingFailures, 4), 10000)
              : exhausted
                ? 10000
                : 1000,
          );
      }
    }
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      reset();
      void dashboardMutation("screen-share/signal", {
        seatId,
        sessionId,
        shareId,
        close: true,
      }).catch(() => {});
    };
  }, [seatId, sessionId, available, retryVersion]);
  async function requestShare() {
    setRequesting(true);
    try {
      const response = await dashboardMutation("screen-share/request", {
        seatId,
        sessionId,
        cancel: pending,
      });
      if (response.status < 200 || response.status >= 300)
        throw Error(response.data.error || "공유 요청 실패");
      setMessage(
        pending
          ? "화면 공유 요청을 취소했습니다."
          : "요청을 보냈습니다. 수강생이 화면을 선택하면 표시됩니다.",
      );
      setPending(!pending);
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
            {available ? "공유 중인 화면이 없습니다" : "HTTPS 연결 필요"}
          </strong>
          <span>
            {available
              ? "수강생이 요청을 수락하고 화면을 선택하면 표시됩니다."
              : "HTTPS 서버 주소로 다시 연결해 주세요."}
          </span>
          {available && (
            <button
              type="button"
              className="lct-share-request"
              onClick={requestShare}
              disabled={requesting}
            >
              {requesting
                ? "처리 중"
                : pending
                  ? "요청 취소"
                  : "화면 공유 요청"}
            </button>
          )}
        </div>
      )}
      {failed && (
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
