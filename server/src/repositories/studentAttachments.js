import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { writeAtomicFile } from "../storage/atomicFile.js";

const JPEG_PREFIX = "data:image/jpeg;base64,";
const MAX_BASE64_LENGTH = 3 * 1024 * 1024;
const MAX_MEMORY_BYTES = 96 * 1024 * 1024;
const DEFAULT_PERSISTED_CACHE_BYTES = 24 * 1024 * 1024;

function isSafeCategory(category) {
  return category === "questions" || category === "help";
}

function attachmentFileName(id) {
  if (typeof id !== "string" || !id) return null;
  if (/^[A-Za-z0-9_-]{1,128}$/.test(id)) return `${id}.jpg`;
  return `${createHash("sha256").update(id).digest("hex")}.jpg`;
}

export function isValidAttachmentPath(attachmentPath) {
  if (typeof attachmentPath !== "string" || !attachmentPath) return false;
  if (
    attachmentPath.startsWith("/") ||
    attachmentPath.includes("\\") ||
    attachmentPath.includes("\0") ||
    attachmentPath.includes("..")
  ) {
    return false;
  }
  return /^attachments\/(questions|help)\/[A-Za-z0-9_-]{1,128}\.jpg$/.test(
    attachmentPath,
  );
}

function resolveAttachmentFile(runDirectory, attachmentPath) {
  if (!runDirectory || !isValidAttachmentPath(attachmentPath)) return null;
  const baseDir = resolve(runDirectory, "attachments");
  const target = resolve(runDirectory, attachmentPath);
  const rel = relative(baseDir, target);
  if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) return null;
  return target;
}

