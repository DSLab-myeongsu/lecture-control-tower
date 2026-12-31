import { journalRunRoot } from "../storage/runPaths.js";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  writeJsonRecords,
  readJsonRecords,
  appendJsonRecord,
} from "../logging/jsonJournal.js";
import {
  registrationTokenHash,
  sessionToken,
} from "../services/studentAuth.js";

const LEGACY_RUN = { id: "legacy", startedAt: null };
const readJson = (filePath) => JSON.parse(readFileSync(filePath, "utf8"));
const active = (request) => ["pending", "in_progress"].includes(request.status);
const revisionOf = (request) => request.revision ?? 0;
const labelRevisionOf = (request) => request.labelRevision ?? 0;

export function createHelpRequestStore(filePath, run, scope = {}) {
  const runRoot = scope.sharedRunRoot || journalRunRoot(filePath);
  const requestPath = (runId) => join(runRoot, runId, "help-requests.jsonl");
  const legacyPath = (runId) => join(runRoot, runId, "help-requests.json");
  // 호출별 최신 버전을 재생하고 최근 순서를 유지한다.
  function readRequests(runId) {
    const path = requestPath(runId);
    if (!existsSync(path) && existsSync(legacyPath(runId))) {
      writeJsonRecords(path, readJson(legacyPath(runId)).slice().reverse());
    }
    const latest = new Map();
    for (const record of readJsonRecords(path)) {
      // 단일 변경은 기존 형식, 복수 변경은 하나의 저널 레코드로 재생한다.
      const changedRequests =
        record.type === "help_request_batch" ? record.requests : [record];
      for (const changedRequest of changedRequests)
        latest.set(changedRequest.id, changedRequest);
    }
    return [...latest.values()].reverse();
  }
  const requestsAsc = [];
  const indexById = new Map();
  const requestsById = new Map();
  const requestsBySession = new Map();
  const captureBySnapshotId = new Map();
  const activeBySeat = new Map();
  const publicRequestCache = new WeakMap();
  const pendingLinkRuns = new Map();
  let cachedCurrentSnapshot = null;

  function initializeRun(session, initialRequests) {
    const directory = join(runRoot, session.id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(
      requestPath(session.id),
      initialRequests
        .slice()
        .reverse()
        .map((record) => JSON.stringify(record) + "\n")
        .join(""),
      { flag: "wx", mode: 0o600 },
    );
    writeFileSync(
      join(
        directory,
        scope.sharedRunRoot ? "help-session.json" : "session.json",
      ),
      JSON.stringify(session, null, 2),
      { flag: "wx", mode: 0o600 },
    );
  }

  if (runRoot) {
    initializeRun({ ...run, ...scope }, []);
    if (
      !scope.sharedRunRoot &&
      existsSync(filePath) &&
      !existsSync(join(runRoot, LEGACY_RUN.id))
    ) {
      initializeRun(LEGACY_RUN, readJson(filePath));
    }
  }

  let cachedRunsMtimeMs = null;
  let cachedRuns = null;

  function listRuns() {
    if (!runRoot) return [run];
    let currentMtimeMs;
    try {
      currentMtimeMs = statSync(runRoot).mtimeMs;
    } catch (error) {
      if (error.code === "ENOENT") return [run];
      throw error;
    }
    if (cachedRuns && cachedRunsMtimeMs === currentMtimeMs) return cachedRuns;
    let entries;
    try {
      entries = readdirSync(runRoot, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return [run];
      throw error;
    }
    const sessionFileName = scope.sharedRunRoot
      ? "help-session.json"
      : "session.json";
    const previousRuns = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          entry.name !== run.id &&
          existsSync(join(runRoot, entry.name, sessionFileName)) &&
          (existsSync(requestPath(entry.name)) ||
            existsSync(legacyPath(entry.name))),
      )
      .map((entry) => ({
        ...readJson(join(runRoot, entry.name, sessionFileName)),
        id: entry.name,
      }))
      .sort((first, second) =>
        (second.startedAt ?? "").localeCompare(first.startedAt ?? ""),
      );
    cachedRunsMtimeMs = currentMtimeMs;
    cachedRuns = [run, ...previousRuns];
    return cachedRuns;
  }

  function requestsFor(runId) {
    if (runId === run.id) return requestsAsc.slice().reverse();
    if (!listRuns().some((session) => session.id === runId)) return null;
    return readRequests(runId);
  }

  function updateCurrentIndexes(item) {
    requestsById.set(item.id, item);
    if (item.captureSnapshotId)
      captureBySnapshotId.set(item.captureSnapshotId, item);
    if (active(item)) activeBySeat.set(item.seatId, item);
    else if (activeBySeat.get(item.seatId)?.id === item.id)
      activeBySeat.delete(item.seatId);
    let pendingIds = pendingLinkRuns.get(run.id);
    if (item.pendingLink) {
      if (!pendingIds) {
        pendingIds = new Set();
        pendingLinkRuns.set(run.id, pendingIds);
      }
      pendingIds.add(item.id);
    } else if (pendingIds) {
      pendingIds.delete(item.id);
      if (pendingIds.size === 0) pendingLinkRuns.delete(run.id);
    }
    cachedCurrentSnapshot = null;
  }

  function appendCurrent(item) {
    if (runRoot) appendJsonRecord(requestPath(run.id), item, { flush: false });
    indexById.set(item.id, requestsAsc.length);
    requestsAsc.push(item);
    let sessionList = requestsBySession.get(item.sessionId);
    if (!sessionList) {
      sessionList = [];
      requestsBySession.set(item.sessionId, sessionList);
    }
    sessionList.push(item);
    updateCurrentIndexes(item);
  }

  function replaceCurrent(updated) {
    const idx = indexById.get(updated.id);
    if (idx === undefined) return;
    if (runRoot)
      appendJsonRecord(requestPath(run.id), updated, { flush: false });
    requestsAsc[idx] = updated;
    const sessionList = requestsBySession.get(updated.sessionId);
    if (sessionList) {
      for (let i = sessionList.length - 1; i >= 0; i--) {
        if (sessionList[i].id === updated.id) {
          sessionList[i] = updated;
          break;
        }
      }
    }
    updateCurrentIndexes(updated);
  }

  function savePastRun(updatedRequests, runId) {
    const previous = runRoot
      ? new Map(readRequests(runId).map((item) => [item.id, item]))
      : null;
    const changedRequests = [];
    if (previous) {
      for (let index = updatedRequests.length - 1; index >= 0; index--) {
        const item = updatedRequests[index];
        const previousItem = previous.get(item.id);
        if (previousItem === item) continue;
        if (
          !previousItem ||
          JSON.stringify(previousItem) !== JSON.stringify(item)
        )
          changedRequests.push(item);
      }
    }
    if (runRoot && changedRequests.length) {
      appendJsonRecord(
        requestPath(runId),
        changedRequests.length === 1
          ? changedRequests[0]
          : { type: "help_request_batch", requests: changedRequests },
        { flush: false },
      );
    }
    indexPendingLinks(runId, updatedRequests);
  }

  function indexPendingLinks(runId, items) {
    const ids = new Set(
      items.filter((item) => item.pendingLink).map((item) => item.id),
    );
    if (ids.size) pendingLinkRuns.set(runId, ids);
    else pendingLinkRuns.delete(runId);
  }

  if (runRoot) {
    for (const session of listRuns().slice(1).reverse()) {
      const items = readRequests(session.id);
      indexPendingLinks(session.id, items);
    }
  }

  function activeFor(student) {
    const request = activeBySeat.get(student.seatId);
    if (
      request &&
      request.clientId === student.clientId &&
      request.sessionId === student.telemetrySessionId &&
      active(request)
    )
      return request;
    return undefined;
  }

  function requestForSnapshot(student, snapshot) {
    const belongsToStudent = (request) =>
      request.seatId === student.seatId &&
      request.clientId === student.clientId &&
      request.sessionId === student.telemetrySessionId;
    const matching = captureBySnapshotId.get(snapshot.id);
    if (matching && belongsToStudent(matching)) return matching;
    // 호출 전용 스냅샷은 다른 호출에 연결하지 않는다.
    if (snapshot.trigger === "help_requested") return null;
    const sessionRequests = requestsBySession.get(student.telemetrySessionId);
    if (!sessionRequests) return null;
    for (let i = sessionRequests.length - 1; i >= 0; i--) {
      const request = sessionRequests[i];
      if (
        belongsToStudent(request) &&
        request.requestedAt <= snapshot.capturedAt &&
        (!request.completedAt || snapshot.capturedAt <= request.completedAt) &&
        (!request.cancelledAt || snapshot.capturedAt <= request.cancelledAt)
      )
        return request;
    }
    return null;
  }

  function recoveryIdentity(student) {
    const token = sessionToken(student);
    return token && student.deviceId
      ? {
          deviceId: student.deviceId,
          tokenHash: registrationTokenHash(student.clientId, token),
        }
      : null;
  }

  function create(
    student,
    restored = null,
    seatNumber = student.seatNumber,
    captureSnapshotId = null,
    attached = false,
    floatingCapture = false,
  ) {
    const existing = activeFor(student);
    if (existing) return existing;
    const now = new Date().toISOString();
    const request = {
      id: randomUUID(),
      seatId: student.seatId,
      seatNumber,
      clientId: student.clientId,
      sessionId: student.telemetrySessionId,
      status: "pending",
      ...(attached ? { attached: true } : {}),
      revision: 1,
      requestedAt: restored?.requestedAt ?? now,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      errorRelated: null,
      reason: "",
      notes: "",
      recordUpdatedAt: null,
      recoveryIdentity: recoveryIdentity(student),
      captureSnapshotId,
      ...(floatingCapture ? { floatingCapture: true } : {}),
      // 비동기 작업에 앞서 호출 및 연결 의도를 함께 기록한다.
      pendingLink: restored
        ? { kind: "restore" }
        : // 서버 발급 캡처 ID로 업로드 결과를 직접 연결하여 오프라인 편집기의 미완료 기록을 방지한다.
          floatingCapture
          ? null
          : captureSnapshotId
            ? { kind: "capture", snapshotId: captureSnapshotId }
            : (student.telemetry?.diagnostics?.counts?.errors > 0 ||
                  student.telemetry?.runtimeError) &&
                student.workSnapshots?.[0]?.hasError &&
                (!student.telemetry?.errorEvidenceAt ||
                  student.workSnapshots[0].capturedAt >=
                    student.telemetry.errorEvidenceAt)
              ? { kind: "snapshot", snapshotId: student.workSnapshots[0].id }
              : null,
      ...(restored
        ? {
            restoredAt: now,
            restoredFromRunId: restored.runId,
            restoredFromRequestId: restored.id,
          }
        : {}),
    };
    appendCurrent(request);
    return request;
  }

  // 이전 실행의 실제 발급 토큰, 기기, 강의 및 좌석 세대가 모두 일치해야 미처리 호출을 복구한다.
  // 과거 실행의 상태는 수정하지 않고 현재 실행에 별도 호출로 복구하며, 다시 지원 대기부터 시작한다.
  function restore(student, previousRunId, previousToken) {
    if (
      !runRoot ||
      !scope.lectureId ||
      !previousRunId ||
      typeof previousToken !== "string" ||
      activeFor(student)
    )
      return null;
    const previousRuns = listRuns().slice(1);
    const previousRun = previousRuns.find(
      (session) => session.id === previousRunId,
    );
    if (
      previousRun?.id !== previousRunId ||
      previousRun.lectureId !== scope.lectureId ||
      previousRun.layoutGeneration !== scope.layoutGeneration
    )
      return null;
    const previousRequest = requestsFor(previousRunId)?.find(
      (request) =>
        active(request) &&
        request.seatId === student.seatId &&
        request.clientId === student.clientId &&
        request.recoveryIdentity?.deviceId === student.deviceId &&
        request.recoveryIdentity?.tokenHash ===
          registrationTokenHash(student.clientId, previousToken),
    );
    if (!previousRequest) return null;
    // 이후 실행에서 이미 복구한 호출은 완료·취소 여부와 관계없이 다시 복구하지 않는다.
    const wasRestored = (items) =>
      items.some(
        (request) =>
          request.restoredFromRunId === previousRunId &&
          request.restoredFromRequestId === previousRequest.id,
      );
    if (
      wasRestored(requestsAsc) ||
      previousRuns.some(
        (session) =>
          session.id !== previousRunId &&
          wasRestored(requestsFor(session.id) ?? []),
      )
    )
      return null;
    return create(student, { ...previousRequest, runId: previousRunId });
  }

  function refreshRecovery(student) {
    const request = activeFor(student);
    if (!request) return;
    const identity = recoveryIdentity(student);
    if (request.recoveryIdentity?.tokenHash === identity?.tokenHash) return;
    replaceCurrent({ ...request, recoveryIdentity: identity });
  }

  function transition(
    id,
    action,
    details = {},
    runId = run.id,
    expectedRevision,
    canStart = () => true,
  ) {
    if (runId !== run.id && action !== "record")
      return {
        status: 409,
        error: "이전 실행의 호출 상태는 변경할 수 없습니다.",
      };
    const selectedRequests = runId === run.id ? null : requestsFor(runId);
    const request =
      runId === run.id
        ? requestsById.get(id)
        : selectedRequests?.find((item) => item.id === id);
    if (!request)
      return { status: 404, error: "호출 내역을 찾을 수 없습니다." };

    if (action === "start" && request.status !== "pending") {
      return {
        status: 409,
        error: "이미 수락되었거나 지원이 완료된 호출입니다.",
      };
    }
    if (
      (["complete", "requeue"].includes(action) &&
        request.status !== "in_progress") ||
      (action === "record" && request.status !== "completed") ||
      (action === "label" &&
        (!request.attached || request.status === "cancelled"))
    ) {
      return { status: 409, error: "올바르지 않은 지원 상태입니다." };
    }
    const currentRevision =
      action === "label" ? labelRevisionOf(request) : revisionOf(request);
    if (expectedRevision !== currentRevision) {
      return {
        status: 409,
        error:
          action === "label"
            ? "다른 조교가 라벨을 변경했습니다. 최신 내용을 확인한 후 다시 시도하세요."
            : "다른 조교가 호출 상태 또는 기록을 변경했습니다. 최신 내용을 확인한 후 다시 시도하세요.",
        code: "HELP_REVISION_CONFLICT",
      };
    }
    if (action === "start" && !canStart(request)) {
      return {
        status: 409,
        error: "수강생이 접속 중이 아닙니다. 재접속 후 지원을 시작하세요.",
        code: "HELP_STUDENT_UNAVAILABLE",
      };
    }
    const now = new Date().toISOString();
    const hasRecord =
      details.errorRelated != null || Boolean(details.reason || details.notes);
    const fresh =
      action === "label"
        ? { ...request, labelRevision: labelRevisionOf(request) + 1 }
        : { ...request, revision: revisionOf(request) + 1 };
    const updated =
      action === "start"
        ? { ...fresh, status: "in_progress", startedAt: now }
        : action === "requeue"
          ? { ...fresh, status: "pending", startedAt: null, requeuedAt: now }
          : action === "complete"
            ? {
                ...fresh,
                ...details,
                status: "completed",
                completedAt: now,
                recordUpdatedAt: hasRecord ? now : null,
              }
            : action === "label"
              ? {
                  ...fresh,
                  ...details,
                  labeledAt: request.labeledAt ?? now,
                  labelUpdatedAt: now,
                }
              : { ...fresh, ...details, recordUpdatedAt: now };
    if (runId === run.id) replaceCurrent(updated);
    else
      savePastRun(
        selectedRequests.map((item) => (item.id === id ? updated : item)),
        runId,
      );
    return { status: 200, request: updated };
  }

  function cancel(student, id, cancelReason = "") {
    const request = activeFor(student);
    if (!request || request.id !== id)
      return { status: 409, error: "이미 처리되었거나 현재 호출이 아닙니다." };
    const updated = {
      ...request,
      revision: revisionOf(request) + 1,
      status: "cancelled",
      cancelledAt: new Date().toISOString(),
      ...(cancelReason ? { cancelReason } : {}),
    };
    replaceCurrent(updated);
    return { status: 200, request: updated };
  }

  let linkFlush;
  let linkRetryTimer = null;
  let closed = false;
  const linkBackoff = new Map();
  const LINK_BACKOFF_STEPS_MS = [1_000, 2_000, 5_000, 15_000, 30_000];
  function clearLinkRetry() {
    if (linkRetryTimer) {
      clearTimeout(linkRetryTimer);
      linkRetryTimer = null;
    }
  }
  function scheduleLinkRetry(writeLink, onError) {
    if (closed || pendingLinkRuns.size === 0 || linkRetryTimer) return;
    const now = Date.now();
    let earliestAt = Infinity;
    for (const wait of linkBackoff.values()) {
      if (wait.nextAt < earliestAt) earliestAt = wait.nextAt;
    }
    const delayMs = Number.isFinite(earliestAt)
      ? Math.max(250, earliestAt - now)
      : LINK_BACKOFF_STEPS_MS[0];
    linkRetryTimer = setTimeout(() => {
      linkRetryTimer = null;
      void flushLinks(writeLink, onError);
    }, delayMs);
    linkRetryTimer.unref?.();
  }
  function flushLinks(writeLink, onError = () => {}) {
    if (pendingLinkRuns.size === 0) {
      clearLinkRetry();
      return Promise.resolve();
    }
    if (linkFlush) return linkFlush;
    clearLinkRetry();
    linkFlush = Promise.resolve()
      .then(async () => {
        const now = Date.now();
        // 대기 작업이 있는 실행만 조회하고 연결 실패 시 선행 관계 및 지수 백오프를 보존한다.
        for (const sourceRunId of [...pendingLinkRuns.keys()]) {
          const runKey = `run:${sourceRunId}`;
          const runWait = linkBackoff.get(runKey);
          if (runWait && runWait.nextAt > now) continue;
          const isCurrentRun = sourceRunId === run.id;
          let selectedRequests;
          try {
            selectedRequests = isCurrentRun
              ? [...(pendingLinkRuns.get(run.id) ?? [])]
                  .reverse()
                  .map((id) => requestsById.get(id))
                  .filter(Boolean)
              : readRequests(sourceRunId);
            linkBackoff.delete(runKey);
          } catch (error) {
            const failures = (runWait?.failures ?? 0) + 1;
            const delay =
              LINK_BACKOFF_STEPS_MS[
                Math.min(failures - 1, LINK_BACKOFF_STEPS_MS.length - 1)
              ];
            linkBackoff.set(runKey, { failures, nextAt: Date.now() + delay });
            onError(error);
            continue;
          }
          for (const request of selectedRequests) {
            if (!request.pendingLink) continue;
            const itemKey = `${sourceRunId}:${request.id}`;
            const itemWait = linkBackoff.get(itemKey);
            if (itemWait && itemWait.nextAt > now) continue;
            if (
              request.pendingLink.kind === "restore" &&
              pendingLinkRuns
                .get(request.restoredFromRunId)
                ?.has(request.restoredFromRequestId)
            )
              continue;
            try {
              if ((await writeLink(sourceRunId, request)) === false) continue;
              linkBackoff.delete(itemKey);
              if (isCurrentRun) {
                const current = requestsById.get(request.id);
                if (current) replaceCurrent({ ...current, pendingLink: null });
              } else {
                const latest = readRequests(sourceRunId);
                savePastRun(
                  latest.map((item) =>
                    item.id === request.id
                      ? { ...item, pendingLink: null }
                      : item,
                  ),
                  sourceRunId,
                );
              }
            } catch (error) {
              const failures = (itemWait?.failures ?? 0) + 1;
              const delay =
                LINK_BACKOFF_STEPS_MS[
                  Math.min(failures - 1, LINK_BACKOFF_STEPS_MS.length - 1)
                ];
              linkBackoff.set(itemKey, {
                failures,
                nextAt: Date.now() + delay,
              });
              onError(error);
            }
          }
        }
      })
      .catch(onError)
      .finally(() => {
        linkFlush = null;
        if (!closed && pendingLinkRuns.size > 0)
          scheduleLinkRetry(writeLink, onError);
      });
    return linkFlush;
  }

  function publicRequest(source) {
    const cached = publicRequestCache.get(source);
    if (cached) return cached;
    const {
      clientId,
      studentName,
      sessionId,
      recoveryIdentity,
      pendingEvents,
      pendingLink,
      ...request
    } = source;
    const result = {
      ...request,
      revision: revisionOf(request),
      labelRevision: labelRevisionOf(request),
      seatNumber:
        request.seatNumber ??
        Number(String(request.seatId ?? "").match(/(\d+)$/)?.[1]),
      cancelledAt: request.cancelledAt ?? null,
      recordUpdatedAt: request.recordUpdatedAt ?? null,
    };
    publicRequestCache.set(source, result);
    return result;
  }
  function snapshot(runId = run.id) {
    if (runId === run.id) {
      if (!cachedCurrentSnapshot) {
        const list = new Array(requestsAsc.length);
        for (let i = requestsAsc.length - 1, out = 0; i >= 0; i--, out++)
          list[out] = publicRequest(requestsAsc[i]);
        cachedCurrentSnapshot = list;
      }
      return cachedCurrentSnapshot.slice();
    }
    return requestsFor(runId)?.map(publicRequest) ?? null;
  }
  return {
    activeFor,
    captureIdsFor(student) {
      const ids = new Set();
      const sessionRequests = requestsBySession.get(student.telemetrySessionId);
      if (!sessionRequests) return ids;
      for (let i = sessionRequests.length - 1; i >= 0 && ids.size < 20; i--) {
        const captureSnapshotId = sessionRequests[i].captureSnapshotId;
        if (captureSnapshotId) ids.add(captureSnapshotId);
      }
      return ids;
    },
    forStudent(student) {
      // 조교 메모와 이전 좌석 사용자의 정보는 비공개.
      const sessionRequests = requestsBySession.get(student.telemetrySessionId);
      if (!sessionRequests) return [];
      const result = [];
      for (let i = sessionRequests.length - 1; i >= 0; i--) {
        const r = sessionRequests[i];
        if (r.clientId === student.clientId && r.seatId === student.seatId) {
          result.push({
            id: r.id,
            requestedAt: r.requestedAt,
            status: r.status,
            attached: r.attached,
          });
        }
      }
      return result;
    },
    requestForSnapshot,
    attachImage(student, id) {
      const request = activeFor(student);
      if (!request || request.id !== id) return false;
      if (!request.attached) replaceCurrent({ ...request, attached: true });
      return true;
    },
    create,
    restore,
    refreshRecovery,
    cancel,
    transition,
    publicRequest,
    getPublic(id) {
      const found = requestsById.get(id);
      return found ? publicRequest(found) : null;
    },
    snapshot,
    listRuns,
    flushLinks,
    close() {
      closed = true;
      clearLinkRetry();
    },
  };
}
