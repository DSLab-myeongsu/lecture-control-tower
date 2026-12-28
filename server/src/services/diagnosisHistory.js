// 진단 요청 시점의 전체 워크스페이스 파일 목록을 조회하고 각 파일의 전체 본문을 별도 수집한다.
async function listWorkspaceFiles(student, agentTools, canSend, signal) {
  if (!agentTools?.invoke)
    return { listed: false, files: [], searchLimited: false };
  const files = [];
  let searchLimited = false;
  let listed = false;
  try {
    let offset = 0;
    while (offset !== null && offset <= 2000) {
      if (!canSend()) throw Error("Diagnosis capture cancelled");
      const page = await agentTools.invoke(
        student,
        "find_workspace_files",
        { offset },
        canSend,
        { signal },
      );
      if (!page?.ok || !Array.isArray(page.data?.files)) break;
      listed = true;
      for (const file of page.data.files) {
        if (typeof file === "string" && file) files.push(file);
      }
      if (page.data.searchLimited) searchLimited = true;
      const nextOffset = page.data.nextOffset;
      if (
        nextOffset === null ||
        nextOffset === undefined ||
        !Number.isSafeInteger(nextOffset) ||
        nextOffset <= offset
      )
        break;
      offset = nextOffset;
      if (offset > 2000) searchLimited = true;
    }
  } catch (error) {
    if (!canSend() || signal?.aborted) throw error;
  }
  return { listed, files, searchLimited };
}

function fallbackSnapshotFiles(snapshot) {
  const removed = new Set(snapshot.removedPaths ?? []);
  const projectSet = new Set(snapshot.projectFiles ?? []);
  const candidates = [
    ...(snapshot.projectFiles ?? []),
    ...(snapshot.sources ?? []).map((item) => item?.file),
    ...(snapshot.notebooks ?? []).map((item) => item?.file),
    ...(snapshot.openEditorFiles ?? []),
    snapshot.activeFile,
    snapshot.triggerFile,
    ...(snapshot.changedFiles ?? []).map((item) => item?.file),
    ...(snapshot.diagnostics ?? []).map((item) => item?.file),
  ];
  return candidates.filter(
    (file) =>
      typeof file === "string" &&
      file &&
      (!removed.has(file) || projectSet.has(file)),
  );
}

const MAX_DIAGNOSIS_FILES = 200;
const MAX_DIAGNOSIS_TOTAL_BYTES = 16 * 1024 * 1024;

