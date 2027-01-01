import { seatNumberText } from "../../../../shared/seat-number.mjs";
import { useState } from "react";
import { ChevronUp, Eye, EyeOff } from "lucide-react";
import { dashboardMutation } from "../../shared/dashboardEvents";
import type { OnlineQuestion } from "../../shared/types/dashboard";
import "./onlineQuestions.css";
import { EmptyState } from "../../shared/components/EmptyState";
import { formatClock } from "../../shared/formatTime";
import { StudentAttachment } from "../../shared/components/StudentAttachment";
import { QuestionTags } from "./QuestionTags";

function QuestionCard({
  question,
  connected,
  availableTags,
  isOpen,
  onToggle,
}: {
  question: OnlineQuestion;
  connected: boolean;
  availableTags: string[];
  isOpen: boolean;
  onToggle: () => void;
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
  const isReplying = !professor && !question.answeredAt && isOpen;
  const attachment = question.attached && !question.answeredAt && (
    <StudentAttachment id={question.id} />
  );
  const errorMessage = error && (
    <p role="alert" className="lct-question-error">
      {error}
    </p>
  );
  return (
    <article className={`lct-question-card ${isReplying ? "open" : ""}`}>
      <div className="lct-question-content">
        <div className="lct-question-meta">
          <strong>
            {question.anonymous
              ? "익명"
              : (question.seatId.startsWith("online-") ? "온라인 " : "현장 ") +
                seatNumberText(question.seatId, question.seatNumber) +
                "번"}
          </strong>
          <time
            dateTime={question.askedAt}
            title={new Date(question.askedAt).toLocaleString("ko-KR")}
          >
            {formatClock(question.askedAt)}
          </time>
          {!professor && (
            <QuestionTags
              question={question}
              availableTags={availableTags}
              connected={connected}
            />
          )}
        </div>
        <p className="lct-question-text">{question.text}</p>
        {!professor && question.answeredAt && (
          <p className="lct-question-answer">
            <strong>조교 답변</strong> {question.answer}{" "}
            <time
              dateTime={question.answeredAt}
              title={new Date(question.answeredAt).toLocaleString("ko-KR")}
            >
              {formatClock(question.answeredAt)}
            </time>
          </p>
        )}
      </div>
      <div className="lct-question-side lct-actions">
        {!isReplying && attachment}
        <span
          className={`lct-request-status ${question.answeredAt ? "completed" : professor && question.presentedAt ? "presented" : "pending"}`}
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
        {!question.answeredAt &&
          (professor ? (
            <button
              type="button"
              className={question.presentedAt ? "" : "soft"}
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
          ) : isReplying ? (
            <button
              type="button"
              className="lct-row-toggle"
              aria-label="답변 입력 접기"
              aria-expanded={true}
              onClick={onToggle}
            >
              <ChevronUp size={17} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className="soft"
              aria-expanded={false}
              onClick={onToggle}
            >
              답변하기
            </button>
          ))}
      </div>
      {professor && errorMessage}
      {isReplying && (
        <form
          className="lct-question-reply"
          onSubmit={(event) => {
            event.preventDefault();
            void answer();
          }}
        >
          <textarea
            aria-label="조교 답변"
            value={answerText}
            onChange={(event) => setAnswerText(event.target.value)}
            maxLength={2000}
            rows={3}
            placeholder="수강생에게 전달할 답변을 입력하세요."
            disabled={sending || !connected}
          />
          {errorMessage}
          <div className="lct-actions">
            {attachment}
            <button
              type="submit"
              className="primary"
              disabled={sending || !connected || !answerText.trim()}
            >
              {sending ? "전송 중" : "답변 전송"}
            </button>
          </div>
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
  // 한 번에 하나의 질문만 펼쳐 답변을 입력한다.
  const [openId, setOpenId] = useState<string | null>(null);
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
        <h2>{professor ? "강사 질문" : "조교 질문"}</h2>
      </header>
      {!connected && (
        <p role="status" className="lct-connection-notice">
          서버 연결 대기 중 · 질문을 수정하거나 전달할 수 없습니다.
        </p>
      )}
      <div className="lct-question-toolbar">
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
        {professor && <p>전달할 질문을 선택하면 교수님 플로팅에 표시됩니다.</p>}
      </div>
      {!visibleQuestions.length ? (
        <EmptyState
          title={
            filter === "all"
              ? "아직 질문이 없어요"
              : filter === "pending"
                ? professor
                  ? "전달을 기다리는 질문이 없어요"
                  : "미분류 질문이 없어요"
                : professor && filter === "presented"
                  ? "표시 중인 질문이 없어요"
                  : "해당 상태의 질문이 없어요"
          }
        >
          {filter === "all"
            ? professor
              ? "강사에게 보낸 질문은 여기에 모여요."
              : "현장과 온라인 수강생의 조교 질문이 여기에 모여요."
            : "전체 탭에서 다른 질문을 확인해 보세요."}
        </EmptyState>
      ) : (
        <section
          className="lct-card lct-question-list"
          aria-label={professor ? "강사 질문 목록" : "조교 질문 목록"}
        >
          {visibleQuestions.map((question) => (
            <QuestionCard
              key={question.id}
              question={question}
              connected={connected}
              availableTags={availableTags}
              isOpen={openId === question.id}
              onToggle={() =>
                setOpenId(openId === question.id ? null : question.id)
              }
            />
          ))}
        </section>
      )}
    </div>
  );
}
