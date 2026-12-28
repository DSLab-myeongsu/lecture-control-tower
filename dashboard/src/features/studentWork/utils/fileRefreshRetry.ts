import type { WorkFileCache } from "./workFileCache";

interface FileRefreshFailure {
  snapshotId: string;
  attempts: number;
  retryAt: number;
  previewVersion?: string;
  permanent?: boolean;
}
export type FileRefreshFailures = Record<string, FileRefreshFailure>;

const MAX_RETRY_DELAY_MS = 60_000;
const LONG_RETRY_DELAY_MS = 300_000;

export function matchingFailure(
  entry: WorkFileCache[string],
  failures: FileRefreshFailures,
) {
  const failure = Object.hasOwn(failures, entry.file)
    ? failures[entry.file]
    : undefined;
  return failure?.snapshotId === entry.snapshotId &&
    failure.previewVersion === entry.previewVersion
    ? failure
    : undefined;
}

// 동일 버전의 반복 실패는 제한하고 변경된 파일은 새로 조회한다.
export function nextFileRefreshFailure(
  previous: FileRefreshFailure | undefined,
  snapshotId: string,
  now: number,
  permanent = false,
  previewVersion?: string,
): FileRefreshFailure {
  const attempts =
    previous?.snapshotId === snapshotId &&
    previous.previewVersion === previewVersion
      ? previous.attempts + 1
      : 1;
  return {
    snapshotId,
    attempts,
    previewVersion,
    permanent,
    retryAt: permanent
      ? Infinity
      : now +
        (attempts >= 7
          ? LONG_RETRY_DELAY_MS
          : Math.min(
              MAX_RETRY_DELAY_MS,
              1000 * 2 ** Math.min(attempts - 1, 6),
            )),
  };
}

// 서버의 동시 상세 조회 상한에 맞춰 파일 두 개씩 처리한다.
export function nextFileRefreshBatch(
  cache: WorkFileCache,
  failures: FileRefreshFailures,
  now: number,
  priorityFiles: readonly string[] = [],
  inFlight: readonly WorkFileCache[string][] = [],
) {
  const eligible = (entry: WorkFileCache[string]) =>
    entry.requested &&
    entry.refresh &&
    (matchingFailure(entry, failures)?.retryAt ?? 0) <= now;
  // 우선순위 변경으로 유효한 진행 중 요청을 취소하지 않는다.
  const batch = inFlight
    .flatMap((request) => {
      const entry = Object.hasOwn(cache, request.file)
        ? cache[request.file]
        : undefined;
      return entry &&
        eligible(entry) &&
        entry.snapshotId === request.snapshotId &&
        entry.previewVersion === request.previewVersion
        ? [entry]
        : [];
    })
    .slice(0, 2);
  if (batch.length === 2) return batch;
  const priorities = new Set(priorityFiles);
  // 진행 중인 일반 조회가 있으면 남은 슬롯을 우선 대상에 배정한다.
  if (!batch.some((entry) => priorities.has(entry.file))) {
    for (const file of priorities) {
      const entry = Object.hasOwn(cache, file) ? cache[file] : undefined;
      if (entry && eligible(entry) && !batch.includes(entry)) {
        batch.push(entry);
        break;
      }
    }
  }
  if (batch.length < 2)
    for (const file in cache) {
      if (!Object.hasOwn(cache, file)) continue;
      const entry = cache[file];
      if (
        eligible(entry) &&
        !batch.includes(entry) &&
        (batch.length === 0 || !priorities.has(file))
      )
        batch.push(entry);
      if (batch.length === 2) break;
    }
  if (batch.length < 2) {
    for (const file of priorities) {
      const entry = Object.hasOwn(cache, file) ? cache[file] : undefined;
      if (entry && eligible(entry) && !batch.includes(entry)) batch.push(entry);
      if (batch.length === 2) break;
    }
  }
  return batch;
}

// 연결 복구 시 장기 백오프 중인 조회를 즉시 다시 허용한다.
export function resetExhaustedFileRefreshFailures(
  failures: FileRefreshFailures,
) {
  return Object.fromEntries(
    Object.entries(failures).filter(
      ([, failure]) =>
        failure.permanent ||
        (failure.attempts <= 5 && Number.isFinite(failure.retryAt)),
    ),
  );
}

export function nextFileRefreshTime(
  cache: WorkFileCache,
  failures: FileRefreshFailures,
  now: number,
) {
  return Object.values(cache).reduce((earliest, entry) => {
    const failure = matchingFailure(entry, failures);
    return entry.requested && entry.refresh && failure && failure.retryAt > now
      ? Math.min(earliest, failure.retryAt)
      : earliest;
  }, Infinity);
}
