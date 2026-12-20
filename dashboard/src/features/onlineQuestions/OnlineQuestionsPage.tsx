import { useState } from "react";
import { MessageSquare, Send } from "lucide-react";
import { dashboardMutation } from "../../shared/dashboardEvents";
import type {
  OnlineQuestion,
  StudentStatus,
} from "../../shared/types/dashboard";
import "./onlineQuestions.css";

function QuestionCard({
  question,
  connected,
}: {
  question: OnlineQuestion;
  connected: boolean;
}) {
  const [answer, setAnswer] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  async function sendAnswer() {
    if (sending || !connected || !answer.trim()) return;
    setSending(true);
    setError("");
    try {
      const response = await dashboardMutation("questions/answer", {
        id: question.id,
        text: answer.trim(),
      });
      if (response.status !== 200)
        throw Error(response.data.error || "답변 전송 실패");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "답변 전송 실패");
    } finally {
      setSending(false);
    }
  }
  return (
    <article className="lct-card lct-question-card">
      <div className="lct-question-meta">
        <strong>온라인 {question.seatNumber}번</strong>
        <time dateTime={question.askedAt}>
          {new Date(question.askedAt).toLocaleString("ko-KR")}
        </time>
        <span
          className={`lct-question-status ${question.answeredAt ? "answered" : "waiting"}`}
        >
          {question.answeredAt ? "답변 완료" : "답변 대기"}
        </span>
      </div>
      <p className="lct-question-text">{question.text}</p>
      {question.answeredAt ? (
        <div className="lct-question-answer">
          <strong>조교 답변</strong>
          <p>{question.answer}</p>
          <time dateTime={question.answeredAt}>
            {new Date(question.answeredAt).toLocaleString("ko-KR")}
          </time>
        </div>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void sendAnswer();
          }}
        >
          <label htmlFor={`answer-${question.id}`}>답변 작성</label>
          <textarea
            id={`answer-${question.id}`}
            rows={3}
            maxLength={2000}
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
            placeholder="수강생에게 전달할 답변을 입력하세요."
          />
          <div className="lct-question-actions">
            <small>질문을 보낸 연결에만 답변 전달</small>
            <button
              type="submit"
              disabled={!connected || sending || !answer.trim()}
            >
              <Send size={15} />
              {sending ? "전송 중" : "답변 보내기"}
            </button>
          </div>
          {error && (
            <p role="alert" className="lct-question-error">
              {error}
            </p>
          )}
        </form>
      )}
    </article>
  );
}

export default function OnlineQuestionsPage({
  questions,
  connected,
}: {
  questions: OnlineQuestion[];
  studentStatuses: Record<string, StudentStatus>;
  connected: boolean;
}) {
  const [filter, setFilter] = useState<"all" | "pending" | "answered">("all");
  const pendingCount = questions.filter(
    (question) => !question.answeredAt,
  ).length;
  const visibleQuestions = questions.filter(
    (question) =>
      filter === "all" ||
      (filter === "pending"
        ? !question.answeredAt
        : Boolean(question.answeredAt)),
  );
  return (
    <div className="lct-dashboard-page lct-questions-page">
      <header className="lct-page-heading">
        <div className="lct-page-title">
          <span className="lct-page-icon">
            <MessageSquare size={23} />
          </span>
          <div>
            <h2>온라인 질의응답</h2>
            <p>온라인 수강생의 질문을 확인하고 개별 답변을 전달합니다.</p>
          </div>
        </div>
      </header>
      {!connected && (
        <p role="status" className="lct-connection-notice">
          서버 연결 대기 중 · 답변 전송을 사용할 수 없습니다.
        </p>
      )}
      <div className="lct-question-filters" aria-label="질문 상태 필터">
        {(
          [
            ["all", `전체 ${questions.length}`],
            ["pending", `답변 대기 ${pendingCount}`],
            ["answered", `답변 완료 ${questions.length - pendingCount}`],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {!visibleQuestions.length ? (
        <section className="lct-card lct-question-empty">
          <MessageSquare size={30} />
          <strong>표시할 질문이 없습니다.</strong>
          <span>온라인 수강생이 질문을 보내면 여기에 표시됩니다.</span>
        </section>
      ) : (
        visibleQuestions.map((question) => (
          <QuestionCard
            key={question.id}
            question={question}
            connected={connected}
          />
        ))
      )}
    </div>
  );
}