// JPEG 원본은 저널·이벤트 스트림에 넣지 않고 파일로 보관하며,
// 디스크에 저장된 항목은 제한된 LRU 캐시만 메모리에 유지해 장시간 운영 시 메모리 누적을 막는다.
export function createAttachments({
  runDirectory = null,
  onWriteError = () => {},
  maxMemoryBytes = MAX_MEMORY_BYTES,
  maxPersistedCacheBytes = DEFAULT_PERSISTED_CACHE_BYTES,
} = {}) {
  const images = new Map();
  let volatileBytes = 0;
  let persistedCacheBytes = 0;

  function touch(id, item) {
    images.delete(id);
    images.set(id, item);
  }

  function evictPersistedCache() {
    if (persistedCacheBytes <= maxPersistedCacheBytes) return;
    for (const [entryId, item] of images) {
      if (persistedCacheBytes <= maxPersistedCacheBytes) break;
      if (!item.path || !item.image) continue;
      persistedCacheBytes -= item.image.length;
      item.image = null;
      // 디스크 경로가 남아 있으므로 조회 시 파일에서 다시 읽을 수 있다.
      if (!item.timer) {
        images.delete(entryId);
      }
    }
  }

  function releaseMemoryForItem(item) {
    if (!item?.image) return;
    if (item.persisted) persistedCacheBytes -= item.image.length;
    else volatileBytes -= item.image.length;
    item.image = null;
  }

  function markPersisted(id, item, savedPath) {
    if (!item.persisted && item.image) {
      volatileBytes -= item.image.length;
      persistedCacheBytes += item.image.length;
      item.persisted = true;
    }
    item.path = savedPath;
    clearTimeout(item.timer);
    item.timer = null;
    touch(id, item);
    evictPersistedCache();
  }

  function remove(id) {
    const item = images.get(id);
    if (!item) return;
    releaseMemoryForItem(item);
    clearTimeout(item.timer);
    images.delete(id);
  }

  function persistImage(
    id,
    image,
    category,
    targetRunDirectory = runDirectory,
  ) {
    if (!targetRunDirectory || !image || !isSafeCategory(category)) return null;
    const fileName = attachmentFileName(id);
    if (!fileName) return null;
    const relativePath = `attachments/${category}/${fileName}`;
    const filePath = resolveAttachmentFile(targetRunDirectory, relativePath);
    if (!filePath) return null;
    if (!existsSync(filePath)) {
      const buffer =
        validatedCache?.image === image
          ? validatedCache.buffer
          : Buffer.from(image.slice(JPEG_PREFIX.length), "base64");
      if (validatedCache?.image === image) validatedCache = null;
      writeAtomicFile(filePath, buffer);
    }
    return relativePath;
  }

  function readPersistedImage(targetRunDirectory, relativePath) {
    const filePath = resolveAttachmentFile(targetRunDirectory, relativePath);
    if (!filePath || !existsSync(filePath)) return undefined;
    try {
      const buffer = readFileSync(filePath);
      if (!buffer.length) return undefined;
      return `${JPEG_PREFIX}${buffer.toString("base64")}`;
    } catch (error) {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }
  }

  function findPersistedPath(id, category, targetRunDirectory = runDirectory) {
    if (!targetRunDirectory || !id) return null;
    const fileName = attachmentFileName(id);
    if (!fileName) return null;
    const categories = isSafeCategory(category)
      ? [category]
      : ["questions", "help"];
    for (const cat of categories) {
      const candidate = `attachments/${cat}/${fileName}`;
      const filePath = resolveAttachmentFile(targetRunDirectory, candidate);
      if (filePath && existsSync(filePath)) return candidate;
    }
    return null;
  }

  let validatedCache = null;

  return {
    validate(image) {
      if (!image) return null;
      if (
        typeof image !== "string" ||
        image.length > MAX_BASE64_LENGTH ||
        !/^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]+={0,2}$/.test(image)
      )
        return "3MB 이하의 JPEG 화면만 첨부할 수 있어요.";
      const decoded = Buffer.from(image.slice(JPEG_PREFIX.length), "base64");
      if (!decoded.subarray(-2).equals(Buffer.from([255, 217])))
        return "3MB 이하의 JPEG 화면만 첨부할 수 있어요.";
      if (volatileBytes + image.length > maxMemoryBytes) {
        validatedCache = null;
        return "화면 저장 공간이 부족해요. 화면을 제외하고 보내 주세요.";
      }
      validatedCache = { image, buffer: decoded };
      return null;
    },
    save(
      id,
      image,
      { retain = false, category = null, persist = false } = {},
    ) {
      if (!image) return null;
      let item = images.get(id);
      if (!item) {
        const timer =
          retain || persist ? null : setTimeout(() => remove(id), 30 * 60_000);
        timer?.unref();
        item = { image, timer, path: null, category, persisted: false };
        images.set(id, item);
        volatileBytes += image.length;
      } else {
        if (category && !item.category) item.category = category;
        touch(id, item);
      }
      if (persist && category) {
        try {
          const savedPath = persistImage(id, item.image, category);
          if (savedPath) markPersisted(id, item, savedPath);
          return savedPath;
        } catch (error) {
          onWriteError(error);
          return null;
        }
      }
      return item.path;
    },
    persist(
      id,
      category,
      { runDirectory: targetRunDirectory = runDirectory } = {},
    ) {
      const item = images.get(id);
      const effectiveCategory = category ?? item?.category;
      if (!effectiveCategory) return null;
      if (item?.path && targetRunDirectory === runDirectory) {
        const existingPath = resolveAttachmentFile(
          targetRunDirectory,
          item.path,
        );
        if (existingPath && existsSync(existingPath)) return item.path;
      }
      if (item?.image) {
        try {
          const savedPath = persistImage(
            id,
            item.image,
            effectiveCategory,
            targetRunDirectory,
          );
          if (savedPath && targetRunDirectory === runDirectory) {
            markPersisted(id, item, savedPath);
          }
          return savedPath;
        } catch (error) {
          onWriteError(error);
          return null;
        }
      }
      return findPersistedPath(id, effectiveCategory, targetRunDirectory);
    },
    getPath(
      id,
      category = null,
      { runDirectory: targetRunDirectory = runDirectory } = {},
    ) {
      const item = images.get(id);
      if (item?.path && targetRunDirectory === runDirectory) {
        const existingPath = resolveAttachmentFile(
          targetRunDirectory,
          item.path,
        );
        if (existingPath && existsSync(existingPath)) return item.path;
      }
      return findPersistedPath(id, category, targetRunDirectory);
    },
    get(
      id,
      {
        path: requestedPath = null,
        runDirectory: targetRunDirectory = runDirectory,
      } = {},
    ) {
      const isCurrentRun = targetRunDirectory === runDirectory;
      if (isCurrentRun && id && images.has(id)) {
        const item = images.get(id);
        if (item.image) {
          touch(id, item);
          return item.image;
        }
      }
      if (!targetRunDirectory) return undefined;
      if (requestedPath) {
        return readPersistedImage(targetRunDirectory, requestedPath);
      }
      const persistedPath = findPersistedPath(id, null, targetRunDirectory);
      if (!persistedPath) return undefined;
      return readPersistedImage(targetRunDirectory, persistedPath);
    },
    remove,
    clear() {
      validatedCache = null;
      for (const id of [...images.keys()]) remove(id);
    },
    // 운영 모니터링·테스트용 메모리 사용량 확인
    stats() {
      return {
        cachedCount: images.size,
        volatileBytes,
        persistedCacheBytes,
      };
    },
  };
}
