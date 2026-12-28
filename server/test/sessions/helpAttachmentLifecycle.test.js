import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAttachments } from "../../src/repositories/studentAttachments.js";
import { createHelpRequestStore } from "../../src/repositories/helpRequests.js";
import { createSessionActions } from "../../src/services/sessionActions.js";

const JPEG = "data:image/jpeg;base64,/9j/2Q==";

function createHelpHarness(t, { runId = "run-test", root = null } = {}) {
  const ownedRoot = root ?? mkdtempSync(join(tmpdir(), "lct-help-att-"));
  if (!root) t.after(() => rmSync(ownedRoot, { recursive: true, force: true }));
  const run = { id: runId, startedAt: new Date().toISOString() };
  const sharedRunRoot = join(ownedRoot, "lecture");
  const runDirectory = join(sharedRunRoot, run.id);
  const attachments = createAttachments({
    runDirectory,
    maxPersistedCacheBytes: JPEG.length + 4,
  });
  t.after(() => attachments.clear());
  const helpRequests = createHelpRequestStore(
    join(ownedRoot, "help.json"),
    run,
    {
      lectureId: "test-lecture",
      layoutGeneration: "initial",
      sharedRunRoot,
    },
  );
  const students = new Map();
  const seatId = "seat-1";
  const clientId = randomUUID();
  const student = {
    seatId,
    seatNumber: 1,
    clientId,
    deviceId: clientId,
    telemetrySessionId: randomUUID(),
    chromeOwner: true,
    lastSeen: Date.now(),
  };
  students.set(seatId, student);

  const handleAction = createSessionActions({
    onlineQuestions: { forStudent: () => [], replyCount: () => 0 },
    attachments,
    students,
    recoverableStudents: new Map(),
    forceDisconnect: () => true,
    releaseRecovery: () => true,
    lectureId: "test-lecture",
    seatLayout: {
      snapshot: () => ({ generation: "initial", revision: 0 }),
      numberFor: () => 1,
    },
    activityLogs: {
      run,
      runDirectory,
      recordHelpCompleted: () => {},
      recordHelpCapture: () => {},
      recordConnection: () => {},
      recordQuestion: () => {},
    },
    helpRequests,
    telemetryStore: { writePendingHelpLink: async () => true },
    log: () => {},
    broadcastStudents: () => {},
    broadcastHelpRequests: () => {},
    broadcastActivityLogs: () => {},
    removeStudent: () => true,
    notify: () => {},
    screenFrame: () => {},
  });

  return {
    root: ownedRoot,
    run,
    runDirectory,
    attachments,
    helpRequests,
    seatId,
    clientId,
    handleAction,
  };
}

test("unlabeled help attachment is persisted and released from volatileBytes on complete", async (t) => {
  const { run, runDirectory, attachments, seatId, clientId, handleAction } =
    createHelpHarness(t);

  // 첫 번째 호출: 첨부 이미지 저장 후 미라벨 상태로 완료
  const createRes = await handleAction({
    role: "student",
    action: "help-request",
    chrome: true,
    body: { seatId, clientId, image: JPEG },
  });
  assert.equal(createRes.status, 200);
  const reqId = createRes.data.request.id;
  assert.equal(attachments.stats().volatileBytes, JPEG.length);
  assert.equal(
    existsSync(join(runDirectory, `attachments/help/${reqId}.jpg`)),
    false,
  );

  const startRes = await handleAction({
    role: "dashboard",
    action: "help-requests/start",
    body: { id: reqId, runId: run.id, expectedRevision: 1 },
  });
  assert.equal(startRes.status, 200);

  const completeRes = await handleAction({
    role: "dashboard",
    action: "help-requests/complete",
    body: { id: reqId, runId: run.id, expectedRevision: 2 },
  });
  assert.equal(completeRes.status, 200);
  assert.equal(attachments.stats().volatileBytes, 0);
  assert.equal(
    existsSync(join(runDirectory, `attachments/help/${reqId}.jpg`)),
    true,
  );
  assert.equal(attachments.get(reqId), JPEG);

  // 두 번째 호출 완료 시 LRU 상한을 초과해도 volatileBytes는 0으로 유지되고 두 파일 모두 조회 가능
  const createRes2 = await handleAction({
    role: "student",
    action: "help-request",
    chrome: true,
    body: { seatId, clientId, image: JPEG },
  });
  assert.equal(createRes2.status, 200);
  const reqId2 = createRes2.data.request.id;
  await handleAction({
    role: "dashboard",
    action: "help-requests/start",
    body: { id: reqId2, runId: run.id, expectedRevision: 1 },
  });
  await handleAction({
    role: "dashboard",
    action: "help-requests/complete",
    body: { id: reqId2, runId: run.id, expectedRevision: 2 },
  });
  assert.equal(attachments.stats().volatileBytes, 0);
  assert.ok(attachments.stats().persistedCacheBytes <= JPEG.length + 4);
  assert.equal(attachments.get(reqId), JPEG);
  assert.equal(attachments.get(reqId2), JPEG);
});

