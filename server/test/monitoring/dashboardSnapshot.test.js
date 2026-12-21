import { test } from "node:test";
import assert from "node:assert/strict";
test("current dashboard payload discards fields not rendered and keeps one terminal record", async () => {
  const { normalizeWorkSnapshot, normalizeTelemetry } =
    await import("../../src/repositories/studentTelemetry.js");
  const { randomUUID } = await import("node:crypto");
  const capturedAt = new Date().toISOString();
  const normalized = normalizeWorkSnapshot({
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt,
    trigger: "file_saved",
    projectFiles: ["main.py", "other.py", ".env"],
    sources: [
      {
        file: "main.py",
        content: "print(1)",
        startLine: 1,
        language: "python",
        cursorLine: 2,
        unused: "discard",
      },
    ],
    diagnostics: [
      {
        file: "main.py",
        severity: "errors",
        line: 1,
        code: "x",
        column: 2,
        source: "test",
        message: "NameError",
      },
      { file: "main.py", severity: "hints", message: "hint" },
    ],
    projectSources: [{ file: "other.py", content: "NOT_COLLECTED" }],
    analysis: { unused: "discard" },
    terminalExecutions: [
      {
        executionId: "one",
        at: capturedAt,
        command: "python main.py",
        exitCode: 1,
        output: "NameError",
        unused: "discard",
      },
    ],
  });
  assert.deepEqual(normalized.projectFiles, ["main.py", "other.py"]);
  assert.equal(normalized.sources.length, 1);
  assert.equal(normalized.sources[0].unused, undefined);
  assert.equal(normalized.sources[0].language, undefined);
  assert.equal(normalized.sources[0].cursorLine, undefined);
  assert.equal(normalized.diagnostics.length, 1);
  assert.deepEqual(Object.keys(normalized.diagnostics[0]).sort(), [
    "cellIndex",
    "code",
    "column",
    "file",
    "line",
    "message",
    "severity",
    "source",
  ]);
  assert.equal(
    normalizeWorkSnapshot({ ...normalized, dashboardVersion: undefined }),
    null,
  );
  assert.equal(
    normalizeTelemetry({
      schemaVersion: 2,
      capturedAt,
      diagnostics: { counts: { errors: 9 } },
    }),
    null,
  );
  assert.equal(normalized.analysis, undefined);
  assert.equal(normalized.projectSources, undefined);
  assert.equal(normalized.terminalExecutions[0].output, "NameError");
  assert.equal(normalized.terminalExecutions[0].unused, undefined);
  assert.equal(
    normalizeTelemetry({
      summaryOnly: true,
      schemaVersion: 1,
      capturedAt,
      diagnostics: { counts: { errors: 2 } },
    }).diagnostics.counts.errors,
    2,
  );
});

test("connection snapshot is not marked as an error unless evidence indicates one", async () => {
  const { normalizeWorkSnapshot } =
    await import("../../src/repositories/studentTelemetry.js");
  const { randomUUID } = await import("node:crypto");
  const base = {
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    trigger: "connected",
  };
  assert.equal(normalizeWorkSnapshot(base).hasError, false);
  assert.equal(
    normalizeWorkSnapshot({ ...base, hasError: true }).hasError,
    true,
  );
});

test("late work summaries do not overwrite a newer heartbeat error state", async () => {
  const { applyTelemetrySummary } =
    await import("../../src/repositories/studentTelemetry.js");
  const student = {};
  const summary = (capturedAt, errors, runtimeError) => ({
    schemaVersion: 1,
    summaryOnly: true,
    capturedAt,
    diagnostics: { counts: { errors } },
    runtimeError,
  });
  assert.equal(
    applyTelemetrySummary(student, summary("2026-01-01T00:00:02Z", 0, true))
      .changed,
    true,
  );
  assert.equal(
    applyTelemetrySummary(student, summary("2026-01-01T00:00:01Z", 2, false))
      .changed,
    false,
  );
  assert.equal(student.telemetry.runtimeError, true);
  assert.equal(student.telemetry.diagnostics.counts.errors, 0);
});

