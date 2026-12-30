import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  captureDiagnosisSnapshot,
  saveDiagnosis,
} from "../../src/services/diagnosisHistory.js";
import { buildEventEvidence } from "../../src/services/analysisEvidence.js";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";

const testPyContent = [
  "def load_user():",
  '    user = {"name": "Kim", "age": 25}',
  "    # 반환문 누락",
  "",
  "",
  "def get_user_name(user):",
  '    return user["name"]',
  "",
  "",
  "user = load_user()",
  "print(get_user_name(user))",
  "",
].join("\n");

const helperPyContent = "def format_name(name):\n    return name.upper()\n";

test("captureDiagnosisSnapshot collects all workspace files and full contents even when eventSnapshot has projectUnchanged=true", async () => {
  const fileContents = new Map([
    ["test-workspace/test.py", testPyContent],
    ["test-workspace/utils/helper.py", helperPyContent],
    [
      "test-workspace/lab.ipynb",
      JSON.stringify({
        file: "test-workspace/lab.ipynb",
        totalCells: 1,
        cells: [{ index: 0, document: { source: "print(1)" } }],
      }),
    ],
  ]);

  const student = {
    seatId: "seat-1",
    workSnapshots: [
      {
        id: "snap-latest",
        workspaceRoots: [{ id: "a".repeat(64), prefix: "test-workspace" }],
      },
    ],
  };

  const eventSnapshot = {
    dashboardVersion: 1,
    id: "snap-error",
    capturedAt: "2026-12-24T04:00:01.000Z",
    trigger: "terminal_error",
    projectUnchanged: true,
    projectTruncated: false,
    projectFiles: [],
    projectFolders: [],
    workspaceRoots: [{ id: "a".repeat(64), prefix: "test-workspace" }],
    sources: [
      {
        file: "test-workspace/test.py",
        startLine: 1,
        totalLines: 12,
        content: testPyContent.slice(0, 30),
        truncated: true,
      },
    ],
    notebooks: [],
  };

  const calls = [];
  const agentTools = {
    async invoke(_student, name, args) {
      calls.push({ name, args });
      if (name === "find_workspace_files") {
        if (args.offset === 0) {
          return {
            ok: true,
            data: {
              files: [
                "test-workspace/test.py",
                "test-workspace/utils/helper.py",
              ],
              nextOffset: 2,
              searchLimited: false,
            },
          };
        }
        return {
          ok: true,
          data: {
            files: ["test-workspace/lab.ipynb", "test-workspace/logo.png"],
            nextOffset: null,
            searchLimited: false,
          },
        };
      }
      if (name === "read_source_file") {
        if (args.file === "test-workspace/logo.png") {
          return { ok: false, permanent: true, code: "UNSUPPORTED_FILE" };
        }
        const full = fileContents.get(args.file);
        if (full === undefined) return { ok: false, error: "Not found" };
        const version = createHash("sha256").update(full).digest("hex");
        const format = args.file.endsWith(".ipynb") ? "notebook" : "text";
        const chunkSize = 40;
        const start = args.dashboardOffset;
        const end = Math.min(full.length, start + chunkSize);
        return {
          ok: true,
          data: {
            file: args.file,
            format,
            version,
            offset: start,
            content: full.slice(start, end),
            nextOffset: end < full.length ? end : null,
          },
        };
      }
      return { ok: false, error: "Unexpected tool" };
    },
  };

  const captured = await captureDiagnosisSnapshot(
    eventSnapshot,
    student,
    agentTools,
    () => true,
  );

  assert.deepEqual(captured.projectFiles, [
    "test-workspace/lab.ipynb",
    "test-workspace/logo.png",
    "test-workspace/test.py",
    "test-workspace/utils/helper.py",
  ]);
  assert.equal(captured.projectUnchanged, false);
  assert.equal(captured.projectTruncated, false);
  assert.deepEqual(captured.diagnosisMissingFiles, []);

  const savedByFile = new Map(captured.sources.map((s) => [s.file, s.content]));
  assert.equal(savedByFile.get("test-workspace/test.py"), testPyContent);
  assert.equal(
    savedByFile.get("test-workspace/utils/helper.py"),
    helperPyContent,
  );
  assert.equal(captured.notebooks.length, 1);
  assert.equal(captured.notebooks[0].file, "test-workspace/lab.ipynb");

  saveDiagnosis(
    student,
    { analysisId: "a-1", analyzedAt: "2026-12-24T04:00:02.000Z" },
    captured,
  );
  assert.equal(student.diagnosisHistory.get("a-1").snapshot, captured);
});

