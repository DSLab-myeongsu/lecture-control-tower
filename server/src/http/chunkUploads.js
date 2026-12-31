import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processUpload } from "./json.js";

export const CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
const MAX_RESERVED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_PENDING_UPLOADS = 256;
const MAX_SEAT_UPLOADS = 2;
const MAX_SEAT_RESERVED_BYTES = MAX_SNAPSHOT_BYTES;
const TTL_MS = 10 * 60 * 1000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const failure = (status, error, code) => ({
  status,
  data: { error, ...(code ? { code } : {}) },
});

export function createChunkUploads({
  maxConcurrentCommits = 2,
  uploadProcessor = processUpload,
  commitByteBudget = MAX_SNAPSHOT_BYTES,
} = {}) {
  const uploads = new Map();
  const busy = new Set();
  const seatUsage = new Map();
  let reservedBytes = 0;
  let closed = false;
  let activeCommits = 0;
  let activeCommitBytes = 0;
  const keyFor = (body) =>
    `${body.uploadSessionId ?? body.clientId}:${body.seatId}:${body.uploadId}`;
  async function discard(key) {
    const entry = uploads.get(key);
    if (!entry) return;
    uploads.delete(key);
    reservedBytes -= entry.totalBytes;
    const usage = seatUsage.get(entry.seatId);
    usage.count--;
    usage.bytes -= entry.totalBytes;
    if (!usage.count) seatUsage.delete(entry.seatId);
    if (entry.directory)
      await rm(entry.directory, { recursive: true, force: true });
  }
  const timer = setInterval(() => {
    for (const [key, entry] of uploads)
      if (!busy.has(key) && Date.now() - entry.touched > TTL_MS)
        void discard(key).catch(() => {});
  }, 30000);
  timer.unref();
  async function chunk(body) {
    const { uploadId, offset, totalBytes, data } = body;
    if (
      !uuid.test(uploadId ?? "") ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(totalBytes) ||
      totalBytes <= 0 ||
      (!Buffer.isBuffer(data) &&
        (typeof data !== "string" ||
          data.length > Math.ceil(CHUNK_BYTES / 3) * 4 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(data)))
    )
      return failure(400, "Invalid chunk");
    if (totalBytes > MAX_SNAPSHOT_BYTES)
      return failure(413, "Snapshot too large", "SNAPSHOT_TOO_LARGE");
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "base64");
    if (
      !bytes.length ||
      bytes.length > CHUNK_BYTES ||
      offset + bytes.length > totalBytes ||
      offset % CHUNK_BYTES !== 0 ||
      bytes.length !== Math.min(CHUNK_BYTES, totalBytes - offset)
    )
      return failure(400, "Invalid chunk length");
    const key = keyFor(body);
    if (closed || busy.has(key)) return failure(429, "Upload busy");
    busy.add(key);
    try {
      let entry = uploads.get(key);
      if (!entry) {
        if (offset !== 0)
          return failure(
            410,
            "Upload expired; restart from offset zero",
            "UPLOAD_EXPIRED",
          );
        if (
          uploads.size >= MAX_PENDING_UPLOADS ||
          reservedBytes + totalBytes > MAX_RESERVED_BYTES
        )
          return failure(429, "Upload storage busy");
        const usage = seatUsage.get(body.seatId) ?? { count: 0, bytes: 0 };
        if (
          usage.count >= MAX_SEAT_UPLOADS ||
          usage.bytes + totalBytes > MAX_SEAT_RESERVED_BYTES
        )
          return failure(429, "Seat upload storage busy", "SEAT_UPLOAD_LIMIT");
        // 비동기 파일 작업 전에 용량을 예약하여 동시 요청의 한도 우회를 막는다.
        usage.count++;
        usage.bytes += totalBytes;
        seatUsage.set(body.seatId, usage);
        reservedBytes += totalBytes;
        entry = {
          seatId: body.seatId,
          sessionId: body.uploadSessionId ?? body.clientId,
          totalBytes,
          received: 0,
          touched: Date.now(),
        };
        uploads.set(key, entry);
        try {
          entry.directory = await mkdtemp(join(tmpdir(), "lct-chunks-"));
          entry.path = join(entry.directory, "snapshot.json");
        } catch (error) {
          await discard(key);
          throw error;
        }
      }
      if (entry.cancelled)
        return failure(
          410,
          "Upload expired; restart from offset zero",
          "UPLOAD_EXPIRED",
        );
      if (entry.totalBytes !== totalBytes)
        return failure(400, "Upload size changed");
      entry.touched = Date.now();
      if (offset > entry.received)
        return failure(410, "Chunk missing; restart upload", "UPLOAD_EXPIRED");
      const file = await open(
        entry.path,
        offset === 0 && entry.received === 0 ? "w+" : "r+",
        0o600,
      );
      try {
        if (offset < entry.received) {
          const previous = Buffer.alloc(bytes.length);
          const { bytesRead } = await file.read(
            previous,
            0,
            previous.length,
            offset,
          );
          if (bytesRead !== bytes.length || !previous.equals(bytes))
            return failure(400, "Chunk content changed");
        } else {
          let written = 0;
          while (written < bytes.length) {
            const { bytesWritten } = await file.write(
              bytes,
              written,
              bytes.length - written,
              offset + written,
            );
            if (!bytesWritten)
              throw Object.assign(new Error("Chunk write stalled"), {
                code: "UPLOAD_WRITE_FAILED",
              });
            written += bytesWritten;
          }
          entry.received += bytes.length;
        }
      } finally {
        await file.close();
      }
      return { status: 200, data: { ok: true, receivedBytes: entry.received } };
    } finally {
      busy.delete(key);
      if (closed || uploads.get(key)?.cancelled) await discard(key);
    }
  }
  async function commit(body, operation) {
    const key = keyFor(body);
    if (closed || busy.has(key)) return failure(429, "Upload commit busy");
    const entry = uploads.get(key);
    if (!entry || entry.cancelled || entry.received !== entry.totalBytes)
      return failure(
        410,
        "Upload incomplete; restart upload",
        "UPLOAD_EXPIRED",
      );
    entry.touched = Date.now();
    // 워커 수와 전체 입력 크기를 함께 제한한다.
    if (
      activeCommits >= maxConcurrentCommits ||
      (activeCommits && activeCommitBytes + entry.totalBytes > commitByteBudget)
    )
      return failure(429, "Upload commit busy");
    busy.add(key);
    activeCommits++;
    activeCommitBytes += entry.totalBytes;
    try {
      const assembled = await open(entry.path, "r+");
      try {
        await assembled.sync();
      } finally {
        await assembled.close();
      }
      const normalizedPath = join(entry.directory, "normalized.json");
      let validation;
      try {
        validation = await uploadProcessor({
          path: entry.path,
          normalize: true,
          normalizedPath,
        });
      } catch (error) {
        if (error.code !== "INVALID_JSON") throw error;
        await discard(key);
        return failure(400, "Invalid snapshot JSON", "INVALID_SNAPSHOT");
      }
      const snapshot = validation?.snapshot;
      if (validation?.reason || (snapshot && snapshot.id !== body.uploadId)) {
        await discard(key);
        return failure(
          400,
          validation.reason ?? "snapshot id does not match upload id",
          "INVALID_SNAPSHOT",
        );
      }
      if (!snapshot)
        throw Object.assign(
          new Error("Snapshot processing returned no result"),
          { code: "SNAPSHOT_PROCESSING_FAILED" },
        );
      if (entry.cancelled)
        return failure(
          410,
          "Upload expired; restart from offset zero",
          "UPLOAD_EXPIRED",
        );
      const result = await operation(snapshot, normalizedPath);
      if (result.status < 500 && result.status !== 429) await discard(key);
      return result;
    } finally {
      activeCommits--;
      activeCommitBytes -= entry.totalBytes;
      busy.delete(key);
      if (closed || uploads.get(key)?.cancelled) await discard(key);
    }
  }
  async function discardSeat(seatId, keepSessionId = null) {
    const removals = [];
    for (const [key, entry] of uploads) {
      if (entry.seatId !== seatId || entry.sessionId === keepSessionId)
        continue;
      entry.cancelled = true;
      if (!busy.has(key)) removals.push(discard(key));
    }
    await Promise.all(removals);
  }
  return {
    chunk,
    commit,
    discardSeat,
    close() {
      closed = true;
      clearInterval(timer);
      const removals = [];
      for (const key of uploads.keys()) {
        if (!busy.has(key)) removals.push(discard(key).catch(() => {}));
      }
      return Promise.allSettled(removals);
    },
  };
}
