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
                  "load_user() 함수에 return 문이 누락되어 None이 반환되었고, 이 값이 get_user_name(user)로 전달되어 user[\"name\"] 접근 시 TypeError가 발생했습니다.",
                reasoning:
                  "터미널 트레이스백에서 get_user_name의 return user[\"name\"]에서 TypeError: 'NoneType' object is not subscriptable이 발생했고, test.py의 load_user() 함수에 return user가 누락되어 있습니다.",
                solution:
                  "load_user() 함수 끝에 return user 문을 추가하세요.",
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
