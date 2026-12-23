import type { WorkFileCache } from "./workFileCache";

export interface FileRefreshFailure {
  snapshotId: string;
  attempts: number;
  retryAt: number;
}
export type FileRefreshFailures = Record<string, FileRefreshFailure>;

const MAX_AUTOMATIC_RETRIES = 5;

// 일시적인 조회 실패는 지수 백오프로 재시도하며 영구 실패는 반복 호출하지 않는다.
export function nextFileRefreshFailure(
  previous: FileRefreshFailure | undefined,
  snapshotId: string,
  now: number,
): FileRefreshFailure {
  const attempts =
    previous?.snapshotId === snapshotId ? previous.attempts + 1 : 1;
  return {
    snapshotId,
    attempts,
    retryAt:
      attempts > MAX_AUTOMATIC_RETRIES
        ? Infinity
        : now + 1000 * 2 ** (attempts - 1),
  };
}

export function nextFileRefresh(
  cache: WorkFileCache,
  failures: FileRefreshFailures,
  now: number,
) {
  return Object.values(cache).find(
    (entry) =>
      entry.requested &&
      entry.refresh &&
      (failures[entry.file]?.snapshotId !== entry.snapshotId ||
        failures[entry.file].retryAt <= now),
  );
}

export function nextFileRefreshTime(
  cache: WorkFileCache,
  failures: FileRefreshFailures,
  now: number,
) {
  return Object.values(cache).reduce((earliest, entry) => {
    const failure = failures[entry.file];
    return entry.refresh &&
      failure?.snapshotId === entry.snapshotId &&
      failure.retryAt > now
      ? Math.min(earliest, failure.retryAt)
      : earliest;
  }, Infinity);
}
