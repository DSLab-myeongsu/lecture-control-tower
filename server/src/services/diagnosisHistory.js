import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  diagnosisFilePath,
  redactContent,
} from "../repositories/studentTelemetry.js";

function fallbackSnapshotFiles(snapshot) {
  const removed = new Set(snapshot.removedPaths ?? []);
  const projectSet = new Set(snapshot.projectFiles ?? []);
  return [
    ...(snapshot.projectFiles ?? []),
    ...(snapshot.sources ?? []).map((item) => item?.file),
    ...(snapshot.notebooks ?? []).map((item) => item?.file),
    ...(snapshot.openEditorFiles ?? []),
    snapshot.activeFile,
    snapshot.triggerFile,
    ...(snapshot.changedFiles ?? []).map((item) => item?.file),
    ...(snapshot.diagnostics ?? []).map((item) => item?.file),
  ].filter(
    (file) =>
      diagnosisFilePath(file) && (!removed.has(file) || projectSet.has(file)),
  );
}

function safeRoots(roots) {
  if (!Array.isArray(roots)) return undefined;
  return roots
    .filter(
      (root) =>
        /^[a-f0-9]{64}$/.test(root?.id ?? "") &&
        (root.prefix === "" || diagnosisFilePath(root.prefix)),
    )
    .map(({ id, prefix }) => ({ id, prefix }));
}

function maskJson(value) {
  if (typeof value === "string") return redactContent(value);
  if (Array.isArray(value)) return value.map(maskJson);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        /^(?:api[_ -]?key|password|passwd|secret|token|authorization|client[_-]?secret|access[_-]?key)$/i.test(
          key,
        )
          ? "[REDACTED]"
          : maskJson(item),
      ]),
    );
  return value;
}

// 오류 당시의 근거와 진단 요청 이후의 전체 파일 수집을 구분한다.
export function incompleteDiagnosisSnapshot(snapshot) {
  if (!snapshot) return null;
  const captured = structuredClone(snapshot);
  captured.projectFiles = [...new Set(fallbackSnapshotFiles(snapshot))].sort();
  captured.projectUnchanged = false;
  captured.projectTruncated = true;
  captured.diagnosisMissingFiles = captured.projectFiles.filter(
    (file) =>
      !captured.sources?.some(
        (source) =>
          source.file === file && !source.truncated && source.startLine === 1,
      ),
  );
  captured.diagnosisCaptureErrors = [{ code: "CAPTURE_INCOMPLETE" }];
  return captured;
}

