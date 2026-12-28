import { postWorkerResult } from "../workerMessages.js";
import { parentPort } from "node:worker_threads";
import { readFile, writeFile } from "node:fs/promises";
import {
  normalizeWorkSnapshot,
  workSnapshotValidationError,
} from "../repositories/studentTelemetry.js";

async function handleUpload(workerData) {
  let stage = "read_snapshot";
  try {
    let input = workerData.snapshot;
    if (workerData.path) {
      const text = await readFile(workerData.path, "utf8");
      stage = "parse_json";
      try {
        input = JSON.parse(text);
      } catch (error) {
        if (error instanceof SyntaxError)
          throw Object.assign(new Error("Invalid JSON"), {
            code: "INVALID_JSON",
          });
        throw error;
      }
    }
    stage = "normalize_snapshot";
    let result = input;
    if (workerData.normalize) {
      const reason = workSnapshotValidationError(input);
      if (reason) result = { snapshot: null, reason };
      else {
        const snapshot = normalizeWorkSnapshot(input);
        if (!snapshot || snapshot.id !== input.id)
          throw Object.assign(
            new Error("Snapshot normalization returned an unexpected result"),
            { code: "SNAPSHOT_PROCESSING_FAILED" },
          );
        if (workerData.normalizedPath) {
          await writeFile(workerData.normalizedPath, JSON.stringify(snapshot), {
            mode: 0o600,
          });
          result = {
            snapshot: {
              id: snapshot.id,
              capturedAt: snapshot.capturedAt,
              trigger: snapshot.trigger,
              hasError: snapshot.hasError,
              analysisTargetId: snapshot.analysisTarget?.id ?? null,
              sourceCount: snapshot.sources?.length ?? 0,
              projectFileCount: snapshot.projectFiles?.length ?? 0,
              projectTruncated: snapshot.projectTruncated === true,
              projectUnchanged: snapshot.projectUnchanged === true,
              workspaceRoots: snapshot.workspaceRoots,
            },
            reason: null,
          };
        } else result = { snapshot, reason: null };
      }
    }
    stage = "worker_response";
    postWorkerResult(parentPort, { result });
  } catch (error) {
    postWorkerResult(parentPort, {
      error: error.message,
      code: error.code ?? "UPLOAD_WORKER_FAILED",
      stage,
    });
  }
}

parentPort.on("message", (workerData) => {
  void handleUpload(workerData);
});
