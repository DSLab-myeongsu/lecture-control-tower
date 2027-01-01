import {
  parseOnlineCode,
  seatNumberText,
} from "../../../../shared/seat-number.mjs";
import {
  ClipboardList,
  Download,
  RefreshCw,
  RotateCcw,
  Search,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { StudentAttachment } from "../../shared/components/StudentAttachment";
import {
  dashboardReadSignal,
  LOG_EXPORT_TIMEOUT_MS,
} from "../../shared/dashboardReadTimeout";
import type { useLiveDashboard } from "../../shared/hooks/useLiveDashboard";
import type {
  ActivityLog,
  ActivityLogPage,
  ActivityLogType,
  ServerRun,
} from "../../shared/types/dashboard";

const EVENT_LABELS: Record<ActivityLogType, string> = {
  student_connected: "수강생 연결",
  student_disconnected: "수강생 연결 해제",
  error_analysis: "실습 오류 분석",
  student_question: "수강생 질문",
  help_capture: "조교 호출 캡처",
  help_completed: "지원 완료",
};

const EMPTY_SUMMARY = {
  total: 0,
  connected: 0,
  disconnected: 0,
  analysis: 0,
  questions: 0,
  helpCaptures: 0,
  helpCompleted: 0,
  warnings: 0,
};

const DEFAULT_FILTERS = { type: "all", seat: "" };
// 온라인 좌석 0000과 1234-2는 저장된 번호로 바꾼다.
const seatFilterNumber = (seat: string) =>
  seat === "0000" || seat.includes("-")
    ? (parseOnlineCode(seat) ?? 0)
    : Number(seat);

type Props = Pick<
  ReturnType<typeof useLiveDashboard>,
  "logRevision" | "connectionStatus" | "serverRun"
> & { active?: boolean };

function createFilterParams(filters: typeof DEFAULT_FILTERS) {
  const params = new URLSearchParams({
    type: filters.type,
  });
  if (filters.seat) params.set("seat", String(seatFilterNumber(filters.seat)));
  return params;
}

function formatDateTime(value: string) {
  return new Date(value).toLocaleString("ko-KR", { hour12: false });
}

function renderLogDetail(
  log: ActivityLog,
  context: { runId?: string; lectureName?: string },
) {
  if (log.type === "error_analysis") {
    const errorType = log.analysis?.errorType ?? null;
    const estimatedCause = log.analysis?.estimatedCause ?? null;
    const solution = log.analysis?.solution ?? null;
    const isAutoHelp = log.analysis?.trigger === "help_requested";
    if (errorType || estimatedCause || solution) {
      return (
        <div className="lct-log-detail-stack">
          {isAutoHelp && (
            <span className="lct-log-chip neutral">조교 호출 자동 진단</span>
          )}
          <dl className="lct-log-structured">
            <div>
              <dt>오류 유형</dt>
              <dd>
                <span className="lct-log-chip error">
                  {errorType || "unknown"}
                </span>
              </dd>
            </div>
            <div>
              <dt>추정 오류 원인</dt>
              <dd>{estimatedCause || "원인 추정 불가"}</dd>
            </div>
            {solution && (
              <div>
                <dt>해결 방법</dt>
                <dd>{solution}</dd>
              </div>
            )}
          </dl>
        </div>
      );
    }
    return <div className="lct-log-detail-text">{log.detail || "—"}</div>;
  }

  if (log.type === "student_question") {
    const attachmentId = log.attached ? log.attachmentId : undefined;
    return (
      <div className="lct-log-detail-stack">
        <div className="lct-log-detail-text">{log.detail || "—"}</div>
        {attachmentId && (
          <StudentAttachment
            id={attachmentId}
            attachmentPath={log.attachmentPath}
            runId={context.runId}
            lectureName={context.lectureName}
          />
        )}
      </div>
    );
  }

  if (log.type === "help_capture") {
    const attachmentId = log.attachmentId ?? log.helpRequestId;
    const label = log.captureLabel;
    const hasLabel = Boolean(label?.errorType || label?.captureNote);
    const wasEdited = Boolean(
      label?.labelUpdatedAt &&
      label.labeledAt &&
      label.labelUpdatedAt !== label.labeledAt,
    );
    return (
      <div className="lct-log-detail-stack">
        {hasLabel ? (
          <dl className="lct-log-structured">
            {label?.errorType && (
              <div>
                <dt>오류 유형</dt>
                <dd>
                  <span className="lct-log-chip warn">{label.errorType}</span>
                </dd>
              </div>
            )}
            {label?.captureNote && (
              <div>
                <dt>비고</dt>
                <dd>{label.captureNote}</dd>
              </div>
            )}
          </dl>
        ) : (
          <span className="lct-log-muted-text">
            {log.detail || "조교 호출 캡처 이미지가 첨부되었습니다."}
          </span>
        )}
        {wasEdited && label?.labelUpdatedAt && (
          <span className="lct-log-edited-note">
            라벨 수정: {formatDateTime(label.labelUpdatedAt)}
          </span>
        )}
        {attachmentId && (
          <StudentAttachment
            id={attachmentId}
            attachmentPath={log.attachmentPath}
            runId={context.runId}
            lectureName={context.lectureName}
          />
        )}
      </div>
    );
  }

  if (log.type === "help_completed") {
    const record = log.supportRecord;
    const hasFields =
      record &&
      (record.errorRelated !== null ||
        Boolean(record.reason) ||
        Boolean(record.notes));
    const wasEdited = Boolean(
      record?.recordUpdatedAt &&
      record.completedAt &&
      record.recordUpdatedAt !== record.completedAt,
    );
    return (
      <div className="lct-log-detail-stack">
        {hasFields ? (
          <dl className="lct-log-structured">
            {record.errorRelated !== null && (
              <div>
                <dt>오류 관련</dt>
                <dd>
                  <span
                    className={`lct-log-chip ${record.errorRelated ? "warn" : "neutral"}`}
                  >
                    {record.errorRelated ? "예" : "아니오"}
                  </span>
                </dd>
              </div>
            )}
            {record.reason && (
              <div>
                <dt>사유</dt>
                <dd>{record.reason}</dd>
              </div>
            )}
            {record.notes && (
              <div>
                <dt>비고</dt>
                <dd>{record.notes}</dd>
              </div>
            )}
          </dl>
        ) : (
          <div className="lct-log-detail-text">{log.detail || "지원 완료"}</div>
        )}
        {wasEdited && record?.recordUpdatedAt && (
          <span className="lct-log-edited-note">
            기록 수정: {formatDateTime(record.recordUpdatedAt)}
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="lct-log-detail-stack">
      <div className="lct-log-detail-text">{log.detail || "—"}</div>
      {log.level === "warn" && (
        <span className="lct-log-level warn">응답 시간 초과</span>
      )}
    </div>
  );
}

export default function ActivityLogsPage({
  logRevision,
  connectionStatus,
  serverRun,
  active = true,
}: Props) {
  const [availableRuns, setAvailableRuns] = useState<ServerRun[]>([]);
  const [runsError, setRunsError] = useState("");
  const [chosenRunId, setChosenRunId] = useState("");
  const currentRunId = serverRun?.id || "";
  const selectedRunId =
    chosenRunId && availableRuns.some((item) => item.id === chosenRunId)
      ? chosenRunId
      : currentRunId;
  const selectedRun =
    availableRuns.find((item) => item.id === selectedRunId) ?? serverRun;
  const isCurrentRun = Boolean(selectedRunId && selectedRunId === currentRunId);
  const effectiveLogRevision = isCurrentRun ? logRevision : 0;
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  const [appliedFilters, setAppliedFilters] = useState(DEFAULT_FILTERS);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(30);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [storedResult, setResult] = useState<ActivityLogPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const exportControllerRef = useRef<AbortController | null>(null);
  const revokeTimerRef = useRef<number | null>(null);
  const activeExportUrlRef = useRef<string | null>(null);

  const revokeActiveExportUrl = () => {
    if (revokeTimerRef.current !== null) {
      window.clearTimeout(revokeTimerRef.current);
      revokeTimerRef.current = null;
    }
    if (activeExportUrlRef.current !== null) {
      URL.revokeObjectURL(activeExportUrlRef.current);
      activeExportUrlRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      exportControllerRef.current?.abort();
      exportControllerRef.current = null;
      revokeActiveExportUrl();
    };
  }, []);
  const validFilters =
    !filters.seat ||
    (/^[\d-]{1,9}$/.test(filters.seat) && seatFilterNumber(filters.seat) > 0);
  const isFiltered =
    filters.type !== DEFAULT_FILTERS.type ||
    filters.seat !== DEFAULT_FILTERS.seat ||
    appliedFilters.type !== DEFAULT_FILTERS.type ||
    appliedFilters.seat !== DEFAULT_FILTERS.seat;

  const serverRunId = serverRun?.id ?? "";

  useEffect(() => {
    if (!active || connectionStatus !== "connected" || !serverRunId) return;
    const controller = new AbortController();
    fetch("/api/dashboard/logs/runs", {
      signal: dashboardReadSignal(controller.signal),
    })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .then((data: { runs?: ServerRun[] } | null) => {
        if (!controller.signal.aborted && Array.isArray(data?.runs)) {
          setAvailableRuns(data.runs);
          setRunsError("");
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setRunsError("이전 서버 실행 목록을 불러오지 못했습니다.");
        }
      });
    return () => controller.abort();
  }, [active, connectionStatus, serverRunId, refreshRevision]);

  const previousFiltersRef = useRef(appliedFilters);

  useEffect(() => {
    if (!active || connectionStatus !== "connected" || !serverRunId) return;
    const filtersChanged = previousFiltersRef.current !== appliedFilters;
    previousFiltersRef.current = appliedFilters;
    const controller = new AbortController();
    const params = createFilterParams(appliedFilters);
    params.set("runId", selectedRunId);
    if (selectedRun?.lectureName) {
      params.set("lectureName", selectedRun.lectureName);
    }
    params.set("page", String(page));
    params.set("pageSize", String(pageSize));
    const delayMs = filtersChanged ? 100 : 0;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError("");
      try {
        const response = await fetch(`/api/dashboard/logs?${params}`, {
          signal: dashboardReadSignal(controller.signal),
        });
        if (!response.ok) throw new Error("로그를 불러오지 못했습니다.");
        const nextResult: ActivityLogPage = await response.json();
        if (!controller.signal.aborted && nextResult.run.id === selectedRunId)
          setResult(nextResult);
      } catch {
        if (!controller.signal.aborted)
          setError("로그 조회 실패 · 서버 연결을 확인하고 새로고침하세요.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    appliedFilters,
    page,
    pageSize,
    effectiveLogRevision,
    refreshRevision,
    connectionStatus,
    serverRunId,
    selectedRunId,
    selectedRun?.lectureName,
    active,
  ]);

  // 서버 재실행 직후 이전 실행의 결과를 표시하지 않는다.
  const result = storedResult?.run.id === selectedRunId ? storedResult : null;
  const summary = result?.summary ?? EMPTY_SUMMARY;
  const currentPage = result?.page ?? 1;
  const totalPages = result?.totalPages ?? 1;
  const setFilter = (key: keyof typeof DEFAULT_FILTERS, value: string) =>
    setFilters((previous) => ({ ...previous, [key]: value }));

  async function exportLogs() {
    exportControllerRef.current?.abort();
    const controller = new AbortController();
    exportControllerRef.current = controller;
    setExporting(true);
    setExportError("");
    try {
      const params = createFilterParams(appliedFilters);
      params.set("runId", selectedRunId);
      if (selectedRun?.lectureName) {
        params.set("lectureName", selectedRun.lectureName);
      }
      const response = await fetch(`/api/dashboard/logs/export?${params}`, {
        signal: dashboardReadSignal(controller.signal, LOG_EXPORT_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error("JSONL export failed");
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      revokeActiveExportUrl();
      const url = URL.createObjectURL(blob);
      activeExportUrlRef.current = url;
      const link = document.createElement("a");
      link.href = url;
      link.download =
        response.headers
          .get("Content-Disposition")
          ?.match(/filename="?([^";]+)"?/i)?.[1] ??
        "lecture-activity-logs.jsonl";
      document.body.appendChild(link);
      link.click();
      link.remove();
      revokeTimerRef.current = window.setTimeout(() => {
        if (activeExportUrlRef.current === url) {
          activeExportUrlRef.current = null;
        }
        URL.revokeObjectURL(url);
        revokeTimerRef.current = null;
      }, 1000);
    } catch {
      if (!controller.signal.aborted) {
        setExportError("JSONL 내보내기에 실패했습니다.");
      }
    } finally {
      if (exportControllerRef.current === controller) {
        exportControllerRef.current = null;
      }
      if (!controller.signal.aborted) {
        setExporting(false);
      }
    }
  }

  return (
    <div className="lct-dashboard-page">
      <header className="lct-page-heading">
        <div className="lct-page-title">
          <span className="lct-page-icon">
            <ClipboardList size={23} aria-hidden="true" />
          </span>
          <div>
            <h2>로그 관리</h2>
            <p>수강생의 활동 기록을 조회하고 필요한 기록을 파일로 저장해요.</p>
          </div>
        </div>
      </header>
      {connectionStatus !== "connected" && (
        <p role="status" className="lct-card">
          서버 연결 대기 중 · 표시된 로그는 최신 상태가 아닐 수 있습니다.
        </p>
      )}
      {runsError && connectionStatus === "connected" && (
        <p role="status" className="lct-card">
          {runsError}
        </p>
      )}
      <section className="lct-summary" aria-label="조회 결과 요약">
        {(
          [
            ["전체 이벤트", summary.total],
            ["연결", summary.connected],
            ["연결 해제", summary.disconnected],
            ["실습 오류 분석", summary.analysis],
            ["수강생 질문", summary.questions],
            ["호출 캡처", summary.helpCaptures ?? 0],
            ["지원 완료", summary.helpCompleted ?? 0],
          ] as const
        ).map(([label, count]) => (
          <article key={label} className="lct-card lct-stat">
            <span>{label}</span>
            <strong>
              {result ? count : "—"}
              <small>건</small>
            </strong>
          </article>
        ))}
      </section>
      <section className="lct-card lct-activity-logs">
        <div className="lct-section-heading lct-log-heading">
          <div>
            <h3>활동 로그</h3>
            <span className="lct-log-caption">
              {isCurrentRun ? "현재 서버 실행 기준" : "이전 서버 실행 기준"} ·
              조회 결과 {summary.total}건 · 최신순 · 발생 시각은 PC 현지 시간
            </span>
          </div>
          <div className="lct-log-actions">
            <button
              type="button"
              onClick={() => setRefreshRevision((revision) => revision + 1)}
            >
              <RefreshCw size={15} aria-hidden="true" />
              새로고침
            </button>
            <button
              type="button"
              onClick={exportLogs}
              disabled={
                exporting || !selectedRunId || connectionStatus !== "connected"
              }
            >
              <Download size={15} aria-hidden="true" />
              {exporting ? "내보내는 중" : "JSONL 내보내기"}
            </button>
          </div>
        </div>
        <form
          className="lct-log-filters"
          onSubmit={(event) => {
            event.preventDefault();
            if (!validFilters) return;
            setAppliedFilters({ ...filters });
            setPage(1);
          }}
        >
          <div className="lct-log-filter-fields">
            {availableRuns.length > 1 && (
              <label className="lct-log-field">
                <span>실행</span>
                <select
                  value={selectedRunId}
                  onChange={(event) => {
                    setChosenRunId(event.target.value);
                    setPage(1);
                  }}
                >
                  {availableRuns.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.id === currentRunId
                        ? "현재 실행"
                        : formatDateTime(item.startedAt)}
                      {item.lectureName ? ` · ${item.lectureName}` : ""}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="lct-log-field">
              <span>유형</span>
              <select
                value={filters.type}
                onChange={(event) => setFilter("type", event.target.value)}
              >
                <option value="all">전체 유형</option>
                {Object.entries(EVENT_LABELS).map(([type, label]) => (
                  <option key={type} value={type}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="lct-log-field">
              <span>좌석</span>
              <input
                className="lct-log-seat-input"
                inputMode="numeric"
                placeholder="예: 12, 1234-2"
                maxLength={9}
                value={filters.seat}
                aria-invalid={!validFilters}
                onChange={(event) => setFilter("seat", event.target.value)}
              />
            </label>
          </div>
          <div className="lct-log-filter-actions">
            <button
              type="submit"
              className="lct-log-btn-primary"
              disabled={!validFilters}
            >
              <Search size={15} aria-hidden="true" />
              조회
            </button>
            <button
              type="button"
              className="lct-log-btn-secondary"
              disabled={!isFiltered}
              onClick={() => {
                setFilters(DEFAULT_FILTERS);
                setAppliedFilters({ ...DEFAULT_FILTERS });
                setPage(1);
              }}
            >
              <RotateCcw size={15} aria-hidden="true" />
              초기화
            </button>
          </div>
          {!validFilters && (
            <span role="alert" className="lct-log-filter-error">
              1 이상의 좌석 번호를 입력하세요.
            </span>
          )}
        </form>
        {error && (
          <p role="alert" className="lct-log-error">
            {error}
          </p>
        )}
        {exportError && (
          <p role="alert" className="lct-log-error">
            {exportError}
          </p>
        )}
        <div className="lct-log-table-wrapper" aria-busy={loading}>
          <table className="lct-log-table">
            <thead>
              <tr>
                <th>발생 시각</th>
                <th>유형</th>
                <th>좌석 번호</th>
                <th>상세 내용</th>
              </tr>
            </thead>
            <tbody>
              {result?.items.map((log) => (
                <tr key={log.id}>
                  <td>{formatDateTime(log.occurredAt)}</td>
                  <td>
                    <span className={`lct-log-type ${log.type}`}>
                      {EVENT_LABELS[log.type]}
                    </span>
                  </td>
                  <td>
                    {log.seatId.startsWith("online-") ? "온라인 " : ""}
                    {seatNumberText(log.seatId, log.seatNumber)}번
                  </td>
                  <td className="lct-log-detail">
                    {renderLogDetail(log, {
                      runId: selectedRunId,
                      lectureName: selectedRun?.lectureName,
                    })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {loading && (
            <p role="status" className="lct-log-empty">
              로그 조회 중…
            </p>
          )}
          {!loading && !error && !result?.items.length && (
            <p className="lct-log-empty">조건에 맞는 활동 기록이 없어요.</p>
          )}
        </div>
        <div className="lct-log-pagination" aria-label="로그 페이지">
          <button
            type="button"
            disabled={loading || currentPage === 1}
            onClick={() => setPage(currentPage - 1)}
          >
            이전
          </button>
          <span>
            {currentPage} / {totalPages}
          </span>
          <button
            type="button"
            disabled={loading || currentPage === totalPages}
            onClick={() => setPage(currentPage + 1)}
          >
            다음
          </button>
          <label>
            페이지당{" "}
            <select
              value={pageSize}
              onChange={(event) => {
                setPageSize(Number(event.target.value));
                setPage(1);
              }}
            >
              {[15, 30, 50, 100].map((size) => (
                <option key={size} value={size}>
                  {size}건
                </option>
              ))}
            </select>
          </label>
        </div>
      </section>
    </div>
  );
}