test("terminal_error for test.py TypeError provides traceback and source in S1 and verifies root cause", async () => {
  const traceback = [
    "Traceback (most recent call last):",
    '  File "c:\\Users\\student\\test-workspace\\test.py", line 11, in <module>',
    "    print(get_user_name(user))",
    '  File "c:\\Users\\student\\test-workspace\\test.py", line 7, in get_user_name',
    '    return user["name"]',
    "TypeError: 'NoneType' object is not subscriptable",
  ].join("\n");

  const eventSnapshot = {
    dashboardVersion: 1,
    id: "snap-test-py",
    capturedAt: "2026-12-24T04:00:01.000Z",
    trigger: "terminal_error",
    analysisTarget: {
      id: "exec-test-py",
      kind: "terminal_error",
      executionId: "exec-test-py",
    },
    terminalErrorExecution: {
      executionId: "exec-test-py",
      at: "2026-12-24T04:00:00.500Z",
      exitCode: 1,
      command: "python test.py",
      cwd: "c:\\Users\\student\\test-workspace",
      output: traceback,
      truncated: false,
      outputIncomplete: false,
    },
    sources: [
      {
        file: "test-workspace/test.py",
        startLine: 1,
        totalLines: 12,
        content: testPyContent,
        truncated: false,
      },
    ],
  };

  const eventEvidence = buildEventEvidence(eventSnapshot);
  assert.equal(eventEvidence.terminalExecutions.length, 1);
  assert.equal(eventEvidence.sources.length, 1);
  assert.equal(eventEvidence.sources[0].file, "test-workspace/test.py");
  assert.match(eventEvidence.sources[0].content, /def load_user\(\):/);

  const requests = [];
  const analyzer = createErrorAnalyzer({
    apiKey: "test",
    model: "openai/gpt-6-luna",
    verificationModel: "openai/gpt-5.4",
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (!body.tools) {
        return Response.json({
          model: "openai/gpt-5.4",
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify({ supported: true }) },
            },
          ],
        });
      }
      return Response.json({
        model: "openai/gpt-6-luna",
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                errorType: "type",
                estimatedCause:
                  'load_user() 함수에 return 문이 누락되어 None이 반환되었고, 이 값이 get_user_name(user)로 전달되어 user["name"] 접근 시 TypeError가 발생했습니다.',
                reasoning:
                  "터미널 트레이스백에서 get_user_name의 return user[\"name\"]에서 TypeError: 'NoneType' object is not subscriptable이 발생했고, test.py의 load_user() 함수에 return user가 누락되어 있습니다.",
                solution: "load_user() 함수 끝에 return user 문을 추가하세요.",
                additionalData: [],
                evidence: [
                  {
                    id: "S1",
                    quote: "TypeError: 'NoneType' object is not subscriptable",
                  },
                  {
                    id: "S1",
                    quote: 'return user["name"]',
                  },
                ],
              }),
            },
          },
        ],
      });
    },
  });

  const result = await analyzer.analyze(eventSnapshot, {
    eventSnapshot,
    invokeTool: async () => ({ ok: true, data: {} }),
  });

  assert.equal(result.validationStatus, "verified");
  assert.equal(result.errorType, "type");
  assert.match(result.estimatedCause, /load_user\(\)/);
  assert.match(
    requests[0].messages[1].content,
    /TypeError: 'NoneType' object is not subscriptable/,
  );
  assert.match(requests[0].messages[1].content, /def load_user\(\):/);
});

test("diagnosis preserves allowed paths, marks failed pages and files, and masks complete text", async () => {
  const snapshot = {
    projectFiles: ["obsolete.py"],
    sources: [],
    notebooks: [],
  };
  const requested = [];
  const capture = await captureDiagnosisSnapshot(
    snapshot,
    {},
    {
      async invoke(_student, name, args) {
        if (name === "find_workspace_files")
          return args.offset === 0
            ? {
                ok: true,
                data: {
                  files: [
                    "a.py",
                    "b.py",
                    ".env",
                    "node_modules/a.js",
                    "server/data/a.json",
                  ],
                  folders: ["empty", ".git"],
                  nextOffset: 50,
                },
              }
            : { ok: false };
        requested.push(args.file);
        if (args.file === "b.py") return { ok: false };
        return {
          ok: true,
          data: {
            file: args.file,
            offset: 0,
            nextOffset: null,
            version: "a".repeat(64),
            format: "text",
            content: 'password="private-value"\nprint(1)',
          },
        };
      },
    },
    () => true,
  );
  assert.deepEqual(capture.projectFiles, ["a.py", "b.py"]);
  assert.deepEqual(capture.projectFolders, ["empty"]);
  assert.deepEqual(capture.diagnosisMissingFiles, ["b.py"]);
  assert.equal(capture.projectTruncated, true);
  assert.deepEqual(requested.sort(), ["a.py", "b.py"]);
  assert.equal(capture.sources[0].content, "[REDACTED]\nprint(1)");
});

