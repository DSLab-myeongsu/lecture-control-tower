import { shareUnchanged } from "./stableData.ts";
import type { WorkSnapshot } from "../../../shared/types/dashboard";
import { isRemovedPath, latestPathRemovalAt } from "./workFileCache.ts";
import { advanceWorkspaceScope, sameWorkspacePath } from "./workspaceScope.ts";
import type { WorkspaceScope } from "./workspaceScope";

interface Observation {
  id: string;
  at: string;
}
interface ProjectIndex {
  files: ReadonlyMap<string, Observation>;
  folders: ReadonlyMap<string, Observation>;
  removals: ReadonlyMap<string, string>;
  completeAt: string;
  scope?: WorkspaceScope;
}
const indexKey = Symbol("projectIndex");
type IndexedSnapshot = WorkSnapshot & { [indexKey]?: ProjectIndex };

// 프로젝트 경로는 최신 Problems/Terminal 스냅샷과 별도로 이벤트 순서에 따라 병합한다.
export function mergeProjectSnapshot(
  previous: IndexedSnapshot | undefined,
  incoming: WorkSnapshot,
): IndexedSnapshot {
  const prior = previous?.[indexKey];
  const { scope, outdated, changed } = advanceWorkspaceScope(
    prior?.scope,
    incoming,
  );
  if (outdated && previous) return previous;
  // 구조 정보가 없는 부분 이벤트는 기존 인덱스와 표시 경로를 그대로 유지한다.
  if (
    prior &&
    previous &&
    !changed &&
    (incoming.projectUnchanged ||
      incoming.projectTruncated ||
      !incoming.projectFiles) &&
    !incoming.projectFiles?.length &&
    !incoming.projectFolders?.length &&
    !incoming.pathRemovals?.length &&
    !incoming.removedPaths?.length
  ) {
    const latest =
      previous.capturedAt > incoming.capturedAt ? previous : incoming;
    return {
      ...shareUnchanged<WorkSnapshot>(previous, {
        ...latest,
        projectFiles: previous.projectFiles,
        projectFolders: previous.projectFolders,
        projectFileOrigins: previous.projectFileOrigins,
        projectFileObservedAt: previous.projectFileObservedAt,
        removedPaths: previous.removedPaths,
      }),
      [indexKey]: { ...prior, scope },
    };
  }
  const files = new Map(prior?.files),
    folders = new Map(prior?.folders);
  const removals = new Map(prior?.removals);
  let completeAt = prior?.completeAt ?? "";
  if (changed && prior?.scope && scope) {
    for (const paths of [files, folders, removals])
      for (const path of paths.keys())
        if (!sameWorkspacePath(path, prior.scope.roots, scope.roots))
          paths.delete(path);
    completeAt = "";
  }
  for (const { path, removedAt } of incoming.pathRemovals ??
    (incoming.removedPaths ?? []).map((path) => ({
      path,
      removedAt: incoming.capturedAt,
    }))) {
    if ((removals.get(path) ?? "") < removedAt) removals.set(path, removedAt);
    for (const paths of [files, folders])
      for (const [candidate, observation] of paths)
        if (observation.at <= removedAt && isRemovedPath(candidate, [path]))
          paths.delete(candidate);
  }
  // 완전한 탐색 결과는 그 시점까지의 경로만 대체하며 뒤늦은 이전 결과를 복원하지 않는다.
  if (
    incoming.projectFiles &&
    !incoming.projectTruncated &&
    !incoming.projectUnchanged &&
    incoming.capturedAt >= completeAt
  ) {
    completeAt = incoming.capturedAt;
    for (const [paths, currentPaths] of [
      [files, incoming.projectFiles ?? []],
      [folders, incoming.projectFolders ?? []],
    ] as const) {
      const current = new Set(currentPaths);
      for (const [path, observation] of paths)
        if (observation.at <= completeAt) {
          paths.delete(path);
          if (!current.has(path) && (removals.get(path) ?? "") < completeAt)
            removals.set(path, completeAt);
        }
    }
  }
  if (incoming.capturedAt >= completeAt) {
    const insert = (paths: Map<string, Observation>, values: string[]) => {
      for (const path of values) {
        if ((paths.get(path)?.at ?? "") > incoming.capturedAt) continue;
        if (latestPathRemovalAt(removals, path) > incoming.capturedAt) continue;
        paths.set(path, { id: incoming.id, at: incoming.capturedAt });
      }
    };
    insert(files, incoming.projectFiles ?? []);
    insert(folders, incoming.projectFolders ?? []);
  }
  const latest =
    previous && previous.capturedAt > incoming.capturedAt ? previous : incoming;
  const projectFileOrigins = Object.fromEntries(
    [...files].map(([path, { id }]) => [path, id]),
  );
  const next = {
    ...latest,
    projectFiles: [...files.keys()],
    projectFolders: [...folders.keys()],
    projectFileOrigins,
    projectFileObservedAt: Object.fromEntries(
      [...files].map(([path, { at }]) => [path, at]),
    ),
    removedPaths: [...removals.keys()],
  };
  // 내부 이벤트 인덱스는 별도로 유지하고 표시 데이터만 구조적으로 공유한다.
  return {
    ...shareUnchanged<WorkSnapshot>(previous ?? next, next),
    [indexKey]: { files, folders, removals, completeAt, scope },
  };
}
