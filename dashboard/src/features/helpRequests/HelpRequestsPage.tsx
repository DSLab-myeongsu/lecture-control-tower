import { seatNumberText } from "../../../../shared/seat-number.mjs";
import {
  CaptureLabelSummary,
  StudentAttachment,
} from "../../shared/components/StudentAttachment";
import { HelpCaptureStatus } from "../../shared/components/HelpCaptureStatus";
import {
  Bell,
  Clock3,
  LifeBuoy,
  CheckCircle2,
  XCircle,
  Monitor,
  History,
  ArrowLeft,
  Inbox,
} from "lucide-react";
import { useEffect, useState } from "react";
import HelpRequestActions from "./components/HelpRequestActions";
import type { useLiveDashboard } from "../../shared/hooks/useLiveDashboard";
import { dashboardReadSignal } from "../../shared/dashboardReadTimeout";
import type {
  HelpRequest,
  HelpRequestRun,
  HelpRequestStatus,
} from "../../shared/types/dashboard";
import type { HistorySeat } from "../../app/dashboardRoute";
import {
  canStartHelp,
  isCurrentHelpRequest,
  sortHelpRequests,
} from "./utils/helpQueue";
import { numberSavedSeats } from "../seating/utils/seatLayout";

const STATUS_LABELS: Record<HelpRequestStatus, string> = {
  pending: "지원 대기",
  in_progress: "지원 중",
  completed: "지원 완료",
  cancelled: "호출 취소",
};
const STATUS_ICONS = {
  pending: Clock3,
  in_progress: LifeBuoy,
  completed: CheckCircle2,
  cancelled: XCircle,
};
const formatTime = (value: string | null) =>
  value ? new Date(value).toLocaleString("ko-KR") : "—";

type Props = ReturnType<typeof useLiveDashboard> & {
  historySeat: HistorySeat | null;
  onShowAll: () => void;
  onShowWork: (id: string, snapshotId?: string) => void;
  onBack: () => void;
};

