import {
  isCurrentHelpRequest,
  sortHelpRequests,
} from "../../features/helpRequests/utils/helpQueue";
import { dashboardEvents } from "../dashboardEvents";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  OnlineQuestion,
  HelpRequest,
  SeatLayoutSnapshot,
  ServerRun,
  StudentStatus,
} from "../types/dashboard";

const ACCEPTED_NOTICE_DURATION_MS = 6000;
const EMPTY_STUDENT_STATUSES: Record<string, StudentStatus> = {};

export type ConnectionStatus = "connecting" | "connected" | "disconnected";

export function useLiveDashboard() {
  const currentRunId = useRef<string | null>(null);
  const [seatLayout, setSeatLayout] = useState<SeatLayoutSnapshot | null>(null);
  const [studentStatuses, setStudentStatuses] = useState<
    Record<string, StudentStatus>
  >({});
  const [onlineQuestions, setOnlineQuestions] = useState<OnlineQuestion[]>([]);
  const [questionTags, setQuestionTags] = useState<string[]>([]);
  const [helpRequests, setHelpRequests] = useState<HelpRequest[]>([]);
  const [acceptedNotices, setAcceptedNotices] = useState<HelpRequest[]>([]);
  const [serverRun, setServerRun] = useState<ServerRun | null>(null);
  const [logRevision, setLogRevision] = useState(0);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("connecting");

  useEffect(() => {
    const events = dashboardEvents;
    let previousRequests: HelpRequest[] | null = null;
    let previousRunId: string | null = null;
    const noticeTimers = new Set<ReturnType<typeof setTimeout>>();
    const onConnect = () => {
      setConnectionStatus("connected");
    };
    const onDisconnect = () => {
      setConnectionStatus("disconnected");
      // 기존 화면 공유 컴포넌트의 세션 키만 유지한다.
      // 다른 기능에는 연결이 확인된 상태만 전달한다.
    };
    events.on("connect", onConnect);
    events.on("disconnect", onDisconnect);

    const onServerRun = (nextRun: ServerRun) => {
      if (previousRunId !== nextRun.id) {
        previousRequests = null;
        for (const timer of noticeTimers) clearTimeout(timer);
        noticeTimers.clear();
        setHelpRequests([]);
        setOnlineQuestions([]);
        setQuestionTags([]);
        setAcceptedNotices([]);
        setStudentStatuses({});
        setSeatLayout(null);
        previousRunId = nextRun.id;
        currentRunId.current = nextRun.id;
      }
      setServerRun(nextRun);
    };
    events.on("server-run", onServerRun);
    const onSeatLayout = (nextLayout: SeatLayoutSnapshot) => {
      setSeatLayout((current) =>
        current && current.revision > nextLayout.revision
          ? current
          : nextLayout,
      );
    };
    const onStudents = (students: (StudentStatus & { seatId: string })[]) => {
      setStudentStatuses(
        Object.fromEntries(
          students.map((student) => [student.seatId, student]),
        ),
      );
      setConnectionStatus("connected");
    };
    const onStudentsDelta = (delta: {
      upsert: (StudentStatus & { seatId: string })[];
      remove: string[];
    }) => {
      setStudentStatuses((previous) => {
        if (!delta.upsert.length && !delta.remove.length) return previous;
        const next = { ...previous };
        for (const seatId of delta.remove) delete next[seatId];
        for (const student of delta.upsert) next[student.seatId] = student;
        return next;
      });
    };
    const onOnlineQuestions = (questions: OnlineQuestion[]) =>
      setOnlineQuestions(questions);
    const onQuestionTags = (tags: string[]) => setQuestionTags(tags);
    const onOnlineQuestionChanged = (question: OnlineQuestion) => {
      setOnlineQuestions((previous) =>
        question.cancelled
          ? previous.filter((item) => item.id !== question.id)
          : previous.some((item) => item.id === question.id)
            ? previous.map((item) =>
                item.id === question.id ? question : item,
              )
            : [question, ...previous],
      );
    };
    const onHelpRequests = (nextRequests: HelpRequest[]) => {
      const previousPendingIds = new Set(
        previousRequests
          ?.filter((request) => request.status === "pending")
          .map((request) => request.id),
      );
      const newlyAccepted = nextRequests.filter(
        (request) =>
          previousPendingIds.has(request.id) &&
          (request.status === "in_progress" || request.status === "completed"),
      );
      const noLongerAccepted = new Set(
        nextRequests
          .filter(
            (request) =>
              request.status === "cancelled" || request.status === "pending",
          )
          .map((request) => request.id),
      );
      const acceptedIds = new Set(newlyAccepted.map((request) => request.id));
      // 취소/대기 제거, 최신 상태 반영, 신규 수락 알림 추가를 단일 업데이트로 합친다.
      setAcceptedNotices((notices) => {
        const updated = notices
          .filter(
            (notice) =>
              !noLongerAccepted.has(notice.id) && !acceptedIds.has(notice.id),
          )
          .map(
            (notice) =>
              nextRequests.find((request) => request.id === notice.id) ??
              notice,
          );
        return newlyAccepted.length ? [...newlyAccepted, ...updated] : updated;
      });
      previousRequests = nextRequests;
      setHelpRequests(nextRequests);

      setConnectionStatus("connected");
      if (newlyAccepted.length > 0) {
        const acceptedStarts = new Map(
          newlyAccepted.map((request) => [request.id, request.startedAt]),
        );
        const timer = setTimeout(() => {
          setAcceptedNotices((notices) =>
            notices.filter((request) => {
              return (
                !acceptedStarts.has(request.id) ||
                acceptedStarts.get(request.id) !== request.startedAt
              );
            }),
          );
          noticeTimers.delete(timer);
        }, ACCEPTED_NOTICE_DURATION_MS);
        noticeTimers.add(timer);
      }
    };
    const onActivityLogsChanged = () => {
      setLogRevision((revision) => revision + 1);
    };
    events.on("seat-layout", onSeatLayout);
    events.on("students", onStudents);
    events.on("students:delta", onStudentsDelta);
    events.on("online-questions", onOnlineQuestions);
    events.on("question-tags", onQuestionTags);
    events.on("online-question-changed", onOnlineQuestionChanged);
    events.on("help-requests", onHelpRequests);
    events.on("activity-logs-changed", onActivityLogsChanged);
    events.connect();
    return () => {
      events.off("seat-layout", onSeatLayout);
      events.off("students", onStudents);
      events.off("students:delta", onStudentsDelta);
      events.off("help-requests", onHelpRequests);
      events.off("online-questions", onOnlineQuestions);
      events.off("online-question-changed", onOnlineQuestionChanged);
      events.off("question-tags", onQuestionTags);
      events.off("activity-logs-changed", onActivityLogsChanged);
      events.off("server-run", onServerRun);
      events.off("connect", onConnect);
      events.off("disconnect", onDisconnect);
      events.disconnect();
      for (const timer of noticeTimers) clearTimeout(timer);
    };
  }, []);

  function applySavedSeatLayout(savedLayout: SeatLayoutSnapshot) {
    if (serverRun?.id !== currentRunId.current) return;
    setSeatLayout((current) =>
      current && current.revision > savedLayout.revision
        ? current
        : savedLayout,
    );
  }

  const verifiedStudentStatuses =
    connectionStatus === "connected" ? studentStatuses : EMPTY_STUDENT_STATUSES;
  const pendingHelpRequests = useMemo(
    () =>
      sortHelpRequests(
        helpRequests.filter(
          (request) =>
            request.status === "pending" &&
            isCurrentHelpRequest(
              request,
              verifiedStudentStatuses[request.seatId],
            ),
        ),
      ),
    [helpRequests, verifiedStudentStatuses],
  );
  return {
    onlineQuestions,
    questionTags,
    seatLayout,
    applySavedSeatLayout,
    studentStatuses: verifiedStudentStatuses,
    lastKnownStudentStatuses: studentStatuses,
    helpRequests,
    serverRun,
    logRevision,
    connectionStatus,
    pendingHelpRequests,
    acceptedNotices,
  };
}