test("diagnosis streams more than 2000 files and 16 MiB to disk and preserves incomplete file metadata", async () => {
  const { createTelemetryStore } =
    await import("../../src/repositories/studentTelemetry.js");
  const { loadDiagnosisEntry } =
    await import("../../src/services/diagnosisHistory.js");
  const store = createTelemetryStore(null, {
    id: "run",
    startedAt: new Date().toISOString(),
  });
  const student = { seatId: "seat", telemetrySessionId: "session" };
  const files = Array.from(
    { length: 2002 },
    (_, index) => `f${String(index).padStart(4, "0")}.py`,
  );
  const content = "x".repeat(9000);
  try {
    const reference = await captureDiagnosisSnapshot(
      { sources: [], notebooks: [] },
      student,
      {
        async invoke(_student, name, args) {
          if (name === "find_workspace_files") {
            const end = Math.min(args.offset + 20, files.length);
            return {
              ok: true,
              data: {
                files: files.slice(args.offset, end),
                nextOffset: end < files.length ? end : null,
              },
            };
          }
          if (args.file === files[0] && args.dashboardOffset > 0)
            return { ok: false };
          const start = args.dashboardOffset;
          const end = Math.min(start + 4500, content.length);
          return {
            ok: true,
            data: {
              file: args.file,
              format: "text",
              offset: start,
              version: "a".repeat(64),
              content: content.slice(start, end),
              nextOffset: end < content.length ? end : null,
            },
          };
        },
      },
      () => true,
      undefined,
      { telemetryStore: store },
    );
    assert.equal(reference.diskDiagnosis, true);
    saveDiagnosis(student, { analysisId: "a" }, reference, store);
    assert.equal(student.diagnosisHistory.get("a").snapshot, null);
    assert.equal(student.diagnosisHistory.get("a").snapshotOffloaded, true);
    const { snapshot } = await loadDiagnosisEntry(student, "a", store);
    assert.deepEqual(snapshot.projectFiles, files);
    assert.equal(snapshot.sources.length, files.length - 1);
    assert.deepEqual(snapshot.diagnosisMissingFiles, [files[0]]);
    assert.equal(snapshot.diagnosisCaptureErrors[0].file, files[0]);
    assert.equal(snapshot.sources.at(-1).content, content);
    assert.ok(
      snapshot.sources.reduce(
        (sum, source) => sum + Buffer.byteLength(source.content),
        0,
      ) >
        16 * 1024 * 1024,
    );
  } finally {
    store.close();
  }
});