export default function HelpRequestsPage({
  helpRequests,
  connectionStatus,
  studentStatuses,
  seatLayout,
  serverRun,
  historySeat,
  onShowAll,
  onBack,
  onShowWork,
}: Props) {
  const [filter, setFilter] = useState<HelpRequestStatus | "all">("all");
  const [selectedRunId, setSelectedRunId] = useState("");
  const [runs, setRuns] = useState<HelpRequestRun[]>([]);
  const [archive, setArchive] = useState<{
    runId: string;
    items: HelpRequest[];
  } | null>(null);
  const [archiveError, setArchiveError] = useState("");
  const [runsError, setRunsError] = useState("");
  const isArchive = Boolean(selectedRunId);

  const serverRunId = serverRun?.id ?? "";

  useEffect(() => {
    if (connectionStatus !== "connected" || !serverRunId) return;
    const controller = new AbortController();
    fetch("/api/dashboard/help-requests/runs", {
      signal: dashboardReadSignal(controller.signal),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("실행 목록을 불러올 수 없습니다.");
        return response.json();
      })
      .then((result) => {
        if (!controller.signal.aborted) {
          setRuns(result.runs);
          setRunsError("");
        }
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setRunsError("실행 목록을 불러올 수 없습니다.");
      });
    return () => controller.abort();
  }, [connectionStatus, serverRunId]);

  useEffect(() => {
    if (!selectedRunId || connectionStatus !== "connected") return;
    const controller = new AbortController();
    const params = new URLSearchParams({ runId: selectedRunId });
    fetch(`/api/dashboard/help-requests?${params}`, {
      signal: dashboardReadSignal(controller.signal),
    })
      .then(async (response) => {
        if (!response.ok)
          throw new Error("이전 호출 이력을 불러올 수 없습니다.");
        return response.json();
      })
      .then((result) => {
        if (!controller.signal.aborted) {
          setArchive(result);
          setArchiveError("");
        }
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setArchiveError("이전 호출 이력을 불러올 수 없습니다.");
      });
    return () => controller.abort();
  }, [selectedRunId, connectionStatus]);

  const archiveReady = archive?.runId === selectedRunId;
  const displayedRequests = isArchive
    ? archiveReady
      ? archive.items
      : []
    : helpRequests;
  const seatRequests = historySeat
    ? displayedRequests.filter((request) => request.seatId === historySeat.id)
    : displayedRequests;
  const currentSeat =
    historySeat && seatLayout
      ? numberSavedSeats(seatLayout.seatPositions).find(
          (seat) => seat.id === historySeat.id,
        )
      : null;
  const seatLabel = currentSeat?.label ?? historySeat?.label;
  const visibleRequests = sortHelpRequests(
    seatRequests.filter(
      (request) => filter === "all" || request.status === filter,
    ),
  );
  return (
    <div className="lct-dashboard-page lct-help-page">
      <header className="lct-page-heading">
        <div className="lct-help-page-title">
          <span className="lct-help-page-icon">
            <Bell size={23} aria-hidden="true" />
          </span>
          <div>
            <h2>조교 호출</h2>
            <p>도움 요청을 확인하고 지원 내용을 기록해요.</p>
          </div>
        </div>
      </header>
      {connectionStatus !== "connected" && (
        <p role="status" className="lct-card">
          서버 연결 대기 중 · 표시된 이력은 최신 상태가 아닐 수 있습니다.
        </p>
      )}
      {historySeat && (
        <section className="lct-card lct-section-heading">
          <h3>
            {seatLabel} 좌석 조교 호출 이력
            {seatLayout && !currentSeat ? " (삭제된 좌석)" : ""}
          </h3>
          <div className="lct-actions">
            <button type="button" onClick={onBack}>
              <ArrowLeft size={15} aria-hidden="true" /> 좌석 배치도로 돌아가기
            </button>
            <button type="button" onClick={onShowAll}>
              전체 조교 호출 이력
            </button>
          </div>
        </section>
      )}
      {(runs.length > 1 || runsError || isArchive) && (
        <section className="lct-card lct-help-run-selector">
          <div className="lct-section-heading">
            <h3 className="lct-help-heading-icon">
              <History size={17} aria-hidden="true" /> 서버 실행별 호출 이력
            </h3>
            <label>
              조회할 실행{" "}
              <select
                value={selectedRunId}
                onChange={(event) => {
                  setSelectedRunId(event.target.value);
                  setArchiveError("");
                  setArchive(null);
                  setFilter("all");
                }}
              >
                <option value="">
                  현재 서버 실행
                  {serverRun ? ` · ${formatTime(serverRun.startedAt)}` : ""}
                </option>
                {runs
                  .filter((run) => run.id !== serverRun?.id)
                  .map((run) => (
                    <option key={run.id} value={run.id}>
                      {run.startedAt
                        ? `이전 실행 · ${formatTime(run.startedAt)} · ${run.id.slice(-8)}`
                        : "기존 통합 이력 (실행 구분 없음)"}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          <p>
            {isArchive
              ? "이전 실행 종료 당시의 호출 상태입니다. 미처리 호출은 현재 실행에 자동으로 포함되지 않으며, 인증된 재접속 시 별도로 복구될 수 있습니다."
              : "이번 실행에서 접수한 호출만 보여요."}
          </p>
          {runsError && (
            <p role="alert" className="lct-help-error">
              {runsError}
            </p>
          )}
          {isArchive && archiveError && (
            <p role="alert" className="lct-help-error">
              {archiveError}
            </p>
          )}
        </section>
      )}
      <section
        className="lct-summary lct-help-summary"
        aria-label="호출 상태 요약"
      >
        {(["pending", "in_progress", "completed", "cancelled"] as const).map(
          (status) => {
            const StatusIcon = STATUS_ICONS[status];
            return (
              <article
                className={`lct-card lct-stat lct-help-stat ${status}`}
                key={status}
              >
                <div className="lct-help-stat-heading">
                  <span>{STATUS_LABELS[status]}</span>
                  <span className="lct-help-stat-icon">
                    <StatusIcon size={18} aria-hidden="true" />
                  </span>
                </div>
                <strong>
                  {
                    seatRequests.filter((request) => request.status === status)
                      .length
                  }
                  <small>건</small>
                </strong>
              </article>
            );
          },
        )}
      </section>
      <section className="lct-card lct-help-list">
        <div className="lct-section-heading">
          <h3>
            {historySeat ? `${seatLabel} 좌석 호출 내역` : "조교 호출 이력"} (
            {visibleRequests.length}건)
          </h3>
        </div>
        <div
          className="lct-status-filters"
          role="group"
          aria-label="처리 상태 필터"
        >
          {(
            ["all", "pending", "in_progress", "completed", "cancelled"] as const
          ).map((status) => (
            <button
              key={status}
              type="button"
              aria-pressed={filter === status}
              onClick={() => setFilter(status)}
            >
              {status === "all" ? "전체" : STATUS_LABELS[status]}{" "}
              <span>
                {status === "all"
                  ? seatRequests.length
                  : seatRequests.filter((request) => request.status === status)
                      .length}
              </span>
            </button>
          ))}
        </div>
        {isArchive && !archiveReady && !archiveError && (
          <p role="status" className="lct-empty-history">
            이전 이력 조회 중…
          </p>
        )}
        {(!isArchive || archiveReady) && visibleRequests.length === 0 && (
          <div className="lct-empty-history">
            <Inbox size={28} aria-hidden="true" />
            <strong>아직 해당하는 호출이 없어요.</strong>
            <span>
              {filter !== "all"
                ? "다른 처리 상태를 선택해 보세요."
                : isArchive
                  ? "선택한 실행에 호출 내역이 없습니다."
                  : "수강생이 조교를 호출하면 여기에 표시돼요."}
            </span>
          </div>
        )}
        {visibleRequests.map((request) => (
          <article
            className={`lct-help-record ${request.status}`}
            key={request.id}
          >
            <div className="lct-section-heading">
              <div className="lct-help-record-title">
                <span className="lct-help-record-icon">
                  <Monitor size={19} aria-hidden="true" />
                </span>
                <div>
                  <h3>
                    {request.seatId.startsWith("online-") ? "온라인 " : ""}
                    {seatNumberText(
                      request.seatId,
                      !isArchive &&
                        studentStatuses[request.seatId]?.activeHelpRequestId ===
                          request.id
                        ? studentStatuses[request.seatId].seatNumber
                        : request.seatNumber,
                    )}
                    번 좌석
                  </h3>
                  <p>호출 시각: {formatTime(request.requestedAt)}</p>
                  <div className="lct-help-work-status">
                    {!isArchive &&
                      studentStatuses[request.seatId]?.isConnected &&
                      (request.status === "pending" ||
                        request.status === "in_progress" ||
                        request.captureSnapshotId) && (
                        <button
                          type="button"
                          className="lct-help-work-button"
                          onClick={() =>
                            onShowWork(
                              request.seatId,
                              request.captureSnapshotId ?? undefined,
                            )
                          }
                        >
                          <Monitor size={16} aria-hidden="true" /> 실습 보기
                        </button>
                      )}
                    {!isArchive && (
                      <HelpCaptureStatus
                        student={studentStatuses[request.seatId]}
                        requestId={request.id}
                      />
                    )}
                  </div>
                </div>
              </div>
              <span className={`lct-request-status ${request.status}`}>
                {STATUS_LABELS[request.status]}
              </span>
            </div>
            <dl className="lct-help-details">
              <div>
                <dt>지원 시작</dt>
                <dd>{formatTime(request.startedAt)}</dd>
              </div>
              <div>
                <dt>지원 완료</dt>
                <dd>{formatTime(request.completedAt)}</dd>
              </div>
              {request.status === "cancelled" && (
                <div>
                  <dt>호출 취소</dt>
                  <dd>{formatTime(request.cancelledAt)}</dd>
                </div>
              )}
              {request.cancelReason && (
                <div>
                  <dt>종료 사유</dt>
                  <dd>{request.cancelReason}</dd>
                </div>
              )}
              {!isArchive &&
                (request.status === "pending" ||
                  request.status === "in_progress") && (
                  <div>
                    <dt>호출 세션</dt>
                    <dd
                      className={
                        connectionStatus === "connected" &&
                        canStartHelp(request, studentStatuses[request.seatId])
                          ? "lct-student-connected"
                          : ""
                      }
                    >
                      {connectionStatus !== "connected"
                        ? "확인 불가"
                        : isCurrentHelpRequest(
                              request,
                              studentStatuses[request.seatId],
                            )
                          ? studentStatuses[request.seatId].isRecovering
                            ? "재접속 대기"
                            : "접속 중"
                          : "미접속"}
                    </dd>
                  </div>
                )}
              {request.restoredAt && (
                <div>
                  <dt>호출 복구</dt>
                  <dd>{formatTime(request.restoredAt)}</dd>
                </div>
              )}
              {request.requeuedAt && (
                <div>
                  <dt>지원 대기 복귀</dt>
                  <dd>{formatTime(request.requeuedAt)}</dd>
                </div>
              )}
              <div>
                <dt>오류 관련 여부</dt>
                <dd>
                  {request.errorRelated === null
                    ? "미기록"
                    : request.errorRelated
                      ? "예"
                      : "아니오"}
                </dd>
              </div>
              <div>
                <dt>호출 사유</dt>
                <dd>{request.reason || "미기록"}</dd>
              </div>
              <div>
                <dt>특이사항</dt>
                <dd>{request.notes || "미기록"}</dd>
              </div>
              {request.status === "completed" && (
                <div>
                  <dt>기록 작성·수정 시각</dt>
                  <dd>{formatTime(request.recordUpdatedAt)}</dd>
                </div>
              )}
            </dl>
            {!isArchive &&
            request.attached &&
            request.status !== "cancelled" ? (
              <StudentAttachment
                id={request.id}
                request={request}
                runId={serverRun?.id}
              />
            ) : (
              <CaptureLabelSummary request={request} />
            )}
            {request.status !== "cancelled" &&
              (!isArchive || request.status === "completed") && (
                <HelpRequestActions
                  request={request}
                  runId={isArchive ? selectedRunId : serverRun?.id}
                  disabled={connectionStatus !== "connected"}
                  canStart={canStartHelp(
                    request,
                    studentStatuses[request.seatId],
                  )}
                />
              )}
          </article>
        ))}
      </section>
    </div>
  );
}
