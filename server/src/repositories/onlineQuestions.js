import { randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import {
  appendJsonRecord,
  readJsonRecords,
  writeJsonRecords,
} from "../logging/jsonJournal.js";

// 질문 변경 이력을 재생하여 강의 분리와 요청 멱등성을 유지한다.
export function createOnlineQuestions(
  filePath = null,
  lectureId = null,
  runId = null,
) {
  const questions = new Map();
  const studentQuestions = new Map();
  const ownerKey = (student) =>
    JSON.stringify([student.clientId, student.seatId]);
  const requestsByOwner = new Map();
  const repliesByOwner = new Map();
  const outstandingByOwner = new Map();
  let outstanding = 0;
  function indexQuestion(question) {
    const previous = questions.get(question.id);
    const key = ownerKey(question);
    let ids = studentQuestions.get(key);
    if (!ids) studentQuestions.set(key, (ids = new Set()));
    ids.add(question.id);
    // 이력 재생과 신규 저장에 동일한 미답변 인덱스를 적용한다.
    const delta =
      Number(!question.answeredAt) -
      Number(Boolean(previous && !previous.answeredAt));
    outstanding += delta;
    outstandingByOwner.set(key, (outstandingByOwner.get(key) ?? 0) + delta);
    if (question.requestId) {
      let requests = requestsByOwner.get(key);
      if (!requests) requestsByOwner.set(key, (requests = new Map()));
      requests.set(question.requestId, question.id);
    }
    if (question.answeredAt && !question.cancelled && !previous?.answeredAt)
      repliesByOwner.set(key, (repliesByOwner.get(key) ?? 0) + 1);
    questions.set(question.id, question);
  }
  if (filePath) {
    const legacyPath = filePath.endsWith(".jsonl")
      ? filePath.slice(0, -1)
      : filePath;
    filePath = legacyPath.endsWith(".json")
      ? legacyPath + "l"
      : legacyPath + ".jsonl";
    if (!existsSync(filePath) && existsSync(legacyPath)) {
      const saved = JSON.parse(readFileSync(legacyPath, "utf8"));
      if (!Array.isArray(saved.questions))
        throw Error("Invalid question history");
      writeJsonRecords(
        filePath,
        saved.questions.map((question) => ({
          lectureId: saved.lectureId,
          runId: saved.runId,
          question,
        })),
      );
    }
    for (const record of readJsonRecords(filePath)) {
      if (record.lectureId === lectureId) indexQuestion(record.question);
    }
  }
  // 저장이 성공한 후 메모리의 질문 상태를 갱신한다.
  function commit(question) {
    if (filePath) {
      try {
        appendJsonRecord(filePath, { lectureId, runId, question });
      } catch {
        return false;
      }
    }
    indexQuestion(question);
    snapshotCache = null;
    studentSnapshotCache.delete(ownerKey(question));
    return true;
  }
  const publicQuestion = ({ clientId, requestId, ...question }) =>
    question.anonymous
      ? { ...question, seatId: "anonymous", seatNumber: 0 }
      : question;
  const own = (student) =>
    [...(studentQuestions.get(ownerKey(student)) ?? [])].map((id) =>
      questions.get(id),
    );
  // 변경이 없으면 전체 질문의 공개 형태를 다시 생성하지 않는다.
  let snapshotCache = null;
  const studentSnapshotCache = new Map();
  const MAX_CACHED_QUESTIONS = 500;
  function cachedStudentSnapshot(student) {
    const key = ownerKey(student);
    if (!studentSnapshotCache.has(key)) {
      const entries = own(student)
        .filter((q) => !q.cancelled)
        .map(publicQuestion)
        .reverse();
      // 긴 질문 이력은 중복 캐싱하지 않고 원본 인덱스에서 조회한다.
      if (entries.length > MAX_CACHED_QUESTIONS) return entries;
      studentSnapshotCache.set(key, entries);
      if (studentSnapshotCache.size > 128)
        studentSnapshotCache.delete(studentSnapshotCache.keys().next().value);
    }
    return studentSnapshotCache.get(key).map((question) => ({ ...question }));
  }
  return {
    snapshot: () => {
      if (questions.size > MAX_CACHED_QUESTIONS)
        return [...questions.values()]
          .filter((q) => !q.cancelled)
          .map(publicQuestion)
          .reverse();
      snapshotCache ??= [...questions.values()]
        .filter((q) => !q.cancelled)
        .map(publicQuestion)
        .reverse();
      return snapshotCache.map((question) => ({ ...question }));
    },
    forStudent: cachedStudentSnapshot,
    replyCount: (student) => repliesByOwner.get(ownerKey(student)) ?? 0,
    create(student, text, seatNumber, requestId, options = {}) {
      // 재시작 후에도 같은 요청 ID를 중복 등록하지 않는다.
      if (
        requestId !== undefined &&
        (typeof requestId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            requestId,
          ))
      )
        return { status: 400, error: "Invalid question request ID" };
      const existing =
        requestId &&
        questions.get(requestsByOwner.get(ownerKey(student))?.get(requestId));
      if (existing)
        return existing.text === text?.trim?.() &&
          existing.kind === options.kind &&
          Boolean(existing.anonymous) === Boolean(options.anonymous)
          ? { status: 200, question: publicQuestion(existing) }
          : { status: 409, error: "Question request ID already used" };
      if (typeof text !== "string" || !text.trim() || text.trim().length > 1000)
        return { status: 400, error: "질문은 1~1000자로 입력하세요." };
      if (
        (outstandingByOwner.get(ownerKey(student)) ?? 0) >= 100 ||
        outstanding >= 500
      )
        return {
          status: 409,
          error: "현재 강의의 질문 등록 한도에 도달했습니다.",
        };
      const question = {
        id: randomUUID(),
        runId,
        requestId,
        clientId: student.clientId,
        seatId: student.seatId,
        seatNumber,
        text: text.trim(),
        ...(options.kind
          ? {
              kind: options.kind,
              anonymous: options.anonymous === true,
              attached: options.attached === true,
            }
          : {}),
        askedAt: new Date().toISOString(),
        answer: null,
        answeredAt: null,
      };
      if (!commit(question))
        return { status: 503, error: "질문 저장 실패. 다시 시도하세요." };
      return { status: 200, question: publicQuestion(question) };
    },
    cancel(student, id) {
      const item = questions.get(id);
      if (!item || ownerKey(item) !== ownerKey(student))
        return { status: 404, error: "질문을 찾을 수 없어요." };
      if (item.answeredAt)
        return { status: 409, error: "이미 처리한 질문이에요." };
      const cancelled = {
        ...item,
        answeredAt: new Date().toISOString(),
        cancelled: true,
      };
      if (!commit(cancelled))
        return { status: 503, error: "취소하지 못했어요." };
      return { status: 200, question: publicQuestion(cancelled) };
    },
    answer(id, text) {
      const question = questions.get(id);
      if (!question) return { status: 404, error: "질문을 찾을 수 없습니다." };
      // 응답 유실 후 동일한 답변을 재전송해도 저장과 알림을 중복하지 않는다.
      if (question.answeredAt)
        return typeof text === "string" && question.answer === text.trim()
          ? { status: 200, question: publicQuestion(question), replayed: true }
          : { status: 409, error: "이미 답변한 질문입니다." };
      if (typeof text !== "string" || !text.trim() || text.trim().length > 2000)
        return { status: 400, error: "답변은 1~2000자로 입력하세요." };
      const answered = {
        ...question,
        answer: text.trim(),
        answeredAt: new Date().toISOString(),
      };
      if (!commit(answered))
        return { status: 503, error: "답변 저장 실패. 다시 시도하세요." };
      return { status: 200, question: publicQuestion(answered) };
    },
  };
}
