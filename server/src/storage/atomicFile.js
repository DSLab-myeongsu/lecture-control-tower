import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// 임시 파일에 기록을 완료한 뒤 교체하므로 기존 설정이 부분 기록으로 손상되지 않는다.
export function writeAtomicFile(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, content, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    renameSync(temporaryPath, filePath);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

export function writeAtomicJson(filePath, value) {
  writeAtomicFile(filePath, JSON.stringify(value, null, 2));
}
