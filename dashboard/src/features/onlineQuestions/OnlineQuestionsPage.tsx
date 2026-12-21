import { useState } from "react";
import { GraduationCap, MessageSquare, Send } from "lucide-react";
import { dashboardMutation } from "../../shared/dashboardEvents";
import type {
  OnlineQuestion,
  StudentStatus,
} from "../../shared/types/dashboard";
import "./onlineQuestions.css";
import { Attachment } from "../../shared/Floating";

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
  async function sendAnswer(spoken = false) {
    if (sending || !connected || (!spoken && !answer.trim())) return;
    setSending(true);
    setError("");
    try {
      const response = await dashboardMutation("questions/answer", {
        id: question.id,
        text: spoken ? "수업 중 구두로 답변했어요." : answer.trim(),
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
        <strong>
          {question.anonymous
            ? "익명"
            : (question.seatId.startsWith("online-") ? "온라인 " : "현장 ") +
              question.seatNumber +
              "번"}
        </strong>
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
      {question.attached && !question.answeredAt && (
        <Attachment id={question.id} />
      )}
      {question.answeredAt ? (
        <div className="lct-question-answer">
          <strong>
            {question.kind === "professor" ? "교수님 답변" : "조교 답변"}
          </strong>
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
            {question.kind === "professor" ? (
              <button
                type="button"
                disabled={!!answer.trim() || !connected || sending}
                onClick={() => void sendAnswer(true)}
              >
                구두 답변 완료
              </button>
            ) : (
              <small>질문한 수강생에게만 답변이 전달돼요.</small>
            )}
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
  professor,
  connected,
}: {
  questions: OnlineQuestion[];
  professor: boolean;
  studentStatuses: Record<string, StudentStatus>;
  connected: boolean;
}) {
  const [filter, setFilter] = useState<"all" | "pending" | "answered">("all");
  const Icon = professor ? GraduationCap : MessageSquare;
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
            <Icon size={23} />
          </span>
          <div>
            <h2>{professor ? "교수님 질문" : "실습 질문"}</h2>
            <p>
              {professor
                ? "강의 내용과 업무 적용에 관한 질문이에요. 익명 질문은 좌석을 표시하지 않아요."
                : "현장과 온라인 수강생의 실습 질문에 답변해 주세요."}
            </p>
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
          <Icon size={30} />
          <strong>
            {filter === "all"
              ? "아직 질문이 없어요"
              : filter === "pending"
                ? "답변을 기다리는 질문이 없어요"
                : "아직 답변한 질문이 없어요"}
          </strong>
          <span>
            {filter === "all"
              ? professor
                ? "교수님께 보낸 질문은 여기에 모여요."
                : "현장과 온라인 수강생의 실습 질문이 여기에 모여요."
              : "전체 탭에서 다른 질문을 확인해 보세요."}
          </span>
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
