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

test("file structure snapshots are normal events and preserve only safe structural paths", async () => {
  const { normalizeWorkSnapshot } =
    await import("../../src/repositories/studentTelemetry.js");
  const { randomUUID } = await import("node:crypto");
  const snapshot = normalizeWorkSnapshot({
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    trigger: "file_structure_changed",
    projectFiles: ["new/a.py"],
    projectFolders: ["new", "empty", ".git"],
    removedPaths: ["old", "../outside", ".env"],
  });
  assert.equal(snapshot.hasError, false);
  assert.equal(snapshot.trigger, "file_structure_changed");
  assert.deepEqual(snapshot.projectFolders, ["new", "empty"]);
  assert.deepEqual(snapshot.removedPaths, ["old"]);
});

test("automatic Notebook normalization applies text and image budgets across a cell", async () => {
  const { normalizeWorkSnapshot } =
    await import("../../src/repositories/studentTelemetry.js");
  const { randomUUID } = await import("node:crypto");
  const image = Buffer.alloc(65536).toString("base64");
  const oversized = Buffer.alloc(65537).toString("base64");
  const snapshot = normalizeWorkSnapshot({
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    trigger: "connected",
    sources: Array.from({ length: 8 }, (_, index) => ({
      file: `src${index}.py`,
      content: "print(1)",
    })),
    notebooks: [
      {
        file: "lab.ipynb",
        totalCells: 1,
        cells: [
          {
            index: 0,
            document: { source: "print(1)", languageId: "python" },
            outputs: [
              {
                items: [
                  {
                    mime: "text/plain",
                    encoding: "utf8",
                    data: "a".repeat(6000),
                  },
                ],
              },
              {
                items: [
                  {
                    mime: "text/plain",
                    encoding: "utf8",
                    data: "b".repeat(6000),
                  },
                ],
              },
              {
                items: [
                  { mime: "image/png", encoding: "base64", data: oversized },
                ],
              },
              {
                items: [
                  { mime: "image/png", encoding: "base64", data: image },
                  { mime: "image/jpeg", encoding: "base64", data: image },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(snapshot.sources.length + snapshot.notebooks.length, 8);
  const cell = snapshot.notebooks[0].cells[0];
  const items = cell.outputs.flatMap(({ items }) => items);
  assert.equal(
    items
      .filter(({ encoding }) => encoding === "utf8")
      .reduce((total, { data }) => total + data.length, 0),
    8000,
  );
  assert.equal(items.filter(({ encoding }) => encoding === "base64").length, 1);
  assert.equal(cell.outputsLimited, true);
});

test("incomplete notebook collection metadata survives dashboard normalization", async () => {
  const { normalizeWorkSnapshot } =
    await import("../../src/repositories/studentTelemetry.js");
  const { randomUUID } = await import("node:crypto");
  const snapshot = normalizeWorkSnapshot({
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    trigger: "file_saved",
    notebooks: [
      {
        file: "lab.ipynb",
        totalCells: 4,
        cells: [],
        collectionIncomplete: true,
      },
    ],
  });
  assert.equal(snapshot.notebooks[0].collectionIncomplete, true);
  assert.deepEqual(snapshot.notebooks[0].cells, []);
});

test("snapshot normalization preserves a valid collector generation and remains backward compatible", async () => {
  const { normalizeWorkSnapshot } =
    await import("../../src/repositories/studentTelemetry.js");
  const { randomUUID } = await import("node:crypto");
  const generationId = randomUUID();
  const base = {
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    trigger: "file_saved",
    changedFiles: [{ file: "main.py", revision: 1 }],
  };
  const normalized = normalizeWorkSnapshot({
    ...base,
    collectorGenerationId: generationId,
  });
  assert.equal(normalized.collectorGenerationId, generationId);
  assert.deepEqual(normalized.changedFiles, base.changedFiles);
  assert.equal(normalizeWorkSnapshot(base).collectorGenerationId, undefined);
  assert.equal(
    normalizeWorkSnapshot({ ...base, collectorGenerationId: "invalid" })
      .collectorGenerationId,
    undefined,
  );
});

test("project paths and change records are not capped at 2000", async () => {
  const { normalizeWorkSnapshot } =
    await import("../../src/repositories/studentTelemetry.js");
  const { randomUUID } = await import("node:crypto");
  const projectFiles = Array.from(
    { length: 2500 },
    (_, index) => `file-${index}.py`,
  );
  const result = normalizeWorkSnapshot({
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    trigger: "file_saved",
    projectFiles,
    changedFiles: projectFiles.map((file, index) => ({
      file,
      revision: index + 1,
    })),
  });
  assert.deepEqual(result.projectFiles, projectFiles);
  assert.equal(result.changedFiles.length, 2500);
});
