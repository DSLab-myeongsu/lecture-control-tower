import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_IN_MEMORY_DIAGNOSIS_SNAPSHOTS,
  loadDiagnosisEntry,
  saveDiagnosis,
} from "../../src/services/diagnosisHistory.js";
import { createTelemetryStore } from "../../src/repositories/studentTelemetry.js";

test("오류 진단 이력이 상한을 초과하면 오래된 스냅샷을 디스크로 오프로드하고 조회 시 복원한다", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lct-diag-offload-"));
  const store = createTelemetryStore(
    dir,
    { id: "run-1", startedAt: "2026-12-27T00:00:00.000Z" },
    { nested: true },
  );
  try {
    const student = {
      seatId: "seat-1",
      telemetrySessionId: "session-1",
    };
    const total = MAX_IN_MEMORY_DIAGNOSIS_SNAPSHOTS + 3;
    for (let i = 1; i <= total; i++) {
      saveDiagnosis(
        student,
        {
          analysisId: `diag-${i}`,
          analyzedAt: `2026-12-27T00:00:${String(i).padStart(2, "0")}.000Z`,
          errorType: "TypeError",
        },
        {
          id: `snap-${i}`,
          sources: [{ file: "main.py", content: `print(${i})` }],
        },
        store,
      );
    }

    // 모든 진단 메타데이터는 세션 동안 보존된다.
    assert.equal(student.diagnosisHistory.size, total);

    // 오래된 3건은 메모리에서 해제되어 디스크로 오프로드된다.
    for (let i = 1; i <= 3; i++) {
      const entry = student.diagnosisHistory.get(`diag-${i}`);
      assert.equal(entry.snapshot, null);
      assert.equal(entry.snapshotOffloaded, true);
      const loaded = await loadDiagnosisEntry(student, `diag-${i}`, store);
      assert.equal(loaded.analysis.analysisId, `diag-${i}`);
      assert.equal(loaded.snapshot.sources[0].content, `print(${i})`);
    }

    // 최근 상한 건수만큼만 메모리에 유지된다.
    for (let i = 4; i <= total; i++) {
      const entry = student.diagnosisHistory.get(`diag-${i}`);
      assert.equal(entry.snapshotOffloaded, false);
      assert.equal(entry.snapshot.sources[0].content, `print(${i})`);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
