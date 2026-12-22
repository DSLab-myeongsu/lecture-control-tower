import { ChartNoAxesCombined, Download } from "lucide-react";
import { LectureSignals } from "../../shared/components/LectureSignals";
import type {
  HelpRequest,
  OnlineQuestion,
  StudentStatus,
} from "../../shared/types/dashboard";
import "./lectureAnalysis.css";

export default function LectureAnalysisPage({
  studentStatuses,
  onlineQuestions,
  helpRequests,
  connectionStatus,
}: {
  studentStatuses: Record<string, StudentStatus>;
  onlineQuestions: OnlineQuestion[];
  helpRequests: HelpRequest[];
  connectionStatus: string;
}) {
  const practice = onlineQuestions.filter((q) => q.kind !== "professor");
  const professor = onlineQuestions.filter((q) => q.kind === "professor");
  const waiting = onlineQuestions.filter((q) => !q.answeredAt);
  const calls = helpRequests.filter((h) => h.status !== "cancelled");
  const completed = calls.filter((h) => h.status === "completed");
  const started = calls.filter((h) => h.startedAt);
  const seconds = started.length
    ? Math.round(
        started.reduce(
          (n, h) =>
            n +
            Math.max(0, Date.parse(h.startedAt!) - Date.parse(h.requestedAt)),
          0,
        ) /
          1000 /
          started.length,
      )
    : null;
  const summary = [
    ["지원 완료", completed.length + " / " + calls.length + "건"],
    [
      "평균 대기 시간",
      seconds === null
        ? "—"
        : Math.floor(seconds / 60) + "분 " + (seconds % 60) + "초",
    ],
    ["실습 질문", practice.length + "건"],
    ["교수님 질문", professor.length + "건"],
  ];
  const topics = new Map<string, number>();
  for (const q of onlineQuestions) {
    const terms = q.text.toLowerCase().match(/[가-힣a-z0-9+#.]{2,}/g) ?? [];
    for (const term of new Set(terms))
      if (
        ![
          "어떻게",
          "있나요",
          "해주세요",
          "무엇인가요",
          "되나요",
          "알려주세요",
          "궁금합니다",
        ].includes(term)
      )
        topics.set(term, (topics.get(term) ?? 0) + 1);
  }
  const frequent = [...topics]
    .filter(([, n]) => n > 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);
  const pending = waiting.map(
    (q) => (q.kind === "professor" ? "교수님" : "실습") + " · " + q.text,
  );
  function download() {
    const report = [
      "강의 운영 요약",
      new Date().toLocaleString("ko-KR"),
      ...summary.map((r) => r.join("  ")),
      "오류 관련 지원 " + completed.filter((h) => h.errorRelated).length + "건",
      "반복 단어",
      ...frequent.map(([term, n]) => term + "  " + n + "건"),
      "답변 대기 " + pending.length + "건",
      ...pending,
    ];
    const url = URL.createObjectURL(
      new Blob(["\uFEFF" + report.join("\r\n")], {
        type: "text/plain;charset=utf-8",
      }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "강의 운영 요약.txt";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <div className="lct-dashboard-page">
      <header className="lct-page-heading">
        <div className="lct-page-title">
          <span className="lct-page-icon">
            <ChartNoAxesCombined size={23} />
          </span>
          <div>
            <h2>강의 분석</h2>
            <p>현재 서버 실행 중 접수한 호출과 질문을 집계해요.</p>
          </div>
        </div>
        <button
          className="report-export"
          onClick={download}
          disabled={connectionStatus !== "connected"}
        >
          <Download size={16} />
          요약 저장
        </button>
      </header>
      {connectionStatus === "connected" ? (
        <LectureSignals students={studentStatuses} />
      ) : (
        <p role="status">서버 연결 대기 중</p>
      )}
      <section className="report-grid">
        {summary.map(([label, value]) => (
          <div key={label} className="lct-card">
            <span>{label}</span>
            <strong>{value}</strong>
          </div>
        ))}
      </section>
      <section className="lct-card report-detail">
        <h3>지원 현황</h3>
        <p>
          완료한 지원 중 오류 관련{" "}
          {completed.filter((h) => h.errorRelated).length}건 · 대기 시간은
          지원을 시작한 {started.length}건 기준이에요.
        </p>
      </section>
      <section className="lct-card report-detail">
        <h3>여러 질문에 나온 단어</h3>
        {frequent.length ? (
          frequent.map(([term, n]) => (
            <span className="report-topic" key={term}>
              {term} · {n}건
            </span>
          ))
        ) : (
          <p>두 건 이상의 질문에서 반복된 단어가 아직 없어요.</p>
        )}
      </section>
      <section className="lct-card report-detail">
        <h3>답변 대기 · {waiting.length}건</h3>
        {!pending.length && <p>대기 중인 질문이 없어요.</p>}
        {waiting.map((q, i) => (
          <a
            key={q.id}
            href={q.kind === "professor" ? "#professor" : "#online-questions"}
          >
            {pending[i]}
          </a>
        ))}
      </section>
    </div>
  );
}
