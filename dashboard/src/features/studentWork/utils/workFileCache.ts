import type {
  NotebookSnapshot,
  WorkSnapshot,
} from "../../../shared/types/dashboard";

import { advanceWorkspaceScope, sameWorkspacePath } from "./workspaceScope.ts";
import type { WorkspaceScope } from "./workspaceScope";

const workspaceScope = Symbol("workspaceScope");
const projectMembership = Symbol("projectMembership");
interface ProjectMembership {
  files: ReadonlyMap<string, string>;
  completeAt: string;
  completeFiles: ReadonlySet<string>;
}
type Source = WorkSnapshot["sources"][number];

export interface WorkFileEntry {
  file: string;
  snapshotId: string;
  observedAt: string;
  source?: Source;
  notebook?: NotebookSnapshot;
  full: boolean;
  requested: boolean;
  refresh: boolean;
  stale?: boolean;
  previewVersion?: string;
  lastChangeCollectorId?: string;
  lastChangeRevision?: number;
}

// 삭제 시점은 조회 세션에만 보관하며 파일 목록에는 노출하지 않는다.
const removalVersions = Symbol("workFileRemovalVersions");
export type WorkFileCache = Record<string, WorkFileEntry> & {
  [removalVersions]?: ReadonlyMap<string, string>;
  [workspaceScope]?: WorkspaceScope;
  [projectMembership]?: ProjectMembership;
};

function latestRemovalAt(cache: WorkFileCache, file: string) {
  let latest = "";
  for (const [path, time] of cache[removalVersions] ?? [])
    if (time > latest && isRemovedPath(file, [path])) latest = time;
  return latest;
}

function findEntry(cache: WorkFileCache, file: string) {
  return Object.hasOwn(cache, file) ? cache[file] : undefined;
}

export function isRemovedPath(file: string, removedPaths: string[] = []) {
  return removedPaths.some(
    (path) => file === path || file.startsWith(path + "/"),
  );
}

function isIncompleteNotebook(notebook: NotebookSnapshot) {
  return (
    notebook.collectionIncomplete === true ||
    (!notebook.contentVersion &&
      (notebook.totalCells ?? 0) > 0 &&
      !notebook.cells.length)
  );
}

