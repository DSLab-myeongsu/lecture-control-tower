import { readFile } from "node:fs/promises";

// 파일 내용의 버전이 같으면 진행 중인 읽기까지 공유한다.
export function createVersionedFileCache({
  maxEntries = 64,
  maxBytes = 16 * 1024 * 1024,
  read = readFile,
} = {}) {
  const entries = new Map();
  const pending = new Map();
  let cachedBytes = 0;

  function remove(path) {
    const entry = entries.get(path);
    if (!entry) return;
    cachedBytes -= entry.bytes.length;
    entries.delete(path);
  }

  async function get(path, version) {
    const cached = entries.get(path);
    if (cached?.version === version) {
      entries.delete(path);
      entries.set(path, cached);
      return cached.bytes;
    }
    const currentRead = pending.get(path);
    if (currentRead?.version === version) return currentRead.promise;

    const entry = { version, promise: null };
    entry.promise = Promise.resolve()
      .then(() => read(path))
      .then((bytes) => {
        // 새 버전의 읽기가 시작되면 이전 읽기 결과로 캐시를 덮어쓰지 않는다.
        if (pending.get(path) !== entry) return bytes;
        remove(path);
        if (bytes.length <= maxBytes && maxEntries > 0) {
          while (
            entries.size >= maxEntries ||
            cachedBytes + bytes.length > maxBytes
          ) {
            remove(entries.keys().next().value);
          }
          entries.set(path, { version, bytes });
          cachedBytes += bytes.length;
        }
        return bytes;
      })
      .finally(() => {
        if (pending.get(path) === entry) pending.delete(path);
      });
    pending.set(path, entry);
    return entry.promise;
  }

  return { get };
}