export async function captureDiagnosisSnapshot(
  snapshot,
  student,
  agentTools,
  canSend,
  signal,
  { telemetryStore, log = () => {} } = {},
) {
  const captured = structuredClone(snapshot);
  const captureId = randomUUID();
  const startedAt = Date.now();
  const ensureScope = () => {
    if (!canSend() || signal?.aborted)
      throw Error("Diagnosis capture cancelled");
  };
  const invoke = async (name, args) => {
    while (true) {
      ensureScope();
      try {
        return await agentTools.invoke(student, name, args, canSend, {
          purpose: "diagnosis",
          captureId,
          signal,
        });
      } catch (error) {
        if (error.code !== "TOOL_CAPACITY_BUSY") throw error;
        await delay(100, undefined, { signal });
      }
    }
  };
  if (!agentTools?.invoke) return incompleteDiagnosisSnapshot(snapshot);

  const discoveredFiles = new Set();
  const discoveredFolders = new Set();
  let roots = safeRoots(
    student?.workSnapshots?.[0]?.workspaceRoots ?? snapshot.workspaceRoots,
  );
  let listed = false;
  let listingComplete = false;
  let listingLimited = false;
  let offset = 0;
  const captureErrors = [];
  // 목록 조회의 실패나 중간 페이지 누락을 전체 수집 완료로 표시하지 않는다.
  while (true) {
    try {
      const page = await invoke("find_workspace_files", { offset });
      if (!page?.ok || !Array.isArray(page.data?.files)) break;
      const pageRoots = safeRoots(page.data.workspaceRoots);
      if (pageRoots) {
        if (listed && JSON.stringify(pageRoots) !== JSON.stringify(roots))
          break;
        roots = pageRoots;
      }
      listed = true;
      for (const file of page.data.files)
        if (diagnosisFilePath(file)) discoveredFiles.add(file);
      for (const folder of Array.isArray(page.data.folders)
        ? page.data.folders
        : [])
        if (diagnosisFilePath(folder)) discoveredFolders.add(folder);
      listingLimited ||= page.data.searchLimited === true;
      const nextOffset = page.data.nextOffset;
      if (nextOffset === null) {
        listingComplete = true;
        break;
      }
      if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) break;
      offset = nextOffset;
    } catch {
      ensureScope();
      break;
    }
  }

  ensureScope();
  if (!listed) {
    log("warn", "ai_diagnosis_snapshot_capture_failed", {
      seatId: student.seatId,
      stage: "listing",
    });
    return incompleteDiagnosisSnapshot(snapshot);
  }

  const allFiles = [...discoveredFiles].sort();
  const missing = new Set();
  captured.sources = [];
  captured.notebooks = [];
  captured.projectFiles = allFiles;
  captured.projectFolders = [...discoveredFolders].sort();
  captured.projectUnchanged = false;
  captured.removedPaths = [];
  if (roots) {
    captured.workspaceRoots = roots;
    captured.projectRootNames = roots
      .map(({ prefix }) => prefix)
      .filter(Boolean);
  }
  const writer = telemetryStore?.createDiagnosisCapture?.(student);
  try {
    // 한 번에 한 파일만 조립하여 전체 실습 파일 본문이 메모리에 쌓이지 않도록 한다.
    for (const file of allFiles) {
      ensureScope();
      let completedEntry;
      let entryKind;
      try {
        let fileOffset = 0;
        let version, format;
        const chunks = [];
        const root = roots
          ?.filter((item) => !item.prefix || file.startsWith(item.prefix + "/"))
          .sort((a, b) => b.prefix.length - a.prefix.length)[0];
        if (roots?.length && !root) throw Error("Workspace root mismatch");
        let unsupported = false;
        while (true) {
          const result = await invoke("read_source_file", {
            file,
            dashboardOffset: fileOffset,
            ...(version ? { dashboardVersion: version } : {}),
            ...(root ? { dashboardWorkspaceRoot: root.id } : {}),
          });
          if (
            !result?.ok &&
            result?.permanent === true &&
            result?.code === "UNSUPPORTED_FILE"
          ) {
            unsupported = true;
            break;
          }
          const chunk = result?.data;
          if (
            !result?.ok ||
            chunk?.file !== file ||
            chunk.offset !== fileOffset ||
            typeof chunk.content !== "string" ||
            !/^[a-f0-9]{64}$/.test(chunk.version ?? "") ||
            !["text", "notebook"].includes(chunk.format) ||
            (version && version !== chunk.version) ||
            (format && format !== chunk.format)
          )
            throw Error("Invalid source chunk");
          version = chunk.version;
          format = chunk.format;
          chunks.push(chunk.content);
          if (chunk.nextOffset === null) break;
          if (
            chunk.nextOffset !== fileOffset + chunk.content.length ||
            chunk.nextOffset <= fileOffset
          )
            throw Error("Invalid source offset");
          fileOffset = chunk.nextOffset;
        }
        if (unsupported) continue;
        const rawContent = chunks.join("");
        let notebook;
        let content;
        if (format === "notebook") {
          notebook = maskJson(JSON.parse(rawContent));
          if (notebook?.file !== file || !Array.isArray(notebook.cells))
            throw Error("Invalid notebook");
        } else if (/\.ipynb$/i.test(file)) {
          content = JSON.stringify(maskJson(JSON.parse(rawContent)));
        } else {
          content = redactContent(rawContent);
        }
        entryKind = notebook ? "notebooks" : "sources";
        completedEntry = notebook ?? {
          file,
          content,
          startLine: 1,
          totalLines: content.split("\n").length,
          truncated: false,
        };
      } catch (error) {
        ensureScope();
        missing.add(file);
        captureErrors.push({
          file,
          code: /^[A-Z_0-9]+$/.test(error.code ?? "")
            ? error.code
            : "SOURCE_READ_FAILED",
        });
        continue;
      }
      ensureScope();
      if (writer) await writer.append(entryKind, completedEntry);
      else captured[entryKind].push(completedEntry);
    }
    ensureScope();
    captured.projectTruncated =
      listingLimited || !listingComplete || missing.size > 0;
    captured.diagnosisMissingFiles = [...missing].sort();
    captured.diagnosisCaptureStartedAt = new Date(startedAt).toISOString();
    captured.diagnosisCapturedAt = new Date().toISOString();
    if (!listingComplete || listingLimited)
      captureErrors.push({ code: "LISTING_INCOMPLETE" });
    captured.diagnosisCaptureErrors = captureErrors;
    if (captureErrors.length)
      log("warn", "ai_diagnosis_snapshot_capture_failed", {
        seatId: student.seatId,
        stage: "partial",
        missingFileCount: missing.size,
        listingComplete: listingComplete && !listingLimited,
      });
    if (!writer) return captured;
    const reference = await writer.finish(captured, signal);
    ensureScope();
    return reference;
  } catch (error) {
    writer?.discard();
    throw error;
  }
}

export function discardDiagnosisSnapshot(snapshot) {
  if (snapshot?.diskDiagnosis) {
    try {
      snapshot.discard();
    } catch {
      /* 파일 정리 실패가 동의 철회를 막지 않도록 한다. */
    }
  }
}

