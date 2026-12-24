import type { HelpRequest, OnlineQuestion } from "../../shared/types/dashboard";

const commonTerms = new Set([
  "어떻게",
  "있나요",
  "해주세요",
  "무엇인가요",
  "되나요",
  "알려주세요",
  "궁금합니다",
]);

export function summarizeLecture(
  onlineQuestions: OnlineQuestion[],
  helpRequests: HelpRequest[],
) {
  const practiceCount = onlineQuestions.filter(
    (question) => question.kind !== "professor",
  ).length;
  const professorCount = onlineQuestions.length - practiceCount;
  const waiting = onlineQuestions.filter(
    (question) =>
      !question.answeredAt &&
      (question.kind !== "professor" || !question.presentedAt),
  );
  const calls = helpRequests.filter(
    (request) => request.status !== "cancelled",
  );
  const completed = calls.filter((request) => request.status === "completed");
  const started = calls.filter((request) => request.startedAt);
  const seconds = started.length
    ? Math.round(
        started.reduce(
          (total, request) =>
            total +
            Math.max(
              0,
              Date.parse(request.startedAt!) - Date.parse(request.requestedAt),
            ),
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
    ["조교 질문", practiceCount + "건"],
    ["강사 질문", professorCount + "건"],
  ];
  const topics = new Map<string, number>();
  for (const question of onlineQuestions) {
    const terms =
      question.text.toLowerCase().match(/[가-힣a-z0-9+#.]{2,}/g) ?? [];
    // 같은 질문에서 반복된 단어는 한 번만 집계한다.
    for (const term of new Set(terms))
      if (!commonTerms.has(term)) topics.set(term, (topics.get(term) ?? 0) + 1);
  }
  const frequent = [...topics]
    .filter(([, count]) => count > 1)
    .sort((first, second) => second[1] - first[1])
    .slice(0, 10);
  const pending = waiting.map(
    (question) =>
      (question.kind === "professor" ? "강사" : "실습") + " · " + question.text,
  );
  return {
    summary,
    frequent,
    waiting,
    pending,
    errorRelatedCount: completed.filter((request) => request.errorRelated)
      .length,
    startedCount: started.length,
  };
}
