import { seatNumberText } from "../../../../shared/seat-number.mjs";
import { useState } from "react";
import { Presentation, MessageSquare, Eye, EyeOff } from "lucide-react";
import { dashboardMutation } from "../../shared/dashboardEvents";
import type { OnlineQuestion } from "../../shared/types/dashboard";
import "./onlineQuestions.css";
import { StudentAttachment } from "../../shared/components/StudentAttachment";
import { QuestionTags } from "./QuestionTags";

function QuestionCard({
  question,
  connected,
  availableTags,
}: {
  question: OnlineQuestion;
  connected: boolean;
  availableTags: string[];
}) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [answerText, setAnswerText] = useState("");
  const professor = question.kind === "professor";
  async function present() {
    if (sending || !connected) return;
    setSending(true);
    setError("");
    try {
      const response = await dashboardMutation("questions/present", {
        id: question.id,
        presented: !question.presentedAt,
        expectedRevision: question.presentationRevision ?? 0,
      });
      if (response.status !== 200)
        throw Error(
          response.data.error || "질문 표시 상태를 변경하지 못했습니다.",
        );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "질문 전달 실패");
    } finally {
      setSending(false);
    }
  }
  async function answer() {
    if (sending || !connected || !answerText.trim() || question.answeredAt)
      return;
    setSending(true);
    setError("");
    try {
      const response = await dashboardMutation("questions/answer", {
        id: question.id,
        text: answerText.trim(),
      });
      if (response.status !== 200)
        throw Error(response.data.error || "답변을 전송하지 못했습니다.");
      setAnswerText("");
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
              seatNumberText(question.seatId, question.seatNumber) +
              "번"}
        </strong>
        <time dateTime={question.askedAt}>
          {new Date(question.askedAt).toLocaleString("ko-KR")}
        </time>
        <span
          className={`lct-question-status ${question.answeredAt || (professor && question.presentedAt) ? "answered" : "waiting"}`}
        >
          {professor
            ? question.answeredAt
              ? "답변 완료"
              : question.presentedAt
                ? "교수님 플로팅 표시 중"
                : "전달 대기"
            : question.answeredAt
              ? "답변 완료"
              : "답변 대기"}
        </span>
      </div>
      <p className="lct-question-text">{question.text}</p>
      {!professor && (
        <QuestionTags
          question={question}
          availableTags={availableTags}
          connected={connected}
        />
      )}
      {question.attached && !question.answeredAt && (
        <StudentAttachment id={question.id} />
      )}
      {professor ? (
        <div className="lct-question-presentation">
          <small>
            {question.answeredAt
              ? "교수님이 답변을 완료한 질문입니다."
              : question.presentedAt
                ? "교수님 플로팅에 이 질문이 표시됩니다."
                : "전달할 질문을 선택하면 교수님 플로팅에 표시됩니다."}
          </small>
          {!question.answeredAt && (
            <button
              type="button"
              disabled={!connected || sending}
              aria-pressed={Boolean(question.presentedAt)}
              onClick={() => void present()}
            >
              {question.presentedAt ? <EyeOff size={15} /> : <Eye size={15} />}
              {sending
                ? "변경 중"
                : question.presentedAt
                  ? "표시 해제"
                  : "교수님께 표시"}
            </button>
          )}
          {error && (
            <p role="alert" className="lct-question-error">
              {error}
            </p>
          )}
        </div>
      ) : question.answeredAt ? (
        <div className="lct-question-answer">
          <strong>조교 답변</strong>
          <p>{question.answer}</p>
          <time dateTime={question.answeredAt}>
            {new Date(question.answeredAt).toLocaleString("ko-KR")}
          </time>
        </div>
      ) : (
        <form
          className="lct-question-reply"
          onSubmit={(event) => {
            event.preventDefault();
            void answer();
          }}
        >
          <label htmlFor={`reply-${question.id}`}>조교 답변</label>
          <textarea
            id={`reply-${question.id}`}
            value={answerText}
            onChange={(event) => setAnswerText(event.target.value)}
            maxLength={2000}
            rows={3}
            placeholder="수강생에게 전달할 답변을 입력하세요."
            disabled={sending || !connected}
          />
          <button
            type="submit"
            disabled={sending || !connected || !answerText.trim()}
          >
            {sending ? "전송 중" : "답변 전송"}
          </button>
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
  availableTags = [],
}: {
  questions: OnlineQuestion[];
  professor: boolean;
  connected: boolean;
  availableTags?: string[];
}) {
  const [filter, setFilter] = useState<
    "all" | "pending" | "answered" | "presented" | "classified" | "unanswered"
  >("all");
  const Icon = professor ? Presentation : MessageSquare;
  const pendingCount = questions.filter((question) =>
    professor
      ? !question.answeredAt && !question.presentedAt
      : !question.tags?.length,
  ).length;
  const visibleQuestions = questions.filter(
    (question) =>
      filter === "all" ||
      (filter === "unanswered" && !question.answeredAt) ||
      (filter === "presented" &&
        Boolean(question.presentedAt) &&
        !question.answeredAt) ||
      (filter === "classified" && Boolean(question.tags?.length)) ||
      (filter === "pending"
        ? professor
          ? !question.answeredAt && !question.presentedAt
          : !question.tags?.length
        : filter === "answered" && Boolean(question.answeredAt)),
  );
  return (
    <div className="lct-dashboard-page lct-questions-page">
      <header className="lct-page-heading">
        <div className="lct-page-title">
          <span className="lct-page-icon">
            <Icon size={23} />
          </span>
          <div>
            <h2>{professor ? "강사 질문" : "조교 질문"}</h2>
            <p>
              {professor
                ? "수강생의 질문을 검토하고 교수님 플로팅에 표시해요."
                : "현장과 온라인 수강생의 실습 질문을 확인하고 답변하거나 태그로 분류해요."}
            </p>
          </div>
        </div>
      </header>
      {!connected && (
        <p role="status" className="lct-connection-notice">
          서버 연결 대기 중 · 질문을 수정하거나 전달할 수 없습니다.
        </p>
      )}
      <div className="lct-question-filters" aria-label="질문 상태 필터">
        {(
          [
            ["all", `전체 ${questions.length}`],
            [
              "pending",
              professor
                ? `전달 대기 ${pendingCount}`
                : `미분류 ${pendingCount}`,
            ],
            ...(professor
              ? [
                  [
                    "presented",
                    `표시 중 ${questions.filter((q) => q.presentedAt && !q.answeredAt).length}`,
                  ] as const,
                  [
                    "answered",
                    `답변 완료 ${questions.filter((q) => q.answeredAt).length}`,
                  ] as const,
                ]
              : [
                  [
                    "classified",
                    `분류됨 ${questions.length - pendingCount}`,
                  ] as const,
                  [
                    "unanswered",
                    `답변 대기 ${questions.filter((q) => !q.answeredAt).length}`,
                  ] as const,
                  [
                    "answered",
                    `답변 완료 ${questions.filter((q) => q.answeredAt).length}`,
                  ] as const,
                ]),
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
                ? professor
                  ? "전달을 기다리는 질문이 없어요"
                  : "미분류 질문이 없어요"
                : professor && filter === "presented"
                  ? "표시 중인 질문이 없어요"
                  : "해당 상태의 질문이 없어요"}
          </strong>
          <span>
            {filter === "all"
              ? professor
                ? "강사에게 보낸 질문은 여기에 모여요."
                : "현장과 온라인 수강생의 조교 질문이 여기에 모여요."
              : "전체 탭에서 다른 질문을 확인해 보세요."}
          </span>
        </section>
      ) : (
        visibleQuestions.map((question) => (
          <QuestionCard
            key={question.id}
            question={question}
            connected={connected}
            availableTags={availableTags}
          />
        ))
      )}
    </div>
  );
}
