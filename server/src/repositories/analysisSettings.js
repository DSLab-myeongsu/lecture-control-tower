import { readFileSync } from "node:fs";
import { writeAtomicJson } from "../storage/atomicFile.js";

export const DEFAULT_MAX_INPUT_TOKENS = 100_000;
const DEFAULT_MAX_TOTAL_INPUT_TOKENS = 300_000;
export const validTokenLimit = (value) =>
  Number.isSafeInteger(value) && value > 0;

// 서버 공통 설정: 재시작 후에도 조교가 저장한 값이 유지된다.
export function createAnalysisSettings(filePath = null) {
  let maxInputTokens = DEFAULT_MAX_INPUT_TOKENS;
  let maxTotalInputTokens = DEFAULT_MAX_TOTAL_INPUT_TOKENS;
  if (filePath) {
    try {
      const saved = JSON.parse(readFileSync(filePath, "utf8"));
      if (!validTokenLimit(saved.maxInputTokens))
        throw new Error("Invalid saved AI token limit");
      maxInputTokens = saved.maxInputTokens;
      if (
        saved.maxTotalInputTokens !== undefined &&
        !validTokenLimit(saved.maxTotalInputTokens)
      )
        throw new Error("Invalid saved AI cumulative token limit");
      maxTotalInputTokens =
        saved.maxTotalInputTokens ?? DEFAULT_MAX_TOTAL_INPUT_TOKENS;
      if (maxInputTokens > maxTotalInputTokens)
        throw new Error("Invalid saved AI token limit");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return {
    get: () => ({ maxInputTokens, maxTotalInputTokens }),
    set(value, total = maxTotalInputTokens) {
      if (!validTokenLimit(value) || !validTokenLimit(total) || value > total)
        throw new RangeError("Invalid AI token limit");
      if (filePath) {
        writeAtomicJson(filePath, {
          maxInputTokens: value,
          maxTotalInputTokens: total,
        });
      }
      maxInputTokens = value;
      maxTotalInputTokens = total;
      return { maxInputTokens, maxTotalInputTokens };
    },
  };
}