export function mergeWorkFiles(
  cache: WorkFileCache,
  snapshot: WorkSnapshot,
): WorkFileCache {
  const previousScope = cache[workspaceScope];
  const {
    scope,
    outdated,
    changed: scopeChanged,
  } = advanceWorkspaceScope(previousScope, snapshot);
  if (outdated) return cache;
  let next = cache;
  if (scope !== previousScope) next = { ...next, [workspaceScope]: scope };
  const oldMembership = cache[projectMembership];
  const members = new Map(oldMembership?.files);
  let completeAt = oldMembership?.completeAt ?? "";
  let completeFiles = oldMembership?.completeFiles ?? new Set<string>();
  let membershipChanged = false;
  if (scopeChanged && previousScope && scope) {
    for (const file of Object.keys(next))
      if (!sameWorkspacePath(file, previousScope.roots, scope.roots))
        delete next[file];
    next[removalVersions] = new Map(
      [...(cache[removalVersions] ?? [])].filter(([path]) =>
        sameWorkspacePath(path, previousScope.roots, scope.roots),
      ),
    );
    for (const file of members.keys())
      if (!sameWorkspacePath(file, previousScope.roots, scope.roots))
        members.delete(file);
    completeAt = "";
    completeFiles = new Set<string>();
    membershipChanged = true;
  }
  const removals = [
    ...(snapshot.pathRemovals ??
      (snapshot.removedPaths ?? []).map((path) => ({
        path,
        removedAt: snapshot.capturedAt,
      }))),
  ];
  // 누락된 구조 이벤트는 완전한 탐색 결과로 보완한다. 부분 결과에서의 누락은 삭제로 해석하지 않는다.
  if (
    snapshot.projectFiles &&
    snapshot.projectTruncated !== true &&
    snapshot.capturedAt >= completeAt
  ) {
    const listed = new Set(snapshot.projectFiles);
    // 경로 탐색에서 누락되어 본문 또는 직접 조회로만 알려진 파일도 확인한다.
    const knownFiles = new Map(members);
    for (const [file, entry] of Object.entries(next))
      if ((knownFiles.get(file) ?? "") < entry.observedAt)
        knownFiles.set(file, entry.observedAt);
    for (const [file, at] of knownFiles)
      if (at <= snapshot.capturedAt && !listed.has(file))
        removals.push({ path: file, removedAt: snapshot.capturedAt });
    if (snapshot.capturedAt !== completeAt) {
      completeAt = snapshot.capturedAt;
      completeFiles = listed;
      membershipChanged = true;
    }
  }
  for (const [file, at] of members)
    if (
      removals.some(
        ({ path, removedAt }) => at <= removedAt && isRemovedPath(file, [path]),
      )
    ) {
      members.delete(file);
      membershipChanged = true;
    }
  if (snapshot.capturedAt >= completeAt) {
    for (const file of snapshot.projectFiles ?? [])
      if (
        (members.get(file) ?? "") < snapshot.capturedAt &&
        latestRemovalAt(next, file) <= snapshot.capturedAt &&
        !removals.some(
          ({ path, removedAt }) =>
            removedAt > snapshot.capturedAt && isRemovedPath(file, [path]),
        )
      ) {
        members.set(file, snapshot.capturedAt);
        membershipChanged = true;
      }
  }
  if (membershipChanged)
    next = {
      ...next,
      [projectMembership]: { files: members, completeAt, completeFiles },
    };
  if (removals.length) {
    const versions = new Map(next[removalVersions]);
    for (const { path, removedAt } of removals)
      if ((versions.get(path) ?? "") < removedAt) versions.set(path, removedAt);
    next = { ...next, [removalVersions]: versions };
  }
  // 삭제 또는 이름 변경된 폴더의 하위 파일만 제거하고 나머지 조회 내용은 유지한다.
  for (const [file, entry] of Object.entries(next)) {
    if (
      removals.some(
        ({ path, removedAt }) =>
          entry.observedAt <= removedAt && isRemovedPath(file, [path]),
      )
    ) {
      if (next === cache) next = { ...cache };
      delete next[file];
    }
  }

  function put(file: string, source?: Source, notebook?: NotebookSnapshot) {
    // 최신 완전 탐색에 없던 경로는 뒤늦게 도착한 본문으로 복원하지 않는다.
    if (snapshot.capturedAt < completeAt && !completeFiles.has(file)) return;
    const removedAt = latestRemovalAt(next, file);
    if (
      removedAt > snapshot.capturedAt ||
      (removedAt === snapshot.capturedAt &&
        !snapshot.projectFiles?.includes(file))
    )
      return;
    const previous = findEntry(next, file);
    if (previous && previous.observedAt > snapshot.capturedAt) return;
    if (notebook && isIncompleteNotebook(notebook)) {
      // 읽기 실패는 실제 빈 셀이나 정상적인 수집량 제한과 구별한다.
      next = {
        ...next,
        [file]: {
          ...previous,
          file,
          snapshotId: snapshot.id,
          observedAt: snapshot.capturedAt,
          notebook:
            previous?.notebook ?? (previous?.source ? undefined : notebook),
          full: previous?.full ?? false,
          requested: previous?.requested ?? false,
          stale: true,
          refresh: previous?.requested ?? false,
        },
      };
      return;
    }

    const previewVersion =
      source?.contentVersion ??
      notebook?.contentVersion ??
      JSON.stringify(source ?? notebook);
    const changed = !previous || previous.previewVersion !== previewVersion;
    const explicitlyChanged =
      snapshot.triggerFile === file &&
      [
        "file_saved",
        "notebook_error",
        "notebook_opened",
        "error_resolved",
      ].includes(snapshot.trigger);

    if (
      previous &&
      !changed &&
      !(
        previous.full &&
        explicitlyChanged &&
        !source?.contentVersion &&
        !notebook?.contentVersion
      )
    ) {
      // 동일 내용은 재사용하되 뒤늦게 도착한 과거 이벤트를 구별할 수 있도록 시간을 기록한다.
      if (previous.observedAt < snapshot.capturedAt)
        next = {
          ...next,
          [file]: {
            ...previous,
            observedAt: snapshot.capturedAt,
            stale: false,
            snapshotId: previous.refresh ? previous.snapshotId : snapshot.id,
          },
        };
      return;
    }

    // 이벤트 본문 자체가 완전한 일반 파일이면 별도 전체 조회가 필요하지 않다.
    const completeSource = Boolean(
      source &&
      !source.truncated &&
      source.startLine === 1 &&
      !/\.ipynb$/i.test(file),
    );
    const retainFull = previous?.full && !completeSource;
    const entry: WorkFileEntry = {
      file,
      snapshotId: snapshot.id,
      observedAt: snapshot.capturedAt,
      source: retainFull ? previous.source : source,
      notebook: retainFull ? previous.notebook : notebook,
      full: Boolean(previous?.full || (previous?.requested && completeSource)),
      requested: previous?.requested ?? false,
      stale: false,
      refresh: Boolean(
        previous?.requested &&
        !completeSource &&
        (changed || explicitlyChanged),
      ),
      previewVersion,
      lastChangeCollectorId: previous?.lastChangeCollectorId,
      lastChangeRevision: previous?.lastChangeRevision,
    };
    next = { ...next, [file]: entry };
  }

  for (const source of snapshot.sources) put(source.file, source);
  for (const notebook of snapshot.notebooks ?? [])
    put(notebook.file, undefined, notebook);

  // 이벤트에 본문이 없는 변경 파일도 이전에 수집한 파일인 경우 개별 갱신한다.
  const provided = new Set([
    ...snapshot.sources.map((source) => source.file),
    ...(snapshot.notebooks ?? [])
      .filter((notebook) => !isIncompleteNotebook(notebook))
      .map((notebook) => notebook.file),
  ]);
  for (const { file, revision } of snapshot.changedFiles ?? []) {
    const previous = findEntry(next, file);
    if (
      !previous ||
      // 순번은 동일 수집기 내에서만 비교하고 이전 이벤트는 관측 시각으로 거른다.
      (previous.lastChangeCollectorId === snapshot.collectorGenerationId &&
        (previous.lastChangeRevision ?? 0) >= revision) ||
      previous.observedAt > snapshot.capturedAt
    )
      continue;
    next = {
      ...next,
      [file]: {
        ...previous,
        lastChangeCollectorId: snapshot.collectorGenerationId,
        lastChangeRevision: revision,
        ...(!provided.has(file)
          ? {
              snapshotId: snapshot.id,
              observedAt: snapshot.capturedAt,
              stale: true,
              refresh: previous.requested,
            }
          : {}),
      },
    };
  }

  // 구버전 확장 또는 변경 경로 정보가 없는 저장 이벤트에도 대응한다.
  const triggerFile = snapshot.triggerFile;
  if (
    triggerFile &&
    snapshot.trigger === "file_saved" &&
    !provided.has(triggerFile) &&
    !snapshot.changedFiles?.some((item) => item.file === triggerFile)
  ) {
    const previous = findEntry(next, triggerFile);
    if (previous && previous.observedAt <= snapshot.capturedAt)
      next = {
        ...next,
        [triggerFile]: {
          ...previous,
          snapshotId: snapshot.id,
          observedAt: snapshot.capturedAt,
          stale: true,
          refresh: previous.requested,
        },
      };
  }
  return next;
}

