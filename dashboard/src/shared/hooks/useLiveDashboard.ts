import {
  isCurrentHelpRequest,
  sortHelpRequests,
} from "../../features/helpRequests/utils/helpQueue";
import { dashboardEvents } from "../dashboardEvents";
import { useEffect, useRef, useState } from "react";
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
    const onDisconnect = () => {
      setConnectionStatus("disconnected");
      // 기존 화면 공유 컴포넌트의 세션 키만 유지한다.
      // 다른 기능에는 연결이 확인된 상태만 전달한다.
    };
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
    events.on("seat-layout", (nextLayout: SeatLayoutSnapshot) => {
      setSeatLayout((current) =>
        current && current.revision > nextLayout.revision
          ? current
          : nextLayout,
      );
    });
    events.on(
      "students",
      (students: (StudentStatus & { seatId: string })[]) => {
        setStudentStatuses(
          Object.fromEntries(
            students.map((student) => [student.seatId, student]),
          ),
        );
        setConnectionStatus("connected");
      },
    );
    events.on(
      "students:delta",
      (delta: {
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
      },
    );
    events.on("online-questions", (questions: OnlineQuestion[]) =>
      setOnlineQuestions(questions),
    );
    events.on("question-tags", (tags: string[]) => setQuestionTags(tags));
    events.on("online-question-changed", (question: OnlineQuestion) => {
      setOnlineQuestions((previous) =>
        question.cancelled
          ? previous.filter((item) => item.id !== question.id)
          : previous.some((item) => item.id === question.id)
            ? previous.map((item) =>
                item.id === question.id ? question : item,
              )
            : [question, ...previous],
      );
    });
    events.on("help-requests", (nextRequests: HelpRequest[]) => {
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
      if (noLongerAccepted.size)
        setAcceptedNotices((notices) =>
          notices.filter((request) => !noLongerAccepted.has(request.id)),
        );
      // 지원 완료가 알림 유지 시간 내 발생하면 기존 지원 시작 알림을 최신 상태로 바꾼다.
      setAcceptedNotices((notices) =>
        notices.map(
          (notice) =>
            nextRequests.find((request) => request.id === notice.id) ?? notice,
        ),
      );
      previousRequests = nextRequests;
      setHelpRequests(nextRequests);

      setConnectionStatus("connected");
      if (newlyAccepted.length > 0) {
        const acceptedIds = new Set(newlyAccepted.map((request) => request.id));
        setAcceptedNotices((notices) => [
          ...newlyAccepted,
          ...notices.filter((notice) => !acceptedIds.has(notice.id)),
        ]);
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
    });
    events.on("activity-logs-changed", () => {
      setLogRevision((revision) => revision + 1);
    });
    events.connect();
    return () => {
      for (const event of [
        "seat-layout",
        "students",
        "students:delta",
        "help-requests",
        "online-questions",
        "online-question-changed",
        "question-tags",
        "activity-logs-changed",
      ])
        events.off(event);
      events.off("server-run", onServerRun);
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
  const pendingHelpRequests = sortHelpRequests(
    helpRequests.filter(
      (request) =>
        request.status === "pending" &&
        isCurrentHelpRequest(request, verifiedStudentStatuses[request.seatId]),
    ),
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
