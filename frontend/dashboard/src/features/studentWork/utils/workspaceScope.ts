import type { WorkSnapshot } from "../../../shared/types/dashboard";

type Roots = NonNullable<WorkSnapshot["workspaceRoots"]>;
export interface WorkspaceScope {
  roots: Roots;
  key: string;
  observedAt: string;
  changedAt: string;
}

export function advanceWorkspaceScope(
  previous: WorkspaceScope | undefined,
  snapshot: WorkSnapshot,
) {
  if (!snapshot.workspaceRoots)
    return {
      scope: previous,
      outdated: Boolean(previous && snapshot.capturedAt < previous.changedAt),
      changed: false,
    };
  const roots = snapshot.workspaceRoots;
  const key = JSON.stringify(
    roots.map(({ id, prefix }) => [id, prefix]).sort(),
  );
  if (!previous)
    return {
      scope: { roots, key, observedAt: snapshot.capturedAt, changedAt: "" },
      outdated: false,
      changed: false,
    };
  if (
    snapshot.capturedAt < previous.changedAt ||
    (key !== previous.key && snapshot.capturedAt <= previous.observedAt)
  )
    return { scope: previous, outdated: true, changed: false };
  const changed = key !== previous.key;
  return {
    scope:
      snapshot.capturedAt > previous.observedAt
        ? {
            roots,
            key,
            observedAt: snapshot.capturedAt,
            changedAt: changed ? snapshot.capturedAt : previous.changedAt,
          }
        : previous,
    outdated: false,
    changed,
  };
}

export function sameWorkspacePath(file: string, before: Roots, after: Roots) {
  const owner = (roots: Roots) =>
    roots
      .filter(
        ({ prefix }) =>
          !prefix || file === prefix || file.startsWith(prefix + "/"),
      )
      .sort((first, second) => second.prefix.length - first.prefix.length)[0];
  const oldRoot = owner(before),
    newRoot = owner(after);
  return Boolean(
    oldRoot &&
    newRoot &&
    oldRoot.id === newRoot.id &&
    oldRoot.prefix === newRoot.prefix,
  );
}
