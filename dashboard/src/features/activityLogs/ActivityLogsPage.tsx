import { ClipboardList, RefreshCw, Download } from "lucide-react";
import { useEffect, useState } from "react";
import type { useLiveDashboard } from "../../shared/hooks/useLiveDashboard";
import type {
  ActivityLogPage,
  ActivityLogType,
  ServerRun,
} from "../../shared/types/dashboard";
const EVENT_LABELS: Record<ActivityLogType, string> = {
  student_connected: "수강생 연결",
  student_disconnected: "수강생 연결 해제",
  error_analysis: "실습 오류 분석",
  student_question: "수강생 질문",
};
const EMPTY_SUMMARY = {
  total: 0,
  connected: 0,
  disconnected: 0,
  analysis: 0,
  questions: 0,
  warnings: 0,
};
const DEFAULT_FILTERS = { type: "all", level: "all", seat: "", search: "" };
type Props = Pick<
  ReturnType<typeof useLiveDashboard>,
  "logRevision" | "connectionStatus" | "serverRun"
>;

const getLectureName = (run?: ServerRun | null) =>
  run?.lectureName ?? run?.lectureId ?? "";

function createFilterParams(filters: typeof DEFAULT_FILTERS) {
  const params = new URLSearchParams({
    type: filters.type,
    level: filters.level,
  });
  if (filters.seat) params.set("seat", String(Number(filters.seat)));
  if (filters.search.trim()) params.set("search", filters.search.trim());
  return params;
}

export default function ActivityLogsPage({
  logRevision,
  connectionStatus,
  serverRun,
}: Props) {
  const [runs, setRuns] = useState<ServerRun[]>([]);
  const [lectureName, setLectureName] = useState("");
  const [runId, setRunId] = useState("");
  const selectedRunId = runId || serverRun?.id || "";
  const selectedLecture =
    lectureName ||
    getLectureName(runs.find((run) => run.id === selectedRunId)) ||
    getLectureName(serverRun);
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  const [appliedFilters, setAppliedFilters] = useState(DEFAULT_FILTERS);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(30);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [result, setResult] = useState<ActivityLogPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const validFilters =
    !filters.seat ||
    (/^\d{1,9}$/.test(filters.seat) && Number(filters.seat) > 0);

  useEffect(() => {
    if (connectionStatus !== "connected" || !serverRun) return;
    const controller = new AbortController();
    fetch("/api/dashboard/logs/runs", { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw Error("Run lookup failed");
        return response.json();
      })
      .then((data) => {
        if (!controller.signal.aborted) setRuns(data.runs);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("서버 실행 이력 조회 실패");
      });
    return () => controller.abort();
  }, [connectionStatus, serverRun, refreshRevision]);

  useEffect(() => {
    if (connectionStatus !== "connected" || !serverRun) return;
    const controller = new AbortController();
    const params = createFilterParams(appliedFilters);
    params.set("runId", selectedRunId);
    if (selectedLecture) params.set("lectureName", selectedLecture);
    params.set("page", String(page));
    params.set("pageSize", String(pageSize));
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError("");
      try {
        const response = await fetch(`/api/dashboard/logs?${params}`, {
          signal: controller.signal,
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
    }, 100);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    appliedFilters,
    page,
    pageSize,
    logRevision,
    refreshRevision,
    connectionStatus,
    serverRun,
    selectedRunId,
    selectedLecture,
  ]);

  const summary = result?.summary ?? EMPTY_SUMMARY;
  const currentPage = result?.page ?? 1;
  const totalPages = result?.totalPages ?? 1;
  const setFilter = (key: keyof typeof DEFAULT_FILTERS, value: string) =>
    setFilters((previous) => ({ ...previous, [key]: value }));

  async function exportLogs() {
    setExporting(true);
    setExportError("");
    try {
      const params = createFilterParams(appliedFilters);
      params.set("runId", selectedRunId);
      if (selectedLecture) params.set("lectureName", selectedLecture);
      const response = await fetch(`/api/dashboard/logs/export?${params}`);
      if (!response.ok) throw new Error("JSONL export failed");
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download =
        response.headers
          .get("Content-Disposition")
          ?.match(/filename=([^;]+)/)?.[1] ?? "lecture-activity-logs.jsonl";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setExportError("JSONL 내보내기에 실패했습니다.");
    } finally {
      setExporting(false);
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
      <section className="lct-summary" aria-label="조회 결과 요약">
        {[
          ["전체 이벤트", summary.total],
          ["연결", summary.connected],
          ["연결 해제", summary.disconnected],
          ["실습 오류 분석", summary.analysis],
          ["수강생 질문", summary.questions],
        ].map(([label, count]) => (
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
              선택한 서버 실행 기준 · 조회 결과 {summary.total}건 · 최신순 ·
              발생 시각은 PC 현지 시간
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
              disabled={exporting || connectionStatus !== "connected"}
            >
              <Download size={15} aria-hidden="true" />
              {exporting ? "내보내는 중" : "JSONL 내보내기"}
            </button>
          </div>
        </div>
        <div className="lct-log-filters">
          <label>
            강의{" "}
            <select
              value={selectedLecture}
              onChange={(event) => {
                const nextLecture = event.target.value;
                setLectureName(nextLecture);
                setRunId(
                  runs.find((run) => getLectureName(run) === nextLecture)?.id ??
                    "",
                );
                setResult(null);
                setPage(1);
              }}
            >
              {[...new Set(runs.map(getLectureName))].map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            서버 실행{" "}
            <select
              value={selectedRunId}
              onChange={(event) => {
                setRunId(event.target.value);
                setResult(null);
                setPage(1);
              }}
            >
              {runs
                .filter((run) => getLectureName(run) === selectedLecture)
                .map((run) => (
                  <option key={run.id} value={run.id}>
                    {new Date(run.startedAt).toLocaleString("ko-KR", {
                      hour12: false,
                    })}
                    {run.id === serverRun?.id ? " (현재)" : ""}
                  </option>
                ))}
            </select>
          </label>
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
          <label>
            유형{" "}
            <select
              value={filters.type}
              onChange={(event) => setFilter("type", event.target.value)}
            >
              <option value="all">전체</option>
              {Object.entries(EVENT_LABELS).map(([type, label]) => (
                <option key={type} value={type}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            좌석{" "}
            <input
              className="lct-log-seat-input"
              inputMode="numeric"
              placeholder="번호"
              maxLength={9}
              value={filters.seat}
              onChange={(event) => setFilter("seat", event.target.value)}
            />
          </label>
          <label>
            검색{" "}
            <input
              value={filters.search}
              maxLength={300}
              placeholder="상세 내용 검색"
              onChange={(event) => setFilter("search", event.target.value)}
            />
          </label>
          <div className="lct-log-actions">
            <button type="submit" disabled={!validFilters}>
              조회
            </button>
            <button
              type="button"
              onClick={() => {
                setFilters(DEFAULT_FILTERS);
                setAppliedFilters({ ...DEFAULT_FILTERS });
                setPage(1);
              }}
            >
              초기화
            </button>
          </div>
          {!validFilters && <span role="alert">좌석 번호를 확인하세요.</span>}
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
                  <td>
                    {new Date(log.occurredAt).toLocaleString("ko-KR", {
                      hour12: false,
                    })}
                  </td>

                  <td>
                    <span className={`lct-log-type ${log.type}`}>
                      {EVENT_LABELS[log.type]}
                    </span>
                  </td>
                  <td>
                    {log.seatId.startsWith("online-") ? "온라인 " : ""}
                    {log.seatNumber}번
                  </td>
                  <td className="lct-log-detail">{log.detail || "—"}</td>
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