for (const { developmentMode, withApproval } of [
  { developmentMode: true, withApproval: false },
  { developmentMode: false, withApproval: false },
  { developmentMode: true, withApproval: true },
]) {
  test(`full diagnosis history through HTTP in ${developmentMode ? "development" : "production"} mode${withApproval ? " after token approval" : ""}`, async (t) => {
    const { startLectureHttpTest } =
      await import("../../test-support/lectureHttp.js");
    const { randomUUID } = await import("node:crypto");
    const { setTimeout: delay } = await import("node:timers/promises");
    const { post, get } = await startLectureHttpTest(t, {
      developmentMode,
      errorAnalyzer: {
        configured: true,
        async analyze(_snapshot, { confirmationToken }) {
          if (withApproval && !confirmationToken)
            return {
              budgetWarning: {
                confirmationToken: "test-approval",
                expiresAt: Date.now() + 60_000,
                inputTokens: 100,
                maxInputTokens: 50,
              },
            };
          return { analysisId: randomUUID(), errorType: "runtime" };
        },
      },
    });
    const student = { seatId: "seat-1", clientId: randomUUID() };
    const snapshotId = randomUUID();
    const snapshot = {
      dashboardVersion: 1,
      id: snapshotId,
      capturedAt: new Date().toISOString(),
      trigger: "diagnostic_error",
      sources: [
        { file: "main.py", content: "old", startLine: 1, totalLines: 1 },
      ],
      diagnostics: [
        { file: "main.py", severity: "errors", line: 1, message: "error" },
      ],
    };
    assert.equal((await post("student/connect", student)).status, 200);
    assert.equal(
      (
        await post("student/work:sync", {
          ...student,
          aiAnalysisAllowed: true,
          workSnapshots: [snapshot],
          telemetry: {
            summaryOnly: true,
            schemaVersion: 1,
            capturedAt: new Date().toISOString(),
            diagnostics: { counts: { errors: 1 } },
          },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await post("student/heartbeat", {
          ...student,
          workSharingAllowed: true,
        })
      ).status,
      200,
    );
    const work = await get("dashboard/work-snapshots?seatId=seat-1&view=list");
    let response = await post("dashboard/error-analysis", {
      seatId: student.seatId,
      snapshotId,
    });
    if (withApproval) {
      // 승인 요청과 결과는 파일 수집을 기다리지 않고 반환되어야 한다.
      assert.equal(response.status, 409);
      response = await post("dashboard/error-analysis", {
        seatId: student.seatId,
        snapshotId,
        confirmationToken: response.body.confirmationToken,
      });
    }
    assert.equal(response.status, 200);
    const path = `dashboard/diagnosis-history?seatId=seat-1&sessionId=${work.sessionId}&analysisId=${response.body.analysisId}`;
    let history;
    for (let attempt = 0; attempt < 100; attempt++) {
      const heartbeat = await post("student/heartbeat", student);
      for (const job of heartbeat.body.agentToolBatch ?? []) {
        assert.equal(job.purpose, "diagnosis");
        const data =
          job.name === "find_workspace_files"
            ? {
                files: ["main.py", "utils/helper.py"],
                folders: ["utils", "empty"],
                nextOffset: null,
              }
            : {
                file: job.args.file,
                content: job.args.file === "main.py" ? "print(1)" : "print(2)",
                offset: 0,
                nextOffset: null,
                version: "b".repeat(64),
                format: "text",
              };
        await post("student/agent:result", {
          ...student,
          toolId: job.id,
          result: { ok: true, data },
        });
      }
      history = await get(path);
      if (history.snapshot) break;
      await delay(20);
    }
    assert.deepEqual(history.snapshot?.projectFiles, [
      "main.py",
      "utils/helper.py",
    ]);
    assert.deepEqual(history.snapshot.projectFolders, ["empty", "utils"]);
    assert.equal(
      history.snapshot.sources.find(({ file }) => file === "utils/helper.py")
        .content,
      "print(2)",
    );
    assert.equal(history.snapshot.projectTruncated, false);
  });
}

test("diagnosis broker allows pagination past 2000 only for history collection", async () => {
  const { createAgentToolBroker } =
    await import("../../src/services/agentToolBroker.js");
  const broker = createAgentToolBroker();
  const student = {};
  const args = { offset: 2020 };
  await assert.rejects(
    broker.invoke(student, "find_workspace_files", args, () => true),
  );
  const pending = broker.invoke(
    student,
    "find_workspace_files",
    args,
    () => true,
    {
      purpose: "diagnosis",
      captureId: "capture-id",
    },
  );
  const job = broker.next(student);
  assert.equal(job.args.offset, 2020);
  broker.submit(student, job.id, { ok: true });
  assert.deepEqual(await pending, { ok: true });
});

test("cancelled staged diagnosis is removed without persisting incomplete source", async () => {
  const { createTelemetryStore } =
    await import("../../src/repositories/studentTelemetry.js");
  const { mkdtempSync, readdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "lct-cancelled-diag-"));
  const store = createTelemetryStore(root, {
    id: "run",
    startedAt: new Date().toISOString(),
  });
  const student = { seatId: "seat", telemetrySessionId: "session" };
  const controller = new AbortController();
  try {
    await assert.rejects(
      captureDiagnosisSnapshot(
        { sources: [], notebooks: [] },
        student,
        {
          async invoke(_student, name, args) {
            if (name === "find_workspace_files")
              return {
                ok: true,
                data: { files: ["a.py", "b.py"], nextOffset: null },
              };
            if (args.file === "b.py") controller.abort();
            return {
              ok: true,
              data: {
                file: args.file,
                offset: 0,
                nextOffset: null,
                format: "text",
                version: "a".repeat(64),
                content: "print(1)",
              },
            };
          },
        },
        () => true,
        controller.signal,
        { telemetryStore: store },
      ),
      /cancelled/,
    );
    assert.ok(
      !readdirSync(root, { recursive: true }).some(
        (path) => path.includes(".capture-") || path.endsWith("snapshot.json"),
      ),
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
