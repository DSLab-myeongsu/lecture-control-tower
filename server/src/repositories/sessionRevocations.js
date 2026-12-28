import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeAtomicJson } from "../storage/atomicFile.js";

const MAX_REVOCATION_ENTRIES = 16_384;

function trimRevocationList(list) {
  if (list.length <= MAX_REVOCATION_ENTRIES) return list;
  return list.slice(list.length - MAX_REVOCATION_ENTRIES);
}

function syncRevocationSet(set, nextList, addedItems = []) {
  if (
    nextList.length >= MAX_REVOCATION_ENTRIES ||
    set.size + addedItems.length > MAX_REVOCATION_ENTRIES
  ) {
    set.clear();
    for (const item of nextList) set.add(item);
    return;
  }
  for (const item of addedItems) set.add(item);
}
import {
  registrationHistory,
  registrationRequestHash,
  registrationTokenHash,
} from "../services/studentAuth.js";

import { validLectureName } from "./lectureSettings.js";

const hashClientId = (clientId) =>
  createHash("sha256").update(clientId.toLowerCase()).digest("hex");

// 강제 해제 및 명시적 반납 기록을 강의 단위로 유지한다.
export function createSessionRevocationStore(
  filePath,
  lectureId,
  layoutGeneration,
) {
  let state = {
    lectureId,
    layoutGeneration,
    revokedClientHashes: [],
    closedRegistrationHashes: [],
  };
  if (filePath) {
    try {
      const saved = JSON.parse(readFileSync(filePath, "utf8"));
      if (
        !saved ||
        !(saved.lectureId === null || validLectureName(saved.lectureId)) ||
        typeof saved.layoutGeneration !== "string" ||
        !/^(?:initial|[a-f0-9-]{36})$/.test(saved.layoutGeneration) ||
        !Array.isArray(saved.revokedClientHashes) ||
        !saved.revokedClientHashes.every(
          (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash),
        ) ||
        (saved.closedRegistrationHashes !== undefined &&
          (!Array.isArray(saved.closedRegistrationHashes) ||
            !saved.closedRegistrationHashes.every(
              (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash),
            )))
      ) {
        throw new Error("Invalid session revocation state");
      }
      if (
        saved.lectureId === lectureId &&
        saved.layoutGeneration === layoutGeneration
      ) {
        state.revokedClientHashes = [...new Set(saved.revokedClientHashes)];
        state.closedRegistrationHashes = [
          ...new Set(saved.closedRegistrationHashes ?? []),
        ];
        // 기존 저장 파일의 좌석별 코드 관련 필드는 무시하고 접속 폐기 기록만 이관한다.
      }
    } catch (error) {
      // 손상된 인증 상태를 무시하면 해제된 세션과 반납된 등록 요청이 다시 활성화될 수 있다.
      if (error.code !== "ENOENT") throw error;
    }
  }
  function persist(nextState) {
    if (!filePath) return;
    writeAtomicJson(filePath, nextState);
  }
  // 디스크 저장이 성공한 경우에만 메모리 상태를 변경한다.
  function commit(nextState) {
    persist(nextState);
    state = nextState;
  }
  persist(state);
  const closedRegistrationHashes = new Set(state.closedRegistrationHashes);
  const revokedClientHashes = new Set(state.revokedClientHashes);

  return {
    isRegistrationClosed(clientId, connectId, token) {
      return (
        (typeof clientId === "string" &&
          typeof connectId === "string" &&
          closedRegistrationHashes.has(
            registrationRequestHash(clientId, connectId),
          )) ||
        (typeof clientId === "string" &&
          typeof token === "string" &&
          closedRegistrationHashes.has(registrationTokenHash(clientId, token)))
      );
    },
    closeRegistrationRequest(clientId, connectId) {
      const hash = registrationRequestHash(clientId, connectId);
      if (closedRegistrationHashes.has(hash)) return;
      const next = trimRevocationList([
        ...state.closedRegistrationHashes,
        hash,
      ]);
      commit({
        ...state,
        closedRegistrationHashes: next,
      });
      syncRevocationSet(closedRegistrationHashes, next, [hash]);
    },
    closeRegistration(student) {
      const newHashes = [...registrationHistory(student)].filter(
        (hash) => !closedRegistrationHashes.has(hash),
      );
      if (!newHashes.length) return;
      // 영속 저장이 성공하기 전에는 좌석을 반납하지 않는다. 서버 재시작 후에도 재등록을 차단한다.
      const next = trimRevocationList([
        ...state.closedRegistrationHashes,
        ...newHashes,
      ]);
      commit({
        ...state,
        closedRegistrationHashes: next,
      });
      syncRevocationSet(closedRegistrationHashes, next, newHashes);
    },
    has: (clientId) =>
      typeof clientId === "string" &&
      revokedClientHashes.has(hashClientId(clientId)),
    add(clientId) {
      const hash = hashClientId(clientId);
      if (!revokedClientHashes.has(hash)) {
        const next = trimRevocationList([...state.revokedClientHashes, hash]);
        commit({
          ...state,
          revokedClientHashes: next,
        });
        syncRevocationSet(revokedClientHashes, next, [hash]);
      }
    },
  };
}
