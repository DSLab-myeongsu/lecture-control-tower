import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { appendJsonRecordAsync } from "../src/logging/jsonJournal.js";

export function createLlmAnalysisJournal(root, run) {
  if (!root) return undefined;
  const directory = join(root, run.id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return {
    request: (entry) =>
      appendJsonRecordAsync(join(directory, "requests.jsonl"), entry),
    response: (entry) =>
      appendJsonRecordAsync(join(directory, "responses.jsonl"), entry),
  };
}
