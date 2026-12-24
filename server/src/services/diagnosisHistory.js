// 진단 요청 시점의 전체 워크스페이스 파일 목록을 조회하고 각 파일의 전체 본문을 별도 수집한다.
async function listWorkspaceFiles(student, agentTools, canSend, signal) {
  if (!agentTools?.invoke) return { listed: false, files: [], searchLimited: false };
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

export async function captureDiagnosisSnapshot(
  snapshot,
  student,
  agentTools,
  canSend,
  signal,
) {
  const captured = structuredClone(snapshot);
  const existingSources = new Map(
    (snapshot.sources ?? [])
      .filter((item) => item?.file && typeof item.content === "string" && !item.truncated)
      .map((item) => [item.file, item]),
  );
  const existingNotebooks = new Map(
    (snapshot.notebooks ?? [])
      .filter((item) => item?.file)
      .map((item) => [item.file, item]),
  );

  const { listed, files: discoveredFiles, searchLimited } =
    await listWorkspaceFiles(student, agentTools, canSend, signal);

  const files = new Set(
    listed ? discoveredFiles : fallbackSnapshotFiles(snapshot),
  );
  if (!agentTools?.invoke) {
    captured.projectFiles = [...files].sort();
    captured.diagnosisMissingFiles = [];
    captured.diagnosisCapturedAt = new Date().toISOString();
    return captured;
  }

  captured.sources = [];
  captured.notebooks = [];
  const missing = [];
  const roots =
    student?.workSnapshots?.[0]?.workspaceRoots ?? snapshot.workspaceRoots;

  for (const file of files) {
    if (!canSend()) throw Error("Diagnosis capture cancelled");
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

  captured.projectFiles = [...files].sort();
  captured.projectUnchanged = false;
  captured.projectTruncated = listed
    ? searchLimited
    : Boolean(snapshot.projectTruncated);
  captured.diagnosisMissingFiles = missing;
  captured.diagnosisCapturedAt = new Date().toISOString();
  return captured;
}

export function saveDiagnosis(student, analysis, snapshot) {
  student.diagnosisHistory ??= new Map();
  student.diagnosisHistory.set(analysis.analysisId ?? analysis.analyzedAt, {
    analysis,
    snapshot,
  });
}