export async function captureDiagnosisSnapshot(
  snapshot,
  student,
  agentTools,
  canSend,
  signal,
  {
    maxFiles = MAX_DIAGNOSIS_FILES,
    maxTotalBytes = MAX_DIAGNOSIS_TOTAL_BYTES,
  } = {},
) {
  const captured = structuredClone(snapshot);
  const existingSources = new Map(
    (snapshot.sources ?? [])
      .filter(
        (item) =>
          item?.file && typeof item.content === "string" && !item.truncated,
      )
      .map((item) => [item.file, item]),
  );
  const existingNotebooks = new Map(
    (snapshot.notebooks ?? [])
      .filter((item) => item?.file)
      .map((item) => [item.file, item]),
  );

  const {
    listed,
    files: discoveredFiles,
    searchLimited,
  } = await listWorkspaceFiles(student, agentTools, canSend, signal);

  const allFiles = [
    ...new Set(listed ? discoveredFiles : fallbackSnapshotFiles(snapshot)),
  ];
  if (!agentTools?.invoke) {
    captured.projectFiles = [...allFiles].sort();
    captured.diagnosisMissingFiles = [];
    captured.diagnosisCapturedAt = new Date().toISOString();
    return captured;
  }

  const files = allFiles.slice(0, maxFiles);
  let captureTruncated = allFiles.length > maxFiles;
  captured.sources = [];
  captured.notebooks = [];
  const missing = allFiles.slice(maxFiles);
  let totalBytes = 0;
  const roots =
    student?.workSnapshots?.[0]?.workspaceRoots ?? snapshot.workspaceRoots;

  const READ_CONCURRENCY = 2;
  let nextIndex = 0;
  async function readNextFile() {
    while (nextIndex < files.length) {
      if (!canSend()) throw Error("Diagnosis capture cancelled");
      const file = files[nextIndex++];
      if (totalBytes >= maxTotalBytes) {
        captureTruncated = true;
        missing.push(file);
        continue;
      }
      try {
        let offset = 0,
          version,
          format;
        const chunks = [];
        const root = roots
          ?.filter((item) => !item.prefix || file.startsWith(item.prefix + "/"))
          .sort((a, b) => (b.prefix?.length ?? 0) - (a.prefix?.length ?? 0))[0];
        let unsupported = false;
        while (true) {
          const result = await agentTools.invoke(
            student,
            "read_source_file",
            {
              file,
              dashboardOffset: offset,
              ...(version ? { dashboardVersion: version } : {}),
              ...(root ? { dashboardWorkspaceRoot: root.id } : {}),
            },
            canSend,
            { purpose: "dashboard", signal },
          );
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
            chunk.offset !== offset ||
            typeof chunk.content !== "string" ||
            (version && version !== chunk.version) ||
            (format && format !== chunk.format)
          )
            throw Error("Invalid source chunk");
          version = chunk.version;
          format = chunk.format;
          chunks.push(chunk.content);
          if (chunk.nextOffset === null) break;
          if (
            chunk.nextOffset !== offset + chunk.content.length ||
            chunk.nextOffset <= offset
          )
            throw Error("Invalid source offset");
          offset = chunk.nextOffset;
        }
        if (unsupported) continue;
        const content = chunks.join("");
        const contentBytes = Buffer.byteLength(content, "utf8");
        if (totalBytes + contentBytes > maxTotalBytes) {
          captureTruncated = true;
          missing.push(file);
          continue;
        }
        totalBytes += contentBytes;
        if (format === "notebook") captured.notebooks.push(JSON.parse(content));
        else
          captured.sources.push({
            file,
            content,
            startLine: 1,
            totalLines: content.split("\n").length,
            truncated: false,
          });
      } catch (error) {
        if (!canSend() || signal?.aborted) throw error;
        if (existingNotebooks.has(file)) {
          captured.notebooks.push(structuredClone(existingNotebooks.get(file)));
        } else if (existingSources.has(file)) {
          captured.sources.push(structuredClone(existingSources.get(file)));
        } else {
          missing.push(file);
        }
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, () =>
      readNextFile(),
    ),
  );

  captured.projectFiles = [...allFiles].sort();
  captured.projectUnchanged = false;
  captured.projectTruncated =
    captureTruncated ||
    (listed ? searchLimited : Boolean(snapshot.projectTruncated));
  captured.diagnosisMissingFiles = missing;
  captured.diagnosisCapturedAt = new Date().toISOString();
  return captured;
}

export const MAX_IN_MEMORY_DIAGNOSIS_SNAPSHOTS = 3;

export function saveDiagnosis(
  student,
  analysis,
  snapshot,
  telemetryStore = null,
) {
  student.diagnosisHistory ??= new Map();
  const id = analysis.analysisId ?? analysis.analyzedAt;
  if (student.diagnosisHistory.has(id)) student.diagnosisHistory.delete(id);
  student.diagnosisHistory.set(id, {
    analysis,
    snapshot,
    snapshotOffloaded: false,
  });
  if (!telemetryStore?.saveDiagnosisSnapshot) return;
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
  if (entry.snapshot !== null && !entry.snapshotOffloaded) {
    return { analysis: entry.analysis, snapshot: entry.snapshot };
  }
  if (!telemetryStore?.loadDiagnosisSnapshot) {
    return { analysis: entry.analysis, snapshot: entry.snapshot ?? null };
  }
  const snapshot = await telemetryStore.loadDiagnosisSnapshot(student, id);
  return { analysis: entry.analysis, snapshot };
}
