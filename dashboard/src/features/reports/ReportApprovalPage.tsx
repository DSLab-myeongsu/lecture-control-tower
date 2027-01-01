import { useState } from "react";
import { Download, FileText, TriangleAlert } from "lucide-react";
import ReportDetail from "./ReportDetail";
import { EmptyState } from "../../shared/components/EmptyState";
import { NoticeMessage, PageHeading, StatusLabel } from "./ReportParts";
import { formatTime, receivers, reportState } from "./reportView";
import {
  refreshReportStatus,
  reportUrl,
  sendReport,
  useReportData,
  type Notice,
  type ReportList,
  type ReportRow,
} from "./reportsApi";

const VIEWS = {
  waiting: {
    label: "승인 대기",
    title: "읽고 승인할 리포트",
    empty: "승인을 기다리는 리포트가 없습니다.",
  },
  done: {
    label: "승인 완료",
    title: "승인한 리포트",
    empty: "아직 승인한 리포트가 없습니다.",
  },
  blocked: {
    label: "만들지 못함",
    title: "만들지 못한 리포트",
    empty: "만들지 못한 리포트가 없습니다.",
  },
};
type View = keyof typeof VIEWS;

const LIST_URL = reportUrl("/list");

export default function ReportApprovalPage() {
  const [view, setView] = useState<View>("waiting");
  const [group, setGroup] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [sending, setSending] = useState(false);
  const { data, error, reload } = useReportData<ReportList>(LIST_URL, {
    scope: "reports",
  });

  async function send(path: string, body: unknown) {
    setSending(true);
    try {
      setNotice(await sendReport(path, body));
      setGroup(null);
    } catch (error) {
      setNotice({ text: (error as Error).message, detail: "", failed: true });
    }
    setSending(false);
    reload();
    void refreshReportStatus();
  }

  if (group)
    return (
      <div className="lct-dashboard-page lct-reports">
        <NoticeMessage notice={notice} onClose={() => setNotice(null)} />
        <ReportDetail
          group={group}
          sending={sending}
          onBack={() => setGroup(null)}
          onApprove={(report) =>
            send("/approve", {
              group: report.group,
              createdAt: report.createdAt,
            })
          }
        />
      </div>
    );

  const reports = data?.reports ?? [];
  const waiting = reports.filter((report) => report.held);
  const done = reports.filter((report) => !report.held);
  const blocked = data?.blocked ?? [];
  const clean = waiting.filter((report) => report.clean);
  const withIssues = waiting.filter((report) => report.issues).length;
  const counts = {
    waiting: waiting.length,
    done: done.length,
    blocked: blocked.length,
  };
  const rows = view === "done" ? done : waiting;

  return (
    <div className="lct-dashboard-page lct-reports">
      <PageHeading title="리포트 승인" />
      <NoticeMessage notice={notice} onClose={() => setNotice(null)} />
      {error && (
        <p className="lct-connection-notice" role="status">
          <TriangleAlert size={16} aria-hidden="true" />
          {error} 연결되면 자동으로 표시됩니다.
        </p>
      )}
      {data && (
        <>
          <MakingProgress progress={data.progress} />
          <nav className="lct-status-filters" aria-label="리포트 상태">
            {(Object.keys(VIEWS) as View[]).map((name) => (
              <button
                key={name}
                type="button"
                aria-pressed={view === name}
                onClick={() => setView(name)}
              >
                {VIEWS[name].label} <span>{counts[name]}</span>
              </button>
            ))}
          </nav>
          {!counts[view] ? (
            <EmptyState title={VIEWS[view].empty}>
              {view === "waiting" && "새 리포트를 만들면 여기에 표시됩니다."}
            </EmptyState>
          ) : (
            <section className={`lct-card lct-report-table ${view}`}>
              <div className="lct-section-heading">
                <div>
                  <h3>
                    {VIEWS[view].title}
                    {view === "waiting" && withIssues > 0 && (
                      <StatusLabel
                        tone="pending"
                        text={`고칠 점 있음 ${withIssues}종`}
                      />
                    )}
                  </h3>
                  {view === "waiting" && clean.length > 0 && (
                    <p>
                      검증에서 걸린 문제가 있거나 출처가 1곳뿐인 리포트는 한
                      번에 승인되지 않습니다. 하나씩 읽고 승인해 주세요.
                    </p>
                  )}
                </div>
                {view === "waiting" && clean.length > 0 && (
                  <div className="lct-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={sending}
                      onClick={() =>
                        send("/approve-all", {
                          reports: clean.map(({ group, createdAt }) => [
                            group,
                            createdAt,
                          ]),
                        })
                      }
                    >
                      {sending
                        ? "PDF를 만드는 중"
                        : `문제없는 리포트 ${clean.length}종 한 번에 승인하기`}
                    </button>
                  </div>
                )}
              </div>
              <div className="lct-report-row heading" aria-hidden="true">
                <span>리포트</span>
                <span>받는 수강생</span>
                {view === "blocked" ? (
                  <span>이유</span>
                ) : (
                  <>
                    <span>사례</span>
                    <span>{view === "done" ? "승인한 시각" : "만든 시각"}</span>
                  </>
                )}
                <span>상태</span>
              </div>
              {view === "blocked"
                ? blocked.map((item) => (
                    <article key={item.group} className="lct-report-row">
                      <div>
                        <h3>{[...item.answered, item.level].join(" · ")}</h3>
                      </div>
                      <span>{receivers(item.learners)}</span>
                      <span>{item.reason}</span>
                      <span>
                        <StatusLabel tone="cancelled" text="근거 부족" />
                      </span>
                    </article>
                  ))
                : rows.map((report) => (
                    <ReportRecord
                      key={report.group}
                      report={report}
                      onOpen={() => {
                        setNotice(null);
                        setGroup(report.group);
                      }}
                    />
                  ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}

function MakingProgress({ progress }: Pick<ReportList, "progress">) {
  return (
    <section
      className="lct-card lct-report-progress"
      aria-label="만드는 중인 리포트"
    >
      <h3>지금 만드는 중 ({progress.making.length}종)</h3>
      <span>
        {progress.making.join(", ") ||
          "강의 전 설문이 들어오면 바로 만들기 시작합니다."}
      </span>
      {progress.waiting > 0 && (
        <StatusLabel
          tone="in_progress"
          text={`차례 기다림 ${progress.waiting}종`}
        />
      )}
      {progress.summaryOnly > 0 && (
        <p>
          산업과 직무를 답하지 않아 요약본만 받는 수강생이{" "}
          {progress.summaryOnly}명 있습니다.
        </p>
      )}
      {progress.problems.map((problem) => (
        <p key={problem} className="lct-report-problem">
          {problem}
        </p>
      ))}
    </section>
  );
}

function ReportRecord({
  report,
  onOpen,
}: {
  report: ReportRow;
  onOpen: () => void;
}) {
  const [tone, text] = reportState(report);
  const canApprove = report.held && report.current;
  return (
    <article className="lct-report-row">
      <div>
        <h3>{[...report.answered, report.level].join(" · ")}</h3>
        <p>{report.steps.join(" → ")}</p>
      </div>
      <span>{receivers(report.learners)}</span>
      <span>{report.cases}개</span>
      <span>{formatTime(report.approvedAt ?? report.createdAt)}</span>
      <span className="lct-report-states">
        {report.oneSource && report.current && (
          <StatusLabel tone="pending" text="출처 1곳" />
        )}
        {/* 출처 1곳은 승인 대기를 함께 뜻하므로 하나만 표시한다. */}
        {(!report.oneSource || tone !== "in_progress") && (
          <StatusLabel tone={tone} text={text} />
        )}
      </span>
      <div className="lct-actions">
        <button
          type="button"
          className={canApprove ? "soft" : ""}
          onClick={onOpen}
        >
          <FileText size={16} aria-hidden="true" />
          {canApprove ? "읽고 승인하기" : "리포트 보기"}
        </button>
        {report.current && (
          <a
            className="lct-report-link"
            href={reportUrl("/report.pdf", { group: report.group })}
          >
            <Download size={16} aria-hidden="true" />
            {report.held ? "확인용 PDF" : "PDF 내려받기"}
          </a>
        )}
      </div>
    </article>
  );
}