export function discardPendingDiagnosis(student, token) {
  const entry = student?.pendingDiagnosisSnapshots?.get(token);
  student?.pendingDiagnosisSnapshots?.delete(token);
  entry?.controller?.abort();
  if (entry?.capturePromise)
    void entry.capturePromise
      .then(({ snapshot }) => discardDiagnosisSnapshot(snapshot))
      .catch(() => {});
  else discardDiagnosisSnapshot(entry?.snapshot);
}

export function clearDiagnosisHistory(student) {
  for (const entry of student.diagnosisHistory?.values() ?? [])
    discardDiagnosisSnapshot(entry.snapshot);
  student.diagnosisHistory?.clear();
}

export function clearPendingDiagnosisSnapshots(student) {
  for (const token of student.pendingDiagnosisSnapshots?.keys() ?? [])
    discardPendingDiagnosis(student, token);
}

export const MAX_IN_MEMORY_DIAGNOSIS_SNAPSHOTS = 3;

export function saveDiagnosis(
  student,
  analysis,
  snapshot,
  telemetryStore = null,
  capturePending = false,
  log = () => {},
) {
  student.diagnosisHistory ??= new Map();
  const id = analysis.analysisId ?? analysis.analyzedAt;
  if (student.diagnosisHistory.has(id)) {
    const previousSnapshot = student.diagnosisHistory.get(id).snapshot;
    if (previousSnapshot !== snapshot)
      discardDiagnosisSnapshot(previousSnapshot);
    student.diagnosisHistory.delete(id);
  }
  student.diagnosisHistory.set(id, {
    analysis,
    snapshot,
    snapshotOffloaded: false,
    capturePending,
    snapshotPersisted: false,
  });
  if (snapshot?.diskDiagnosis) {
    const entry = student.diagnosisHistory.get(id);
    // 디스크에 기록된 전체 이력은 최근 항목도 메모리에 적재하지 않는다.
    try {
      snapshot.commit(id);
      entry.snapshot = null;
      entry.snapshotOffloaded = true;
      entry.snapshotPersisted = true;
    } catch (error) {
      // 확정에 실패해도 임시 파일을 통해 조회할 수 있다.
      entry.snapshotOffloaded = true;
      log("warn", "ai_diagnosis_snapshot_capture_failed", {
        seatId: student.seatId,
        stage: "persist",
        code: error.code ?? "unknown",
      });
    }
    return;
  }
  if (!telemetryStore?.saveDiagnosisSnapshot || capturePending || !snapshot)
    return;
  // 최근 이력도 즉시 디스크에 기록하되 기존 메모리 조회 상한은 유지한다.
  try {
    telemetryStore.saveDiagnosisSnapshot(student, id, snapshot);
    student.diagnosisHistory.get(id).snapshotPersisted = true;
  } catch {
    // 디스크 기록 실패 시 기존 메모리 보존 및 오프로드 재시도 정책을 유지한다.
  }
  let inMemoryCount = 0;
  for (const entry of student.diagnosisHistory.values()) {
    if (entry.snapshot && !entry.snapshotOffloaded) inMemoryCount++;
  }
  if (inMemoryCount <= MAX_IN_MEMORY_DIAGNOSIS_SNAPSHOTS) return;
  // 오래된 진단 스냅샷 본문은 디스크로 오프로드해 장시간 운영 시 메모리 누적을 방지한다.
  for (const [entryId, entry] of student.diagnosisHistory) {
    if (inMemoryCount <= MAX_IN_MEMORY_DIAGNOSIS_SNAPSHOTS) break;
    if (!entry.snapshot || entry.snapshotOffloaded) continue;
    try {
      if (!entry.snapshotPersisted)
        telemetryStore.saveDiagnosisSnapshot(student, entryId, entry.snapshot);
      entry.snapshot = null;
      entry.snapshotOffloaded = true;
      inMemoryCount--;
    } catch {
      // 디스크 오프로드 실패 시 메모리 본문을 유지해 진단 이력 유실을 방지한다.
    }
  }
}

export async function loadDiagnosisEntry(student, id, telemetryStore = null) {
  const entry = student?.diagnosisHistory?.get(id);
  if (!entry) return null;
  if (entry.capturePending)
    return { analysis: entry.analysis, snapshot: null, capturePending: true };
  if (entry.snapshot?.diskDiagnosis)
    return { analysis: entry.analysis, snapshot: await entry.snapshot.load() };
  if (entry.snapshot !== null && !entry.snapshotOffloaded) {
    return { analysis: entry.analysis, snapshot: entry.snapshot };
  }
  if (!telemetryStore?.loadDiagnosisSnapshot) {
    return { analysis: entry.analysis, snapshot: entry.snapshot ?? null };
  }
  const snapshot = await telemetryStore.loadDiagnosisSnapshot(student, id);
  return { analysis: entry.analysis, snapshot };
}