export function requestWorkFile(
  cache: WorkFileCache,
  file: string,
  snapshot: WorkSnapshot,
): WorkFileCache {
  const previous = findEntry(cache, file);
  const listedInCurrentEvidence =
    snapshot.sources.some((source) => source.file === file) ||
    snapshot.notebooks?.some((notebook) => notebook.file === file) ||
    snapshot.triggerFile === file ||
    snapshot.activeFile === file ||
    snapshot.openEditorFiles?.includes(file) ||
    snapshot.diagnostics.some((diagnostic) => diagnostic.file === file) ||
    snapshot.changedFiles?.some((item) => item.file === file);
  const observedAt = listedInCurrentEvidence
    ? snapshot.capturedAt
    : ((snapshot.projectFileObservedAt &&
      Object.hasOwn(snapshot.projectFileObservedAt, file)
        ? snapshot.projectFileObservedAt[file]
        : undefined) ??
      previous?.observedAt ??
      snapshot.capturedAt);
  const membership = cache[projectMembership];
  if (
    membership &&
    observedAt < membership.completeAt &&
    !membership.completeFiles.has(file)
  )
    return cache;
  const removedAt = latestRemovalAt(cache, file);
  if (
    removedAt > observedAt ||
    (removedAt === observedAt && !snapshot.projectFiles?.includes(file))
  )
    return cache;
  if (previous?.full && !previous.refresh && !previous.stale) return cache;
  const origin = snapshot.projectFileOrigins;
  const authorizationSnapshotId = listedInCurrentEvidence
    ? snapshot.id
    : origin && Object.hasOwn(origin, file)
      ? origin[file]
      : snapshot.projectFiles?.includes(file)
        ? snapshot.id
        : (previous?.snapshotId ?? snapshot.id);

  return {
    ...cache,
    [file]: {
      ...previous,
      file,
      snapshotId: authorizationSnapshotId,
      observedAt:
        previous && previous.observedAt > observedAt
          ? previous.observedAt
          : observedAt,
      full: previous?.full ?? false,
      requested: true,
      refresh: true,
    },
  };
}

export function completeWorkFile(
  cache: WorkFileCache,
  request: WorkFileEntry,
  result: { source?: Source; notebook?: NotebookSnapshot },
): WorkFileCache {
  // 늦게 도착한 이전 이벤트의 응답은 새 파일 버전을 덮어쓰지 않는다.
  const current = findEntry(cache, request.file);
  if (
    !current?.refresh ||
    current.snapshotId !== request.snapshotId ||
    current.previewVersion !== request.previewVersion
  )
    return cache;
  return {
    ...cache,
    [request.file]: {
      ...current,
      ...result,
      full: true,
      stale: false,
      refresh: false,
      previewVersion:
        result.source?.contentVersion ??
        result.notebook?.contentVersion ??
        request.previewVersion,
    },
  };
}
