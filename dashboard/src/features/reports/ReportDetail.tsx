import { ArrowLeft, Download, ExternalLink, TriangleAlert } from "lucide-react";
import { EmptyState } from "../../shared/components/EmptyState";
import { PageHeading, Paper, StatusLabel } from "./ReportParts";
import { formatTime, receivers } from "./reportView";
import {
  reportUrl,
  useReportData,
  type ReportDetailData,
  type ReportSource,
} from "./reportsApi";

export default function ReportDetail({
  group,
  sending,
  onBack,
  onApprove,
}: {
  group: string;
  sending: boolean;
  onBack: () => void;
  onApprove: (report: ReportDetailData) => void;
}) {
  // 읽는 동안 내용이 바뀌지 않도록 자동으로 갱신하지 않는다.
  const { data: report, error } = useReportData<ReportDetailData>(
    reportUrl("/report", { group }),
  );
  return (
    <>
      <PageHeading
        title={report?.answered.join(" · ") ?? "리포트"}
        description={
          report
            ? `${report.level} 수준 · 받는 수강생 ${receivers(report.learners)} · ${formatTime(report.createdAt)}에 만듦`
            : "리포트를 불러오는 중입니다."
        }
      >
        <div className="lct-actions">
          <button type="button" onClick={onBack}>
            <ArrowLeft size={16} aria-hidden="true" />
            목록으로
          </button>
        </div>
      </PageHeading>
      {error && (
        <p className="lct-connection-notice" role="alert">
          <TriangleAlert size={16} aria-hidden="true" />
          {error}
        </p>
      )}
      {report && (
        <div className="lct-report-detail">
          <section className="lct-card lct-report-sheet">
            {report.current ? (
              <Paper
                src={reportUrl("/report.html", {
                  group,
                  createdAt: report.createdAt,
                })}
                title="리포트 내용"
              />
            ) : (
              <EmptyState title="강의 자료가 바뀌어 다시 만들어야 합니다.">
                '강의 자료 관리'에서 다시 만들 수 있습니다.
              </EmptyState>
            )}
          </section>
          <aside className="lct-report-checks" aria-label="확인할 내용">
            {report.current && report.oneSources.length > 0 && (
              <OneSources items={report.oneSources} />
            )}
            <Approval
              report={report}
              sending={sending}
              onApprove={() => onApprove(report)}
            />
            <section className="lct-card">
              <div className="lct-section-heading">
                <h3>검증에서 걸린 문제</h3>
                <StatusLabel
                  tone={report.problems.length ? "pending" : "completed"}
                  text={
                    report.problems.length
                      ? `${report.problems.length}개`
                      : "걸린 문제 없음"
                  }
                />
              </div>
              {report.problems.length > 0 && (
                <ul>
                  {report.problems.map((problem, index) => (
                    <li key={index}>
                      <strong>{problem.slot}</strong>
                      <p>{problem.text}</p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section className="lct-card">
              <div className="lct-section-heading">
                <h3>사례와 출처</h3>
              </div>
              <p className="lct-report-hint">
                리포트에 쓴 문장이 원문과 같은 뜻인지 확인해 주세요.
              </p>
              <Sources sources={report.sources} />
              {report.others.length > 0 && (
                <details>
                  <summary>
                    글을 쓸 때 참고한 다른 자료 {report.others.length}개
                  </summary>
                  <Sources sources={report.others} />
                </details>
              )}
            </section>
          </aside>
        </div>
      )}
    </>
  );
}

function OneSources({ items }: { items: ReportDetailData["oneSources"] }) {
  return (
    <section className="lct-card">
      <div className="lct-section-heading">
        <h3>출처가 1곳뿐인 내용</h3>
        <StatusLabel tone="pending" text="출처 1곳" />
      </div>
      <p>
        다른 출처를 더 찾았지만 없었습니다. 출처를 열어 믿을 만한 곳인지,
        리포트의 내용이 원문과 맞는지 확인한 뒤 승인해 주세요. 이 표시는
        수강생의 PDF에는 나오지 않습니다.
      </p>
      {items.map((item) => (
        <div key={item.slot} className="lct-report-one-source">
          <strong>{item.slot}</strong>
          <p>{item.reason}</p>
          <Sources sources={item.sources} />
        </div>
      ))}
    </section>
  );
}

function Approval({
  report,
  sending,
  onApprove,
}: {
  report: ReportDetailData;
  sending: boolean;
  onApprove: () => void;
}) {
  if (!report.current)
    return (
      <section className="lct-card">
        <div className="lct-section-heading">
          <h3>
            {report.held ? "승인할 수 없습니다" : "더 이상 나가지 않습니다"}
          </h3>
          <StatusLabel tone="cancelled" text="다시 만들기 필요" />
        </div>
        <p>이 리포트를 쓴 뒤 강의 내용이 바뀌었습니다.</p>
      </section>
    );
  return (
    <section className="lct-card">
      <div className="lct-section-heading">
        <h3>{report.held ? "승인" : "승인한 리포트"}</h3>
        <StatusLabel
          tone={report.held ? "in_progress" : "completed"}
          text={report.held ? "승인 대기" : "승인 완료"}
        />
      </div>
      {report.approvedAt && (
        <p>{formatTime(report.approvedAt)}에 승인했습니다.</p>
      )}
      {report.held && (
        <p>
          {report.learners.length
            ? `승인하면 ${report.learners.join(", ")}에게 줄 PDF가 만들어집니다. 승인하지 않으면 요약본을 받습니다.`
            : "지금 받은 설문에 이 그룹의 수강생이 없습니다. 승인하면 다음에 같은 답을 낸 수강생에게 나갑니다."}
        </p>
      )}
      <div className="lct-actions">
        {report.held && (
          <button
            type="button"
            className="primary"
            disabled={sending}
            onClick={onApprove}
          >
            {sending ? "PDF를 만드는 중" : "승인하기"}
          </button>
        )}
        <a
          className="lct-report-link"
          href={reportUrl("/report.pdf", { group: report.group })}
        >
          <Download size={16} aria-hidden="true" />
          {report.held ? "확인용 PDF 내려받기" : "PDF 내려받기"}
        </a>
      </div>
      {report.held && (
        <p className="lct-report-hint">
          승인 전 PDF에는 '배포 전' 표시가 붙습니다.
        </p>
      )}
    </section>
  );
}

function Sources({ sources }: { sources: ReportSource[] }) {
  return (
    <ul>
      {sources.map((source, index) => (
        <li key={index}>
          {source.label && (
            <span className="lct-report-label">{source.label}</span>
          )}
          {source.sentence && (
            <>
              <strong>{source.organization}</strong>
              <p>{source.sentence}</p>
            </>
          )}
          <blockquote>“{source.quote}”</blockquote>
          {source.url ? (
            <a href={source.url} target="_blank" rel="noopener noreferrer">
              {source.name}
              <ExternalLink size={12} aria-hidden="true" />
            </a>
          ) : (
            <small>{source.name}</small>
          )}
          <small>{source.published}</small>
        </li>
      ))}
    </ul>
  );
}
