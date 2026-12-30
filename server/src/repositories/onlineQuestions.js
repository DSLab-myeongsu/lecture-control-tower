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
  // 부여 이력을 재생하므로 모든 질문에서 해제한 태그도 선택 후보로 유지한다.
  const tagOptions = new Map();
  let presentationOrder = 0;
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
    presentationOrder = Math.max(
      presentationOrder,
      question.presentationOrder ?? 0,
    );
    for (const tag of question.tags ?? [])
      tagOptions.set(tag.toLocaleLowerCase(), tag);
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
        appendJsonRecord(filePath, { lectureId, runId, question }, { flush: false });
      } catch {
        return false;
      }
    }
    indexQuestion(question);
    snapshotCache = null;
    instructorCache = null;
    instructorHistoryCache = null;
    studentSnapshotCache.delete(ownerKey(question));
    return true;
  }
  const publicQuestion = ({ clientId, requestId, ...question }) => ({
    ...question,
    ...(question.tags ? { tags: [...question.tags] } : {}),
    ...(question.anonymous ? { seatId: "anonymous", seatNumber: 0 } : {}),
  });
  const copyQuestion = (question) => ({
    ...question,
    ...(question.tags ? { tags: [...question.tags] } : {}),
  });
  const own = (student) =>
    [...(studentQuestions.get(ownerKey(student)) ?? [])].map((id) =>
      questions.get(id),
    );
  // 변경이 없으면 전체 질문의 공개 형태를 다시 생성하지 않는다.
  let snapshotCache = null;
  let instructorCache = null;
  let instructorHistoryCache = null;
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
    return studentSnapshotCache.get(key).map(copyQuestion);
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
      return snapshotCache.map(copyQuestion);
    },
    tags: () =>
      [...tagOptions.values()].sort((a, b) => a.localeCompare(b, "ko")),
    // 강사에게는 조교가 선택한 질문 본문만 전달하고 좌석·태그·인증 정보는 제외한다.
    forInstructor: () => {
      instructorCache ??= [...questions.values()]
        .filter(
          (q) =>
            q.kind === "professor" &&
            q.presentedAt &&
            !q.cancelled &&
            !q.answeredAt,
        )
        .sort(
          (a, b) =>
            a.presentedAt.localeCompare(b.presentedAt) ||
            (a.presentationOrder ?? 0) - (b.presentationOrder ?? 0),
        )
        .map(({ id, text, presentedAt }) => ({ id, text, presentedAt }));
      return instructorCache.map((item) => ({ ...item }));
    },
    instructorHistory: () => {
      instructorHistoryCache ??= [...questions.values()]
        .filter((q) => q.kind === "professor" && q.presentedAt && !q.cancelled)
        .sort(
          (a, b) =>
            a.presentedAt.localeCompare(b.presentedAt) ||
            (a.presentationOrder ?? 0) - (b.presentationOrder ?? 0),
        )
        .map(
          ({
            id,
            text,
            presentedAt,
            answeredAt,
            presentationRevision = 0,
          }) => ({ id, text, presentedAt, answeredAt, presentationRevision }),
        );
      return instructorHistoryCache.map((item) => ({ ...item }));
    },
    completeProfessor(id, expectedRevision) {
      const question = questions.get(id);
      if (!question) return { status: 404, error: "질문을 찾을 수 없습니다." };
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
        return { status: 400, error: "질문 처리 정보를 확인하세요." };
      if (
        question.kind !== "professor" ||
        !question.presentedAt ||
        question.cancelled
      )
        return {
          status: 409,
          error: "조교가 전달한 질문만 완료 처리할 수 있습니다.",
        };
      if (
        question.answeredAt &&
        expectedRevision + 1 === question.presentationRevision
      )
        return {
          status: 200,
          question: publicQuestion(question),
          replayed: true,
        };
      if (
        question.answeredAt ||
        expectedRevision !== (question.presentationRevision ?? 0)
      )
        return {
          status: 409,
          error: "질문 상태가 변경되었습니다. 목록을 새로고침하세요.",
        };
      const updated = {
        ...question,
        answeredAt: new Date().toISOString(),
        answer: null,
        presentationRevision: expectedRevision + 1,
      };
      if (!commit(updated))
        return {
          status: 503,
          error: "완료 상태를 저장하지 못했습니다. 다시 시도하세요.",
        };
      return { status: 200, question: publicQuestion(updated) };
    },
    forStudent: cachedStudentSnapshot,
    replyCount: (student) => repliesByOwner.get(ownerKey(student)) ?? 0,
    setTags(id, tags, expectedRevision) {
      const question = questions.get(id);
      if (!question) return { status: 404, error: "질문을 찾을 수 없습니다." };
      if (question.cancelled || question.kind === "professor")
        return {
          status: 409,
          error: "실습 질문에만 태그를 설정할 수 있습니다.",
        };
      if (
        !Array.isArray(tags) ||
        tags.length > 10 ||
        tags.some(
          (tag) =>
            typeof tag !== "string" ||
            !tag.trim() ||
            tag.length > 40 ||
            /[\u0000-\u001f\u007f]/u.test(tag),
        )
      )
        return {
          status: 400,
          error: "태그는 1~40자로, 질문당 최대 10개까지 설정할 수 있습니다.",
        };
      const names = new Map(tagOptions);
      const normalized = [
        ...new Set(
          tags.map((tag) => {
            const name = tag.normalize("NFKC").trim().replace(/\s+/gu, " ");
            const key = name.toLocaleLowerCase();
            if (!names.has(key)) names.set(key, name);
            return names.get(key);
          }),
        ),
      ];
      if (normalized.some((tag) => tag.length > 40))
        return { status: 400, error: "태그는 40자 이내로 입력하세요." };
      if (
        new Set([
          ...tagOptions.keys(),
          ...normalized.map((tag) => tag.toLocaleLowerCase()),
        ]).size > 200
      )
        return {
          status: 409,
          error: "강의당 태그는 최대 200개까지 만들 수 있습니다.",
        };
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
        return { status: 400, error: "태그 수정 정보를 확인하세요." };
      if (expectedRevision !== (question.tagRevision ?? 0))
        return {
          status: 409,
          error:
            "다른 조교가 태그를 변경했습니다. 최신 내용을 확인한 뒤 다시 선택하세요.",
        };
      const updated = {
        ...question,
        tags: normalized,
        tagRevision: expectedRevision + 1,
      };
      if (!commit(updated))
        return { status: 503, error: "태그 저장 실패. 다시 시도하세요." };
      return { status: 200, question: publicQuestion(updated) };
    },
    present(id, presented, expectedRevision) {
      const question = questions.get(id);
      if (!question) return { status: 404, error: "질문을 찾을 수 없습니다." };
      if (
        question.kind !== "professor" ||
        question.cancelled ||
        question.answeredAt
      )
        return {
          status: 409,
          error: "처리되지 않은 강사 질문만 표시할 수 있습니다.",
        };
      if (
        typeof presented !== "boolean" ||
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 0
      )
        return { status: 400, error: "질문 표시 정보를 확인하세요." };
      if (expectedRevision !== (question.presentationRevision ?? 0))
        return {
          status: 409,
          error:
            "다른 조교가 표시 상태를 변경했습니다. 최신 내용을 확인하세요.",
        };
      const updated = {
        ...question,
        presentedAt: presented
          ? (question.presentedAt ?? new Date().toISOString())
          : null,
        presentationRevision: expectedRevision + 1,
        presentationOrder:
          presented && !question.presentedAt
            ? presentationOrder + 1
            : (question.presentationOrder ?? 0),
      };
      if (!commit(updated))
        return {
          status: 503,
          error: "질문 표시 상태 저장 실패. 다시 시도하세요.",
        };
      return { status: 200, question: publicQuestion(updated) };
    },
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
      if (question.kind === "professor")
        return {
          status: 409,
          error:
            "강사 질문은 답변을 전송하지 않습니다. 교수님 플로팅에 표시하세요.",
        };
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