test("capture label uses labelRevision independently from help request revision", async (t) => {
  const { run, seatId, clientId, handleAction } = createHelpHarness(t);

  const createRes = await handleAction({
    role: "student",
    action: "help-request",
    chrome: true,
    body: { seatId, clientId, image: JPEG },
  });
  assert.equal(createRes.status, 200);
  const req = createRes.data.request;
  assert.equal(req.revision, 1);
  assert.equal(req.labelRevision, 0);

  const startRes = await handleAction({
    role: "dashboard",
    action: "help-requests/start",
    body: { id: req.id, runId: run.id, expectedRevision: 1 },
  });
  assert.equal(startRes.status, 200);
  assert.equal(startRes.data.request.revision, 2);
  assert.equal(startRes.data.request.labelRevision, 0);

  // 라벨 저장은 labelRevision만 증가시키며 호출 revision(2)은 유지
  const labelRes = await handleAction({
    role: "dashboard",
    action: "help-requests/label",
    body: {
      id: req.id,
      runId: run.id,
      expectedRevision: 0,
      errorType: "SyntaxError",
      captureNote: "괄호 누락",
    },
  });
  assert.equal(labelRes.status, 200);
  assert.equal(labelRes.data.request.revision, 2);
  assert.equal(labelRes.data.request.labelRevision, 1);

  // 이전 labelRevision으로 다시 저장하면 409 충돌
  const staleLabelRes = await handleAction({
    role: "dashboard",
    action: "help-requests/label",
    body: {
      id: req.id,
      runId: run.id,
      expectedRevision: 0,
      errorType: "TypeError",
      captureNote: "중복 수정",
    },
  });
  assert.equal(staleLabelRes.status, 409);

  // 라벨 저장 이후에도 기존 revision(2)으로 지원 완료 성공
  const completeRes = await handleAction({
    role: "dashboard",
    action: "help-requests/complete",
    body: {
      id: req.id,
      runId: run.id,
      expectedRevision: 2,
      errorRelated: true,
      reason: "문법 오류",
      notes: "해결",
    },
  });
  assert.equal(completeRes.status, 200);
  assert.equal(completeRes.data.request.revision, 3);
  assert.equal(completeRes.data.request.labelRevision, 1);
});

test("archived completed help request allows record edits while blocking status changes", async (t) => {
  const sharedRoot = mkdtempSync(join(tmpdir(), "lct-help-archive-"));
  t.after(() => rmSync(sharedRoot, { recursive: true, force: true }));

  // 이전 실행에서 완료된 호출과 대기 중 호출 생성
  const prev = createHelpHarness(t, { runId: "run-prev", root: sharedRoot });
  const completedCreate = await prev.handleAction({
    role: "student",
    action: "help-request",
    chrome: true,
    body: { seatId: prev.seatId, clientId: prev.clientId },
  });
  const completedId = completedCreate.data.request.id;
  await prev.handleAction({
    role: "dashboard",
    action: "help-requests/start",
    body: { id: completedId, runId: prev.run.id, expectedRevision: 1 },
  });
  const completedRes = await prev.handleAction({
    role: "dashboard",
    action: "help-requests/complete",
    body: { id: completedId, runId: prev.run.id, expectedRevision: 2 },
  });
  assert.equal(completedRes.status, 200);

  // 새 실행에서 이전 실행의 기록 수정은 허용, 상태 전이(requeue/start/complete)는 거부
  const curr = createHelpHarness(t, { runId: "run-curr", root: sharedRoot });
  const blockedRes = await curr.handleAction({
    role: "dashboard",
    action: "help-requests/requeue",
    body: { id: completedId, runId: prev.run.id, expectedRevision: 3 },
  });
  assert.equal(blockedRes.status, 409);

  const recordRes = await curr.handleAction({
    role: "dashboard",
    action: "help-requests/record",
    body: {
      id: completedId,
      runId: prev.run.id,
      expectedRevision: 3,
      errorRelated: true,
      reason: "사후 기록",
      notes: "아카이브 수정 확인",
    },
  });
  assert.equal(recordRes.status, 200);
  assert.equal(recordRes.data.request.reason, "사후 기록");
  assert.equal(recordRes.data.request.notes, "아카이브 수정 확인");
  assert.equal(recordRes.data.request.revision, 4);

  const archivedItems = curr.helpRequests.snapshot(prev.run.id);
  const updated = archivedItems.find((item) => item.id === completedId);
  assert.equal(updated.reason, "사후 기록");
  assert.equal(updated.notes, "아카이브 수정 확인");
  assert.equal(updated.revision, 4);
});