test("heartbeat monitoring status is normalized, versioned and independent of error count", async () => {
  const { applyTelemetrySummary } =
    await import("../../src/repositories/studentTelemetry.js");
  const student = {};
  const base = {
    schemaVersion: 1,
    summaryOnly: true,
    capturedAt: "2026-01-01T00:00:01Z",
    diagnostics: { counts: { errors: 0 } },
    runtimeError: false,
  };
  const monitoring = {
    collecting: true,
    pendingUploads: 2,
    collectionFailed: false,
    deliveryFailed: true,
    terminalCoverage: "partial",
    extra: "discard",
  };
  assert.equal(
    applyTelemetrySummary(student, { ...base, monitoring }).changed,
    true,
  );
  assert.equal(student.telemetry.monitoring.pendingUploads, 2);
  assert.equal(student.telemetry.monitoring.extra, undefined);
  assert.equal(student.telemetry.runtimeError, false);
  assert.equal(
    applyTelemetrySummary(student, {
      ...base,
      capturedAt: "2026-01-01T00:00:02Z",
      monitoring: { ...monitoring, pendingUploads: 0 },
    }).changed,
    true,
  );
  assert.equal(
    applyTelemetrySummary(student, { ...base, monitoring }).changed,
    false,
  );
  assert.equal(student.telemetry.monitoring.pendingUploads, 0);
});

test("new heartbeat error prevents diagnosis of an older error snapshot until new evidence arrives", async () => {
  const { applyTelemetrySummary } =
    await import("../../src/repositories/studentTelemetry.js");
  const { diagnosableSnapshotId } =
    await import("../../src/http/requestHandler.js");
  const student = {
    aiAllowed: true,
    workSnapshots: [
      {
        id: "old",
        capturedAt: "2026-01-01T00:00:01.000Z",
        hasError: true,
        aiAllowedAtCapture: true,
      },
    ],
  };
  applyTelemetrySummary(student, {
    summaryOnly: true,
    schemaVersion: 1,
    capturedAt: "2026-01-01T00:00:03Z",
    errorEvidenceAt: "2026-01-01T00:00:02Z",
    diagnostics: { counts: { errors: 1 } },
    runtimeError: false,
    monitoring: { droppedCaptures: 2 },
  });
  assert.equal(student.telemetry.monitoring.droppedCaptures, 2);
  assert.equal(diagnosableSnapshotId(student), null);
  student.workSnapshots.unshift({
    id: "new",
    capturedAt: "2026-01-01T00:00:02.000Z",
    hasError: true,
    aiAllowedAtCapture: true,
  });
  assert.equal(diagnosableSnapshotId(student), "new");
});

test("terminal transcript retains Windows paths, indentation, Korean text and event-time coverage", async () => {
  const { normalizeWorkSnapshot } =
    await import("../../src/repositories/studentTelemetry.js");
  const { randomUUID } = await import("node:crypto");
  const capturedAt = new Date().toISOString();
  const output =
    '(test) PS C:\\myeong-su\\test> python tmp.py\n  File "C:\\myeong-su\\test\\tmp.py", line 1\n    print("ㄴㅇㄴㅇ\n          ^\nSyntaxError: unterminated string literal';
  const result = normalizeWorkSnapshot({
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt,
    trigger: "terminal_error",
    terminalCoverage: "integrated",
    terminalExecutions: [
      {
        executionId: "terminal",
        at: capturedAt,
        transcript: true,
        exitCode: 1,
        output,
      },
    ],
  });
  assert.equal(result.terminalCoverage, "integrated");
  assert.equal(result.terminalExecutions[0].output, output);
  assert.equal(result.terminalExecutions[0].transcript, true);
});

test("help request snapshots are accepted and only marked as errors when evidence indicates one", async () => {
  const { normalizeWorkSnapshot } =
    await import("../../src/repositories/studentTelemetry.js");
  const { randomUUID } = await import("node:crypto");
  const base = {
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    trigger: "help_requested",
  };
  assert.equal(normalizeWorkSnapshot(base).trigger, "help_requested");
  assert.equal(normalizeWorkSnapshot(base).hasError, false);
  assert.equal(
    normalizeWorkSnapshot({ ...base, hasError: true }).hasError,
    true,
  );
});
