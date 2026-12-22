import { StudentAttachment } from "../../../shared/components/StudentAttachment";
import { HelpCaptureStatus } from "../../../shared/components/HelpCaptureStatus";
import { Monitor, ArrowUpLeft, History, Unplug } from "lucide-react";
import { useState } from "react";
import { dashboardMutation } from "../../../shared/dashboardEvents";
import type { ConnectionStatus } from "../../../shared/hooks/useLiveDashboard";
import type {
  HelpRequest,
  Seat,
  StudentStatus,
} from "../../../shared/types/dashboard";
import StudentWorkPanel from "../../studentWork/components/StudentWorkPanel";
import ScreenSharePanel from "./ScreenSharePanel";
import HelpRequestActions from "../../helpRequests/components/HelpRequestActions";

interface SeatDetailPanelProps {
  seat?: Seat;
  studentStatus?: StudentStatus;
  viewingEnabled: boolean;
  helpRequest?: HelpRequest;
  selectedCall?: { snapshotId?: string };
  connectionStatus: ConnectionStatus;
  serverRunId?: string;
  onOpenHelpRequests: (seat: Seat) => void;
  onClose: () => void;
}

export default function SeatDetailPanel({
  seat,
  studentStatus,
  viewingEnabled,
  helpRequest,
  selectedCall,
  connectionStatus,
  serverRunId,
  onOpenHelpRequests,
  onClose,
}: SeatDetailPanelProps) {
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState("");
  if (!seat) return null;
  const editorWorkReady =
    studentStatus?.editorWorkReady ?? Boolean(studentStatus?.telemetrySummary);
  const canDisconnect =
    connectionStatus === "connected" &&
    Boolean(
      serverRunId &&
      studentStatus?.sessionId &&
      (studentStatus.isConnected || studentStatus.isRecovering),
    );
  async function forceDisconnect() {
    if (
      !seat ||
      !canDisconnect ||
      disconnecting ||
      !window.confirm(
        `${seat.label} 좌석의 연결을 해제하시겠습니까? 기존 수강생은 직접 다시 연결해야 합니다.`,
      )
    )
      return;
    setDisconnecting(true);
    setDisconnectError("");
    try {
      // 좌석 재사용 경쟁을 방지하기 위해 현재 세션 식별자까지 검증하도록 요청한다.
      const response = await dashboardMutation("student-disconnect", {
        seatId: seat.id,
        sessionId: studentStatus?.sessionId,
        runId: serverRunId,
      });
      if (response.status !== 200)
        throw Error(response.data.error ?? "연결 해제 실패");
    } catch (error) {
      setDisconnectError(
        error instanceof Error ? error.message : "연결 해제 실패",
      );
    } finally {
      setDisconnecting(false);
    }
  }
  const isOnline = seat.id.startsWith("online-");
  return (
    <aside className="lct-card lct-detail">
      <div className="lct-section-heading">
        <h3>
          <Monitor size={18} /> {seat.label} 좌석 상세 정보
        </h3>
        <button
          type="button"
          aria-label="상세 정보 닫고 좌석 배치도로 돌아가기"
          onClick={onClose}
        >
          <ArrowUpLeft size={17} /> 배치도로 돌아가기
        </button>
      </div>
      <dl>
        <div>
          <dt>좌석 번호</dt>
          <dd>{seat.label}</dd>
        </div>
        <div>
          <dt>연결 상태</dt>
          <dd
            className={
              connectionStatus === "connected" && studentStatus?.isConnected
                ? "lct-student-connected"
                : ""
            }
          >
            {connectionStatus !== "connected"
              ? "확인 불가"
              : studentStatus?.isConnected
                ? "접속 중"
                : studentStatus?.isRecovering
                  ? "재접속 대기"
                  : "미접속"}
          </dd>
        </div>
        {!isOnline && (
          <div>
            <dt>조교 호출</dt>
            <dd>
              {helpRequest ? (
                <span className={`lct-request-status ${helpRequest.status}`}>
                  {helpRequest.status === "in_progress"
                    ? "지원 중"
                    : "지원 대기"}
                </span>
              ) : (
                "없음"
              )}
            </dd>
          </div>
        )}
        <div>
          <dt>현재 오류 상태</dt>
          <dd>
            {connectionStatus !== "connected" || !studentStatus?.isConnected
              ? "확인 불가"
              : !studentStatus.telemetrySummary
                ? "미수집"
                : [
                    studentStatus.telemetrySummary.counts.errors > 0
                      ? `진단 오류 ${studentStatus.telemetrySummary.counts.errors}건`
                      : "",
                    studentStatus.telemetrySummary.runtimeError
                      ? "실행 오류 발생"
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" · ") || "감지된 오류 없음"}
          </dd>
        </div>
      </dl>
      {studentStatus?.floating && (
        <p className="floating-link">
          실습 도우미 ·{" "}
          {studentStatus.editorConnected
            ? editorWorkReady
              ? "VS Code 연결됨"
              : "VS Code 연결됨 · 실습 자료 대기"
            : "플로팅 사용 중"}
        </p>
      )}
      {helpRequest && (
        <HelpCaptureStatus student={studentStatus} requestId={helpRequest.id} />
      )}
      {helpRequest?.attached && <StudentAttachment id={helpRequest.id} />}
      {!isOnline && helpRequest && (
        <HelpRequestActions
          key={helpRequest.id}
          request={helpRequest}
          runId={serverRunId}
          disabled={connectionStatus !== "connected"}
          canStart={Boolean(studentStatus?.isConnected)}
        />
      )}
      {(!isOnline || canDisconnect) && (
        <div
          className={`lct-actions lct-seat-detail-actions${helpRequest ? " lct-seat-history-actions" : ""}`}
        >
          {!isOnline && (
            <button type="button" onClick={() => onOpenHelpRequests(seat)}>
              <History size={16} aria-hidden="true" />
              {seat.label} 좌석 조교 호출 이력
            </button>
          )}
          {canDisconnect && (
            <button
              type="button"
              className="danger lct-seat-disconnect"
              disabled={disconnecting}
              onClick={() => void forceDisconnect()}
            >
              <Unplug size={16} />
              {disconnecting ? "연결 해제 중" : "연결 해제"}
            </button>
          )}
        </div>
      )}
      {disconnectError && (
        <p role="alert" className="lct-layout-error">
          {disconnectError}
        </p>
      )}
      {viewingEnabled &&
        seat.id.startsWith("online-") &&
        studentStatus?.isConnected && (
          <ScreenSharePanel
            key={`screen-share:${seat.id}:${studentStatus.sessionId}`}
            seatId={seat.id}
            sessionId={studentStatus.sessionId}
            available={studentStatus.screenShareAvailable !== false}
            requestState={studentStatus.screenShareRequestState}
            controlConnected={connectionStatus === "connected"}
          />
        )}
      {viewingEnabled && (
        <StudentWorkPanel
          key={`student-work:${seat.id}:${studentStatus?.sessionId ?? "empty"}`}
          seatId={seat.id}
          awaitingEditor={
            studentStatus?.floating && !studentStatus.editorConnected
          }
          awaitingWork={
            studentStatus?.floating &&
            studentStatus.editorConnected &&
            !editorWorkReady
          }
          selectedCall={selectedCall}
          helpSnapshotId={
            selectedCall?.snapshotId ?? helpRequest?.captureSnapshotId
          }
          connected={
            connectionStatus === "connected" &&
            Boolean(studentStatus?.isConnected)
          }
        />
      )}
    </aside>
  );
}
