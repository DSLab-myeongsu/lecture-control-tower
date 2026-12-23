import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildEventEvidence,
  sanitizeToolResult,
  safeText,
} from "../../src/services/analysisEvidence.js";
import { normalizeWorkSnapshot } from "../../src/repositories/studentTelemetry.js";
import { randomUUID } from "node:crypto";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";

const capturedAt = "2026-12-19T10:00:00.000Z";
const snapshot = {
  dashboardVersion: 1,
  id: "error-event",
  capturedAt,
  trigger: "diagnostic_error",
  triggerFile: "main.py",
  collectionStatus: "partial",
  collectionIssues: [{ item: "sources", reason: "observed_after_event" }],
  diagnostics: [
    {
      file: "main.py",
      severity: "errors",
      line: 2,
      message: "NameError: missing",
    },
  ],
  sources: [
    {
      file: "main.py",
      startLine: 1,
      content: "password='unsafe-value'\nprint(missing)",
    },
    { file: "unrelated.py", startLine: 1, content: "UNRELATED_FILE_BODY" },
    { file: ".env", startLine: 1, content: "SENSITIVE_FILE_BODY" },
  ],
  terminalExecutions: [
    {
      at: capturedAt,
      exitCode: 1,
      transcript: true,
      output: "ACCUMULATED_TRANSCRIPT",
    },
  ],
};
const toolCall = (name, id = "call-one") => ({
  id,
  type: "function",
  function: { name, arguments: "{}" },
});
const response = (message) =>
  Response.json({
    model: "openai/gpt-6-luna",
    choices: [
      { message, finish_reason: message.tool_calls ? "tool_calls" : "stop" },
    ],
  });
const approvedVerification = () =>
  Response.json({
    model: "openai/gpt-5.4",
    choices: [
      {
        finish_reason: "stop",
        message: { content: JSON.stringify({ supported: true }) },
      },
    ],
  });
const cause = {
  estimatedCause: "정의되지 않은 변수",
  reasoning: "오류 메시지 확인",
  additionalData: [],
};

test("event evidence selects related sources, preserves timing/coverage, and excludes unrelated and sensitive source bodies", () => {
  const event = buildEventEvidence(snapshot);
  const text = JSON.stringify(event);
  assert.equal(event.evidenceId, "S1");
  assert.equal(event.capturedAt, capturedAt);
  assert.match(text, /NameError: missing/);
  assert.match(text, /print\(missing\)/);
  assert.match(text, /observed_after_event/);
  for (const excluded of [
    "unsafe-value",
    "UNRELATED_FILE_BODY",
    "SENSITIVE_FILE_BODY",
    "ACCUMULATED_TRANSCRIPT",
  ])
    assert.doesNotMatch(text, new RegExp(excluded));
});

test("redaction covers URLs, auth formats, JWTs, personal data and binary/sensitive results", () => {
  const values = [
    "postgres://dbuser:dbpassword@localhost/mydb",
    "https://host?a=1&access_token=private-token",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmn",
    "Authorization: Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==",
    "curl --password passphrase https://host",
    "testperson@example.com",
    "010-1234-5678",
    "900101-1234567",
    "C:\\Users\\private-user\\project",
  ];
  const result = sanitizeToolResult({
    values,
    nested: { apiKey: "some-secret-value" },
    fileContent: { file: ".env", content: "EXCLUDED_CONTENT" },
    picture: { mime: "image/png", encoding: "base64", data: "EXCLUDED_IMAGE" },
  });
  const text = JSON.stringify(result);
  for (const sensitive of [
    "dbpassword",
    "private-token",
    "eyJhbGci",
    "QWxhZGRp",
    "passphrase",
    "testperson@",
    "010-1234",
    "900101-",
    "private-user",
    "some-secret-value",
    "EXCLUDED_CONTENT",
    "EXCLUDED_IMAGE",
  ])
    assert.ok(!text.includes(sensitive), sensitive);
  assert.equal(
    safeText("NameError: x is not defined"),
    "NameError: x is not defined",
  );
});

async function analyzeWithEvidence({ name, data, references, eventSnapshot }) {
  const requests = [];
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-6-luna",
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      if (!requests.at(-1).tools) return approvedVerification();
      return requests.length === 1
        ? response({ tool_calls: [toolCall(name)] })
        : response({
            content: JSON.stringify({ ...cause, evidence: references }),
          });
    },
  });
  const result = await agent.analyze(snapshot, {
    eventSnapshot,
    invokeTool: async () => ({
      ok: true,
      data,
      observedAt: "2026-12-19T10:00:05.000Z",
    }),
  });
  return { result, requests };
}
test("only citations from returned substantive evidence are accepted; fabricated and metadata-only citations are rejected", async () => {
  const valid = await analyzeWithEvidence({
    name: "get_diagnostics",
    data: {
      items: [
        { file: "main.py", severity: "errors", message: "NameError: missing" },
      ],
    },
    references: [{ id: "T1", quote: "NameError: missing" }],
  });
  assert.equal(valid.result.estimatedCause, cause.estimatedCause);
  assert.deepEqual(valid.result.evidence, [
    { id: "T1", source: "get_diagnostics", quote: "NameError: missing" },
  ]);
  assert.match(valid.requests[1].messages.at(-1).content, /T1/);
  for (const invalid of [
    {
      name: "get_diagnostics",
      data: { items: [] },
      references: [{ id: "T1", quote: "NameError" }],
    },
    {
      name: "find_workspace_files",
      data: { files: ["NameError.py"] },
      references: [{ id: "T1", quote: "NameError.py" }],
    },
    {
      name: "get_diagnostics",
      data: {
        items: [{ file: "main.py", severity: "errors", message: "NameError" }],
      },
      references: [{ id: "T1", quote: "SyntaxError" }],
    },
    {
      name: "get_diagnostics",
      data: {
        items: [{ file: "main.py", severity: "errors", message: "NameError" }],
      },
      references: [{ id: "T999", quote: "NameError" }],
    },
    {
      name: "get_diagnostics",
      data: {
        items: [{ file: "main.py", severity: "errors", message: "NameError" }],
      },
      references: [{ id: "T1", quote: { trim: "bad" } }],
    },
  ]) {
    assert.equal(
      (await analyzeWithEvidence(invalid)).result.estimatedCause,
      null,
    );
  }
});

test("event snapshot evidence is distinguishable from current observation and can support a diagnosis after recovery", async () => {
  const { result, requests } = await analyzeWithEvidence({
    name: "get_diagnostics",
    data: { items: [], counts: { errors: 0 } },
    references: [{ id: "S1", quote: "NameError: missing" }],
    eventSnapshot: snapshot,
  });
  assert.equal(result.estimatedCause, cause.estimatedCause);
  assert.equal(result.evidence[0].source, "snapshot");
  assert.match(requests[0].messages[1].content, /event_associated_snapshot/);
  assert.match(requests[1].messages.at(-1).content, /2026-12-19T10:00:05/);
  assert.ok(!JSON.stringify(requests).includes("unsafe-value"));
});

test("normalized event terminal evidence contains only the failed command, not visualized transcript history", () => {
  const normalized = normalizeWorkSnapshot({
    ...snapshot,
    id: randomUUID(),
    trigger: "terminal_error",
    terminalErrorExecution: {
      executionId: "failed-command",
      command: "python main.py",
      at: capturedAt,
      exitCode: 1,
      output: "Specific ValueError",
      truncated: false,
    },
    terminalExecutions: [
      {
        executionId: "transcript",
        at: capturedAt,
        exitCode: 1,
        output: "Prior successful command",
        transcript: true,
      },
    ],
  });
  assert.equal(normalized.terminalErrorExecution.exitCode, 1);
  const event = buildEventEvidence(normalized);
  assert.match(JSON.stringify(event), /Specific ValueError/);
  assert.doesNotMatch(JSON.stringify(event), /Prior successful command/);
});

test("only an error of the targeted event can anchor an analysis, not a warning or another error", async () => {
  const otherCases = [
    {
      items: [
        { file: "main.py", severity: "warnings", message: "Unused import" },
      ],
    },
    {
      items: [
        { file: "other.py", severity: "errors", message: "NameError: missing" },
      ],
    },
    {
      items: [
        { file: "main.py", severity: "errors", message: "Different error" },
      ],
    },
    { items: [{ file: "main.py", message: "NameError: missing" }] },
  ];
  for (const data of otherCases) {
    const { result } = await analyzeWithEvidence({
      name: "get_diagnostics",
      data,
      eventSnapshot: snapshot,
      references: [{ id: "T1", quote: data.items[0].message }],
    });
    assert.equal(result.estimatedCause, null);
  }
  const { result } = await analyzeWithEvidence({
    name: "get_diagnostics",
    data: {
      items: [
        { file: "main.py", severity: "errors", message: "NameError: missing" },
      ],
    },
    eventSnapshot: snapshot,
    references: [{ id: "T1", quote: "NameError: missing" }],
  });
  assert.equal(result.estimatedCause, cause.estimatedCause);
});

test("the trigger file takes precedence over other captured errors", async () => {
  const { result } = await analyzeWithEvidence({
    name: "get_diagnostics",
    data: { items: [] },
    eventSnapshot: {
      ...snapshot,
      diagnostics: [
        ...snapshot.diagnostics,
        {
          severity: "errors",
          file: "other.py",
          message: "Unrelated SyntaxError",
        },
      ],
    },
    references: [{ id: "S1", quote: "Unrelated SyntaxError" }],
  });
  assert.equal(result.estimatedCause, null);
});

test("source text alone cannot anchor an error, but can support a cited diagnostic", async () => {
  const sourceOnly = await analyzeWithEvidence({
    name: "get_diagnostics",
    data: { items: [] },
    eventSnapshot: snapshot,
    references: [{ id: "S1", quote: "print(missing)" }],
  });
  assert.equal(sourceOnly.result.estimatedCause, null);
  const anchored = await analyzeWithEvidence({
    name: "get_diagnostics",
    data: { items: [] },
    eventSnapshot: snapshot,
    references: [
      { id: "S1", quote: "NameError: missing" },
      { id: "S1", quote: "print(missing)" },
    ],
  });
  assert.equal(anchored.result.estimatedCause, cause.estimatedCause);
});

test("terminal evidence matches the failed execution, not normal or unrelated runs", async () => {
  const terminalSnapshot = {
    ...snapshot,
    trigger: "terminal_error",
    terminalErrorExecution: {
      executionId: "failed-id",
      at: capturedAt,
      exitCode: 1,
      output: "ValueError: invalid number",
    },
  };
  for (const record of [
    { executionId: "failed-id", exitCode: 0 },
    { executionId: "failed-id", exitCode: null },
    { executionId: "other-id", exitCode: 1 },
    { executionId: "failed-id", exitCode: 1, transcript: true },
    { executionId: "failed-id", exitCode: 1 },
  ]) {
    const { result } = await analyzeWithEvidence({
      name: "get_terminal_execution",
      data: { records: [{ ...record, output: "ValueError: invalid number" }] },
      eventSnapshot: terminalSnapshot,
      references: [{ id: "T1", quote: "ValueError: invalid number" }],
    });
    assert.equal(
      result.estimatedCause,
      record.exitCode === 1 &&
        record.executionId === "failed-id" &&
        !record.transcript
        ? cause.estimatedCause
        : null,
    );
  }
});

test("notebook execution must actually fail in the target cell", async () => {
  const failedCell = {
    index: 3,
    executionSummary: { success: false },
    outputs: [
      {
        items: [
          {
            encoding: "utf8",
            mime: "application/vnd.code.notebook.error",
            data: "NameError: missing",
          },
        ],
      },
    ],
  };
  const notebookSnapshot = {
    ...snapshot,
    trigger: "notebook_error",
    triggerFile: "main.ipynb",
    diagnostics: [],
    notebooks: [{ file: "main.ipynb", cells: [failedCell] }],
  };
  for (const cell of [
    failedCell,
    { ...failedCell, index: 4 },
    { ...failedCell, executionSummary: { success: true } },
  ]) {
    const requests = [];
    const agent = createErrorAnalyzer({
      modelPreflight: async ({ analysisModel, verificationModel }) => ({
        analysis: [analysisModel],
        verification: [verificationModel],
      }),
      apiKey: "test",
      model: "openai/gpt-6-luna",
      fetchImpl: async (_url, options) => {
        requests.push(JSON.parse(options.body));
        if (!requests.at(-1).tools) return approvedVerification();
        return requests.length === 1
          ? response({
              tool_calls: [
                {
                  ...toolCall("get_notebook_execution"),
                  function: {
                    name: "get_notebook_execution",
                    arguments: '{"file":"main.ipynb","offset":2}',
                  },
                },
              ],
            })
          : response({
              content: JSON.stringify({
                ...cause,
                evidence: [{ id: "T1", quote: "NameError: missing" }],
              }),
            });
      },
    });
    const result = await agent.analyze(notebookSnapshot, {
      eventSnapshot: notebookSnapshot,
      invokeTool: async () => ({
        ok: true,
        data: { file: "main.ipynb", cells: [cell] },
      }),
    });
    assert.equal(
      result.estimatedCause,
      cell === failedCell ? cause.estimatedCause : null,
    );
  }
});

test("typed diagnostic identity rejects another error with the same file and message", async () => {
  const target = {
    id: randomUUID(),
    kind: "diagnostic_error",
    file: "main.py",
    diagnosticId: "a".repeat(64),
    line: 2,
  };
  const eventSnapshot = {
    ...snapshot,
    analysisTarget: target,
    diagnostics: [
      { ...snapshot.diagnostics[0], diagnosticId: "a".repeat(64) },
      {
        ...snapshot.diagnostics[0],
        diagnosticId: "b".repeat(64),
        line: 10,
        message: "Other error in same file",
      },
    ],
  };
  const normalized = normalizeWorkSnapshot({
    ...eventSnapshot,
    id: randomUUID(),
  });
  assert.equal(normalized.analysisTarget.id, target.id);
  assert.equal(buildEventEvidence(normalized).diagnostics.length, 1);
  const invalid = await analyzeWithEvidence({
    name: "get_diagnostics",
    eventSnapshot: normalized,
    data: {
      items: [
        { ...snapshot.diagnostics[0], diagnosticId: "b".repeat(64), line: 10 },
      ],
    },
    references: [{ id: "T1", quote: "NameError: missing" }],
  });
  assert.equal(invalid.result.estimatedCause, null);
});

test("Notebook error MIME is evidence without a completion summary; ordinary stdout and other executions are not", async () => {
  const target = {
    id: randomUUID(),
    kind: "notebook_error",
    file: "main.ipynb",
    cellIndex: 3,
  };
  const failedCell = {
    index: 3,
    failureId: target.id,
    executionSummary: null,
    outputs: [
      {
        items: [
          {
            encoding: "utf8",
            mime: "text/plain",
            data: "ordinary stdout message",
          },
          {
            encoding: "utf8",
            mime: "application/vnd.code.notebook.error",
            data: "NameError: missing",
          },
        ],
      },
    ],
  };
  const event = {
    ...snapshot,
    trigger: "notebook_error",
    analysisTarget: target,
    triggerFile: "main.ipynb",
    diagnostics: [],
    notebooks: [
      {
        file: "main.ipynb",
        cells: [
          failedCell,
          { ...failedCell, index: 4, failureId: randomUUID() },
        ],
      },
    ],
  };
  const normalized = normalizeWorkSnapshot({ ...event, id: randomUUID() });
  assert.equal(buildEventEvidence(normalized).notebooks.length, 1);
  const { createEvidenceContext, registerEvidence, verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const evidence = buildEventEvidence(normalized),
    context = createEvidenceContext(evidence),
    registry = Object.create(null);
  registerEvidence(registry, "S1", "snapshot", evidence, context);
  assert.ok(
    verifyEvidence([{ id: "S1", quote: "NameError: missing" }], registry),
  );
  assert.equal(
    verifyEvidence([{ id: "S1", quote: "ordinary stdout message" }], registry),
    null,
  );
  registerEvidence(
    registry,
    "T1",
    "get_notebook_execution",
    { file: target.file, cells: [{ ...failedCell, failureId: randomUUID() }] },
    context,
  );
  assert.equal(
    verifyEvidence([{ id: "T1", quote: "NameError: missing" }], registry),
    null,
  );
  registerEvidence(
    registry,
    "T2",
    "get_notebook_execution",
    { file: target.file, cells: [failedCell] },
    context,
  );
  assert.ok(
    verifyEvidence([{ id: "T2", quote: "NameError: missing" }], registry),
  );
});

test("debug exception evidence must match the occurrence; task exit status alone cannot establish a cause", async () => {
  const { createEvidenceContext, registerEvidence, verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const target = {
    id: randomUUID(),
    kind: "debug_error",
    description: "ValueError: bad input",
  };
  const event = buildEventEvidence({
    ...snapshot,
    trigger: "debug_error",
    analysisTarget: target,
  });
  const context = createEvidenceContext(event),
    registry = Object.create(null);
  registerEvidence(registry, "S1", "snapshot", event, context);
  assert.ok(
    verifyEvidence([{ id: "S1", quote: target.description }], registry),
  );
  registerEvidence(
    registry,
    "T1",
    "get_diagnostics",
    { items: snapshot.diagnostics },
    context,
  );
  assert.equal(
    verifyEvidence([{ id: "T1", quote: "NameError: missing" }], registry),
    null,
  );
  registerEvidence(
    registry,
    "T2",
    "get_debug_execution",
    { failures: [{ ...target, id: randomUUID() }] },
    context,
  );
  assert.equal(
    verifyEvidence([{ id: "T2", quote: target.description }], registry),
    null,
  );
  const task = {
    id: randomUUID(),
    kind: "task_error",
    name: "compile task",
    exitCode: 2,
  };
  const taskEvent = buildEventEvidence({
    ...snapshot,
    trigger: "task_error",
    analysisTarget: task,
  });
  registerEvidence(
    registry,
    "T3",
    "get_task_execution",
    { failures: [task] },
    createEvidenceContext(taskEvent),
  );
  assert.equal(
    verifyEvidence([{ id: "T3", quote: task.name }], registry),
    null,
  );
});

test("task evidence accepts only the correlated failed terminal execution and preserves the inference marker", async () => {
  const executionId = randomUUID();
  const taskTarget = {
    id: randomUUID(),
    kind: "task_error",
    name: "build",
    exitCode: 1,
    relatedExecutionId: executionId,
    terminalAssociation: "matched_command_cwd_time_exit",
  };
  const failedExecution = {
    executionId,
    at: capturedAt,
    exitCode: 1,
    command: "python main.py",
    output: "NameError: missing",
  };
  const taskSnapshot = {
    ...snapshot,
    id: randomUUID(),
    trigger: "task_error",
    analysisTarget: taskTarget,
    terminalErrorExecution: failedExecution,
  };
  const normalized = normalizeWorkSnapshot(taskSnapshot);
  assert.equal(normalized.analysisTarget.relatedExecutionId, executionId);
  assert.equal(normalized.terminalErrorExecution.executionId, executionId);
  const event = buildEventEvidence(normalized);
  assert.equal(event.terminalExecutions.length, 1);
  const { createEvidenceContext, registerEvidence, verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const context = createEvidenceContext(event),
    registry = Object.create(null);
  registerEvidence(registry, "S1", "snapshot", event, context);
  assert.ok(
    verifyEvidence([{ id: "S1", quote: "NameError: missing" }], registry),
  );
  registerEvidence(
    registry,
    "T1",
    "get_terminal_execution",
    { records: [{ ...failedExecution, executionId: randomUUID() }] },
    context,
  );
  assert.equal(
    verifyEvidence([{ id: "T1", quote: "NameError: missing" }], registry),
    null,
  );
  registerEvidence(
    registry,
    "T2",
    "get_terminal_execution",
    { records: [{ ...failedExecution, exitCode: 2 }] },
    context,
  );
  assert.equal(
    verifyEvidence([{ id: "T2", quote: "NameError: missing" }], registry),
    null,
  );
  const invalid = normalizeWorkSnapshot({
    ...taskSnapshot,
    terminalErrorExecution: { ...failedExecution, executionId: randomUUID() },
  });
  assert.equal(invalid.terminalErrorExecution, undefined);
  const unlinked = normalizeWorkSnapshot({
    ...taskSnapshot,
    analysisTarget: { ...taskTarget, terminalAssociation: undefined },
  });
  assert.equal(unlinked.terminalErrorExecution, undefined);
  assert.equal(buildEventEvidence(unlinked).terminalExecutions.length, 0);
  const { result } = await analyzeWithEvidence({
    name: "get_task_execution",
    data: { failures: [taskTarget] },
    references: [{ id: "S1", quote: "NameError: missing" }],
    eventSnapshot: normalized,
  });
  assert.equal(result.estimatedCause, cause.estimatedCause);
});

test("ordinary output from the exact failed command is only supporting evidence", async () => {
  const { createEvidenceContext, registerEvidence, verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const executionId = randomUUID();
  const failedExecution = {
    executionId,
    exitCode: 1,
    at: capturedAt,
    output:
      "Loading configuration successfully\nValueError: invalid number\nFinished cleanup",
  };
  const event = buildEventEvidence({
    ...snapshot,
    trigger: "terminal_error",
    analysisTarget: { id: executionId, kind: "terminal_error", executionId },
    terminalErrorExecution: failedExecution,
  });
  const registry = Object.create(null),
    context = createEvidenceContext(event);
  registerEvidence(registry, "S1", "snapshot", event, context);
  registerEvidence(
    registry,
    "T1",
    "get_terminal_execution",
    { records: [failedExecution] },
    context,
  );
  for (const id of ["S1", "T1"]) {
    for (const quote of [
      "Loading configuration successfully",
      "Finished cleanup",
    ])
      assert.equal(verifyEvidence([{ id, quote }], registry), null);
    assert.ok(
      verifyEvidence([{ id, quote: "ValueError: invalid number" }], registry),
    );
    assert.ok(
      verifyEvidence(
        [
          { id, quote: "Loading configuration successfully" },
          { id, quote: "ValueError: invalid number" },
        ],
        registry,
      ),
    );
  }
  for (const output of [
    "normal output only",
    "error count: 0",
    "Failed tests: 0",
  ]) {
    registerEvidence(
      registry,
      "T2",
      "get_terminal_execution",
      { records: [{ ...failedExecution, output }] },
      context,
    );
    assert.equal(verifyEvidence([{ id: "T2", quote: output }], registry), null);
  }
});

test("Windows shell and TypeScript compiler failure messages identify the exact failed command", async () => {
  const { createEvidenceContext, registerEvidence, verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const executionId = randomUUID();
  const context = createEvidenceContext({
    analysisTarget: { id: executionId, kind: "terminal_error", executionId },
  });
  const messages = [
    "foo : The term 'foo' is not recognized as the name of a cmdlet, function, script file, or executable program.",
    "'foo' is not recognized as an internal or external command,",
    "main.ts(2,5): error TS2304: Cannot find name 'missing'.",
  ];
  for (const message of messages) {
    const registry = Object.create(null);
    registerEvidence(
      registry,
      "T1",
      "get_terminal_execution",
      { records: [{ executionId, exitCode: 1, output: message }] },
      context,
    );
    assert.ok(
      verifyEvidence([{ id: "T1", quote: message }], registry),
      message,
    );
  }
});

test("a correct primary citation cannot legitimize evidence from a different failed execution or diagnostic", async () => {
  const { createEvidenceContext, registerEvidence, verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const executionId = randomUUID();
  const context = createEvidenceContext({
    analysisTarget: { id: executionId, kind: "terminal_error", executionId },
  });
  const registry = Object.create(null);
  registerEvidence(
    registry,
    "T1",
    "get_terminal_execution",
    {
      records: [
        { executionId, exitCode: 1, output: "ValueError: invalid input" },
        {
          executionId: randomUUID(),
          exitCode: 1,
          output: "SyntaxError: different command",
        },
      ],
    },
    context,
  );
  registerEvidence(
    registry,
    "T2",
    "get_diagnostics",
    { items: snapshot.diagnostics },
    context,
  );
  const primary = { id: "T1", quote: "ValueError: invalid input" };
  assert.ok(verifyEvidence([primary], registry));
  assert.equal(
    verifyEvidence(
      [primary, { id: "T1", quote: "SyntaxError: different command" }],
      registry,
    ),
    null,
  );
  assert.equal(
    verifyEvidence(
      [primary, { id: "T2", quote: "NameError: missing" }],
      registry,
    ),
    null,
  );
});

test("a later snapshot is not described as the original error event", async () => {
  const { createEvidenceContext, registerEvidence, verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const event = buildEventEvidence(snapshot, "2026-12-19T09:59:00.000Z");
  assert.equal(event.observation, "later_snapshot");
  assert.equal(event.expectedEventAt, "2026-12-19T09:59:00.000Z");
  const registry = Object.create(null);
  registerEvidence(
    registry,
    "S1",
    "snapshot",
    event,
    createEvidenceContext(event),
  );
  assert.equal(
    verifyEvidence([{ id: "S1", quote: "NameError: missing" }], registry)[0]
      .observation,
    "later_snapshot",
  );
});

test("pytest failure lines and message-less Python traceback exceptions can anchor the exact failure", async () => {
  const { createEvidenceContext, registerEvidence, verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const executionId = randomUUID();
  const context = createEvidenceContext({
    analysisTarget: { id: executionId, kind: "terminal_error", executionId },
  });
  for (const [output, quote, expected] of [
    [
      "E    ModuleNotFoundError: No module named 'example'",
      "E    ModuleNotFoundError: No module named 'example'",
      true,
    ],
    ["E    assert 1 == 2", "E    assert 1 == 2", true],
    [
      'Traceback (most recent call last):\n  File "main.py", line 1\nAssertionError',
      "AssertionError",
      true,
    ],
    ["AssertionError", "AssertionError", false],
    ["All checks passed", "All checks passed", false],
  ]) {
    const registry = Object.create(null);
    registerEvidence(
      registry,
      "T1",
      "get_terminal_execution",
      { records: [{ executionId, exitCode: 1, output }] },
      context,
    );
    assert.equal(
      Boolean(verifyEvidence([{ id: "T1", quote }], registry)),
      expected,
      output,
    );
  }
});

test("path-prefixed shell/interpreter and SQL client errors anchor only the matching failed execution", async () => {
  const { createEvidenceContext, registerEvidence, verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const executionId = randomUUID();
  const messages = [
    "/bin/sh: 1: nonexistent: not found",
    "/usr/bin/bash: line 2: command not found",
    "C:\\Python312\\python.exe: can't open file 'main.py': [Errno 2] No such file or directory",
    "\"C:\\Program Files\\Python\\python.exe\": can't open file 'main.py': [Errno 2] No such file or directory",
    "C:\\python.exe: Permission denied",
    "ERROR 1045 (28000): Access denied for user",
    "psql: error: connection to server failed",
  ];
  const context = createEvidenceContext({
    analysisTarget: { id: executionId, kind: "terminal_error", executionId },
  });
  for (const output of messages) {
    for (const [record, expected] of [
      [{ executionId, exitCode: 1, output }, true],
      [{ executionId, exitCode: 0, output }, false],
      [{ executionId: randomUUID(), exitCode: 1, output }, false],
      [{ executionId, exitCode: 1, output, transcript: true }, false],
    ]) {
      const registry = Object.create(null);
      registerEvidence(
        registry,
        "T1",
        "get_terminal_execution",
        { records: [record] },
        context,
      );
      assert.equal(
        Boolean(verifyEvidence([{ id: "T1", quote: output }], registry)),
        expected,
        output,
      );
    }
    const event = buildEventEvidence({
      ...snapshot,
      trigger: "terminal_error",
      analysisTarget: { id: executionId, kind: "terminal_error", executionId },
      terminalErrorExecution: {
        executionId,
        at: capturedAt,
        exitCode: 1,
        output,
      },
    });
    const registry = Object.create(null);
    registerEvidence(
      registry,
      "S1",
      "snapshot",
      event,
      createEvidenceContext(event),
    );
    assert.ok(verifyEvidence([{ id: "S1", quote: output }], registry), output);
  }
  for (const output of [
    "ERROR count: 0",
    "SQL query completed",
    "/bin/sh: execution completed",
    "python.exe: version 3.12",
    "C:\\python.exe: error count: 0",
    "/bin/sh: no error",
  ]) {
    const registry = Object.create(null);
    registerEvidence(
      registry,
      "T1",
      "get_terminal_execution",
      { records: [{ executionId, exitCode: 1, output }] },
      context,
    );
    assert.equal(
      verifyEvidence([{ id: "T1", quote: output }], registry),
      null,
      output,
    );
  }
});

test("documented tool context supports an error citation but can never establish the error by itself", async () => {
  const { createEvidenceContext, registerEvidence, verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const registry = Object.create(null);
  const context = createEvidenceContext(snapshot);
  registerEvidence(
    registry,
    "S1",
    "snapshot",
    buildEventEvidence(snapshot),
    context,
  );
  const primary = { id: "S1", quote: "NameError: missing" };
  const cases = [
    [
      "get_active_document",
      { file: "main.py", language: "python", line: 2 },
      "main.py",
    ],
    [
      "get_open_documents",
      { tabs: ["main.py"], documents: [{ file: "main.py", dirty: true }] },
      '"dirty":true',
    ],
    [
      "get_terminal_status",
      { terminals: [{ name: "PowerShell", shellIntegration: false }] },
      '"shellIntegration":false',
    ],
    [
      "get_workspace_info",
      { trusted: true, folders: [{ name: "exercise" }] },
      "exercise",
    ],
    [
      "find_workspace_files",
      { files: ["requirements.txt"], nextOffset: 200 },
      "requirements.txt",
    ],
    [
      "read_directory",
      { entries: [{ name: "requirements.txt", type: "file" }] },
      "requirements.txt",
    ],
    [
      "get_notebook_documents",
      [
        {
          file: "example.ipynb",
          notebookType: "jupyter-notebook",
          cellCount: 3,
        },
      ],
      "jupyter-notebook",
    ],
    [
      "get_debug_session",
      { name: "Python Debugger", type: "debugpy" },
      "debugpy",
    ],
    [
      "get_environment_info",
      {
        vscodeVersion: "1.93.0",
        language: "ko",
        appName: "Visual Studio Code",
      },
      "1.93.0",
    ],
    [
      "get_workspace_configuration",
      { editor: { insertSpaces: true, tabSize: 4 } },
      '"tabSize":4',
    ],
    [
      "get_extension_info",
      {
        items: [{ id: "ms-python.python", version: "2026.4.1", active: false }],
      },
      "ms-python.python",
    ],
    [
      "get_task_execution",
      { running: [{ name: "Compile application", type: "shell" }] },
      "Compile application",
    ],
  ];
  for (const [index, [name, data, quote]] of cases.entries()) {
    const id = `T${index + 1}`;
    registerEvidence(registry, id, name, sanitizeToolResult(data), context);
    const reference = { id, quote };
    assert.equal(verifyEvidence([reference], registry), null, name);
    assert.ok(verifyEvidence([primary, reference], registry), name);
    assert.equal(
      verifyEvidence([primary, { id, quote: "fabricated evidence" }], registry),
      null,
      name,
    );
  }
  registerEvidence(
    registry,
    "T99",
    "get_workspace_configuration",
    {
      editor: { tabSize: 4, inventedProperty: "unauthorized nested text" },
      python: {
        defaultInterpreterPath: ".venv/bin/python",
        message: "arbitrary nested message",
      },
      secret: "not allowed",
    },
    context,
  );
  for (const quote of [
    "unauthorized nested text",
    "arbitrary nested message",
    ".venv/bin/python",
    "not allowed",
    "true",
    "4",
  ])
    assert.equal(
      verifyEvidence([primary, { id: "T99", quote }], registry),
      null,
      quote,
    );
});

test("Agent accepts editor settings and rejects legacy interpreter settings", async () => {
  for (const [settingQuote, expected] of [
    ['"tabSize":4', cause.estimatedCause],
    [".venv/bin/python", null],
    ['"defaultInterpreterPath":".venv/bin/python"', null],
    ["/other/python", null],
  ]) {
    const requests = [];
    const agent = createErrorAnalyzer({
      modelPreflight: async ({ analysisModel, verificationModel }) => ({
        analysis: [analysisModel],
        verification: [verificationModel],
      }),
      apiKey: "test",
      model: "openai/gpt-6-luna",
      fetchImpl: async (_url, options) => {
        requests.push(JSON.parse(options.body));
        if (!requests.at(-1).tools) return approvedVerification();
        return requests.length === 1
          ? response({ tool_calls: [toolCall("get_workspace_configuration")] })
          : response({
              content: JSON.stringify({
                ...cause,
                evidence: [
                  { id: "S1", quote: "NameError: missing" },
                  { id: "T1", quote: settingQuote },
                ],
              }),
            });
      },
    });
    const result = await agent.analyze(snapshot, {
      eventSnapshot: snapshot,
      invokeTool: async (name, args) => {
        assert.equal(name, "get_workspace_configuration");
        assert.equal(args.file, "main.py");
        return {
          ok: true,
          data: {
            scope: "file",
            file: args.file,
            editor: { tabSize: 4 },
            python: { defaultInterpreterPath: ".venv/bin/python" },
          },
        };
      },
    });
    assert.equal(result.estimatedCause, expected);
    assert.equal(result.evidence.length, expected === null ? 0 : 2);
    const toolMessage = requests[1].messages.find(
      (message) => message.role === "tool",
    );
    assert.ok(toolMessage);
    assert.doesNotMatch(
      toolMessage.content,
      /defaultInterpreterPath|\.venv\/bin\/python/,
    );
  }
});

test("normalization and event projection preserve reported diagnostic, notebook and terminal collection limits", async () => {
  const {
    createEvidenceContext,
    registerEvidence,
    verifyEvidence,
    buildVerificationEvidence,
  } = await import("../../src/services/analysisEvidence.js");
  const normalizedDiagnostic = normalizeWorkSnapshot({
    ...snapshot,
    id: randomUUID(),
    diagnostics: [{ ...snapshot.diagnostics[0], messageTruncated: true }],
  });
  assert.equal(
    buildEventEvidence(normalizedDiagnostic).diagnostics[0].messageTruncated,
    true,
  );

  const target = {
    id: randomUUID(),
    kind: "notebook_error",
    file: "main.ipynb",
    cellIndex: 0,
  };
  const notebookSnapshot = normalizeWorkSnapshot({
    ...snapshot,
    id: randomUUID(),
    trigger: "notebook_error",
    triggerFile: target.file,
    analysisTarget: target,
    diagnostics: [],
    notebooks: [
      {
        file: target.file,
        cells: [
          {
            index: 0,
            failureId: target.id,
            executionSummary: { success: false },
            document: { source: "print(missing)" },
            sourceTruncated: true,
            outputsLimited: true,
            outputs: [
              {
                items: [
                  {
                    mime: "application/vnd.code.notebook.error",
                    encoding: "utf8",
                    data: "NameError: missing",
                    truncated: true,
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  const notebookEvent = buildEventEvidence(notebookSnapshot);
  const notebookRegistry = Object.create(null);
  registerEvidence(
    notebookRegistry,
    "S1",
    "snapshot",
    notebookEvent,
    createEvidenceContext(notebookEvent),
  );
  const refs = verifyEvidence(
    [
      { id: "S1", quote: "NameError: missing" },
      { id: "S1", quote: "print(missing)" },
    ],
    notebookRegistry,
  );
  const [failure, source] = buildVerificationEvidence(refs, notebookRegistry);
  assert.equal(failure.limitations.truncated, true);
  assert.equal(failure.limitations.outputsLimited, true);
  assert.equal(source.limitations.sourceTruncated, true);

  const executionId = randomUUID();
  const terminalSnapshot = normalizeWorkSnapshot({
    ...snapshot,
    id: randomUUID(),
    trigger: "terminal_error",
    analysisTarget: { id: executionId, kind: "terminal_error", executionId },
    terminalErrorExecution: {
      executionId,
      at: capturedAt,
      exitCode: 1,
      output: "ValueError: invalid number",
      outputIncomplete: true,
    },
  });
  const terminalEvent = buildEventEvidence(terminalSnapshot);
  assert.equal(terminalEvent.terminalExecutions[0].outputIncomplete, true);
  const terminalRegistry = Object.create(null);
  registerEvidence(
    terminalRegistry,
    "S1",
    "snapshot",
    terminalEvent,
    createEvidenceContext(terminalEvent),
  );
  const terminalRefs = verifyEvidence(
    [{ id: "S1", quote: "ValueError: invalid number" }],
    terminalRegistry,
  );
  assert.equal(
    buildVerificationEvidence(terminalRefs, terminalRegistry)[0].limitations
      .outputIncomplete,
    true,
  );
});

test("event projection preserves observed terminal cwd and same-file related diagnostics separately", async () => {
  const {
    createEvidenceContext,
    registerEvidence,
    verifyEvidence,
    buildVerificationEvidence,
    buildVerificationSupplement,
  } = await import("../../src/services/analysisEvidence.js");
  const executionId = randomUUID();
  const event = buildEventEvidence(
    normalizeWorkSnapshot({
      ...snapshot,
      id: randomUUID(),
      trigger: "terminal_error",
      analysisTarget: { id: executionId, kind: "terminal_error", executionId },
      terminalErrorExecution: {
        executionId,
        at: capturedAt,
        exitCode: 1,
        command: "python app.py",
        cwd: "/workspace/project",
        output: "ImportError: missing module",
      },
    }),
  );
  assert.equal(event.terminalExecutions[0].cwd, "/workspace/project");
  const registry = Object.create(null);
  registerEvidence(
    registry,
    "S1",
    "snapshot",
    event,
    createEvidenceContext(event),
  );
  const refs = verifyEvidence(
    [
      { id: "S1", quote: "ImportError: missing module" },
      { id: "S1", quote: "/workspace/project" },
    ],
    registry,
  );
  assert.ok(refs);
  assert.equal(
    buildVerificationEvidence(refs, registry)[0].cwd,
    "/workspace/project",
  );

  const target = {
    id: randomUUID(),
    kind: "diagnostic_error",
    file: "main.py",
    diagnosticId: "a".repeat(64),
  };
  const diagnosticEvent = buildEventEvidence(
    normalizeWorkSnapshot({
      ...snapshot,
      id: randomUUID(),
      trigger: "diagnostic_error",
      triggerFile: target.file,
      analysisTarget: target,
      diagnostics: [
        { ...snapshot.diagnostics[0], diagnosticId: target.diagnosticId },
        {
          ...snapshot.diagnostics[0],
          diagnosticId: "b".repeat(64),
          message: "Import could not be resolved",
        },
        {
          ...snapshot.diagnostics[0],
          file: "other.py",
          diagnosticId: "c".repeat(64),
          message: "Unrelated file",
        },
      ],
    }),
  );
  assert.equal(diagnosticEvent.diagnostics.length, 1);
  assert.equal(diagnosticEvent.relatedDiagnostics.length, 1);
  registerEvidence(
    registry,
    "S2",
    "snapshot",
    diagnosticEvent,
    createEvidenceContext(diagnosticEvent),
  );
  assert.equal(
    verifyEvidence(
      [{ id: "S2", quote: "Import could not be resolved" }],
      registry,
    ),
    null,
  );
  assert.match(
    JSON.stringify(buildVerificationSupplement(registry)),
    /Import could not be resolved/,
  );
});

test("Node.js coded errors and linker failures anchor only the matching failed execution", async () => {
  const { createEvidenceContext, registerEvidence, verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const executionId = randomUUID();
  const context = createEvidenceContext({
    analysisTarget: { kind: "terminal_error", executionId },
  });
  const messages = [
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'express'",
    "TypeError [ERR_INVALID_ARG_TYPE]: The argument must be a string",
    "/usr/bin/ld: main.o: undefined reference to 'foo'",
    "main.c:(.text+0x10): undefined reference to 'foo'",
    "main.obj : error LNK2019: unresolved external symbol foo",
  ];
  for (const output of messages) {
    for (const [record, expected] of [
      [{ executionId, exitCode: 1, output }, true],
      [{ executionId, exitCode: 0, output }, false],
      [{ executionId: randomUUID(), exitCode: 1, output }, false],
      [{ executionId, exitCode: 1, output, transcript: true }, false],
    ]) {
      const registry = Object.create(null);
      registerEvidence(
        registry,
        "T1",
        "get_terminal_execution",
        { records: [record] },
        context,
      );
      assert.equal(
        Boolean(verifyEvidence([{ id: "T1", quote: output }], registry)),
        expected,
        output,
      );
    }
  }
});

test("event normalization and projection retain early and middle terminal failures with marked gaps", async () => {
  const {
    createEvidenceContext,
    registerEvidence,
    verifyEvidence,
    buildVerificationEvidence,
  } = await import("../../src/services/analysisEvidence.js");
  const executionId = randomUUID();
  const early = "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'express'";
  const middle = "main.o: undefined reference to 'foo'";
  const output =
    "Execution started\n" +
    early +
    "\n" +
    "Build progress\n".repeat(2000) +
    "Linking target\n" +
    middle +
    "\nLinker stopped\n" +
    "Cleaning temporary data\n".repeat(2000) +
    "Execution finished";
  const normalized = normalizeWorkSnapshot({
    ...snapshot,
    id: randomUUID(),
    trigger: "terminal_error",
    analysisTarget: { id: executionId, kind: "terminal_error", executionId },
    terminalErrorExecution: {
      executionId,
      at: capturedAt,
      exitCode: 1,
      output,
    },
  });
  const event = buildEventEvidence(normalized);
  const selected = event.terminalExecutions[0];
  assert.ok(selected.output.length <= 8000);
  assert.equal(selected.truncated, true);
  assert.match(selected.output, /Execution started/);
  assert.match(
    selected.output,
    /Linking target\nmain.o: undefined reference to 'foo'\nLinker stopped/,
  );
  assert.match(selected.output, /Execution finished/);
  assert.match(selected.output, /terminal output omitted/);
  const registry = Object.create(null);
  registerEvidence(
    registry,
    "S1",
    "snapshot",
    event,
    createEvidenceContext(event),
  );
  for (const quote of [early, middle]) {
    const references = verifyEvidence([{ id: "S1", quote }], registry);
    assert.ok(references);
    assert.equal(
      buildVerificationEvidence(references, registry)[0].limitations.truncated,
      true,
    );
  }
  assert.equal(
    verifyEvidence(
      [{ id: "S1", quote: "[... terminal output omitted ...]" }],
      registry,
    ),
    null,
  );
});

test("an omitted terminal gap cannot connect a traceback to a bare exception", async () => {
  const { createEvidenceContext, registerEvidence, verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const executionId = randomUUID(),
    registry = Object.create(null);
  const context = createEvidenceContext({
    analysisTarget: { kind: "terminal_error", executionId },
  });
  registerEvidence(
    registry,
    "T1",
    "get_terminal_execution",
    {
      records: [
        {
          executionId,
          exitCode: 1,
          output:
            "Traceback (most recent call last):\n[... terminal output omitted ...]\nAssertionError",
        },
      ],
    },
    context,
  );
  assert.equal(
    verifyEvidence([{ id: "T1", quote: "AssertionError" }], registry),
    null,
  );
});

test("additional credential formats and opaque mixed tokens are masked", () => {
  for (const secret of [
    "glpat-abcdefghijklmnop1234",
    "sk_live_abcdefghijkl1234",
    "aB3dE5gH7jK9mN2pQ4sT6vW8xY0zC1fG",
  ]) {
    assert.ok(!safeText(`value = '${secret}'`).includes(secret));
  }
});

test("verification supplement retains middle recovery evidence and marks omissions", async () => {
  const { buildVerificationSupplement } =
    await import("../../src/services/analysisEvidence.js");
  const output = [
    "Error: first failure",
    ...Array(1500).fill("ordinary output line"),
    "Retry recovered successfully",
    ...Array(1500).fill("ordinary output line"),
    "Error: different failure",
  ].join("\n");
  const supplement = buildVerificationSupplement({
    T1: {
      source: "terminal",
      entries: [{ kind: "terminal", text: output, anchor: true }],
    },
  });
  assert.match(JSON.stringify(supplement), /Retry recovered successfully/);
  assert.equal(supplement.contextLimited, true);
});

test("verification uses separately configured model", async () => {
  const models = [];
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-6-luna",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      models.push(request.model);
      if (!request.tools) return approvedVerification();
      return models.length === 1
        ? response({ tool_calls: [toolCall("get_diagnostics")] })
        : response({
            content: JSON.stringify({
              ...cause,
              evidence: [{ id: "T1", quote: "NameError: missing" }],
            }),
          });
    },
  });
  const result = await agent.analyze(snapshot, {
    invokeTool: async () => ({
      ok: true,
      data: {
        items: [
          {
            file: "main.py",
            severity: "errors",
            message: "NameError: missing",
          },
        ],
      },
      observedAt: "2026-12-19T10:00:05.000Z",
    }),
  });
  assert.equal(result.verificationModelFamilyDistinct, true);
  assert.equal(result.verificationIndependenceEstablished, false);
  assert.deepEqual(models, [
    "openai/gpt-6-luna",
    "openai/gpt-6-luna",
    "openai/gpt-5.4",
  ]);
});

test("additional credential patterns and passphrases are masked", () => {
  for (const secret of [
    "ya29.examplecredential",
    "1//examplecredential123",
    "pypi-examplecredential1234567890",
  ]) {
    assert.ok(!safeText(secret).includes(secret));
  }
  assert.ok(
    !safeText("passphrase = 'private phrase'").includes("private phrase"),
  );
});

test("connection credentials and sensitive path aliases are masked", () => {
  for (const input of [
    "AccountKey=short-example;Endpoint=x",
    "ClientSecret=short-example",
    "X-Auth-Token: short-example",
    "session_id=short-example",
  ]) {
    assert.doesNotMatch(safeText(input), /short-example/);
  }
  assert.deepEqual(
    sanitizeToolResult({ path: "/project/.env", content: "private" }),
    { omitted: "sensitive file" },
  );
  assert.deepEqual(
    sanitizeToolResult({
      uri: "file:///project/.ssh/id_rsa",
      content: "private",
    }),
    { omitted: "sensitive file" },
  );
});

test("explicit verifier cannot approve a response reported as the analysis model", async () => {
  let requests = 0;
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-6-luna",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      requests++;
      if (!request.tools)
        return Response.json({
          model: "openai/gpt-6-luna",
          choices: [
            {
              finish_reason: "stop",
              message: { content: '{"supported":true}' },
            },
          ],
        });
      return requests === 1
        ? response({ tool_calls: [toolCall("get_diagnostics")] })
        : response({
            content: JSON.stringify({
              ...cause,
              evidence: [{ id: "T1", quote: "NameError: missing" }],
            }),
          });
    },
  });
  const result = await agent.analyze(snapshot, {
    invokeTool: async () => ({
      ok: true,
      data: {
        items: [
          {
            file: "main.py",
            severity: "errors",
            message: "NameError: missing",
          },
        ],
      },
      observedAt: capturedAt,
    }),
  });
  assert.equal(requests, 3);
  assert.equal(result.estimatedCause, null);
});

test("multiline credentials are masked before transmission", () => {
  assert.doesNotMatch(
    safeText('password = "first-private\nsecond-private"'),
    /first-private|second-private/,
  );
});

test("ambiguous citations across files cannot anchor an error", async () => {
  const { verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const registry = {
    T1: {
      entries: [
        {
          kind: "diagnostic",
          file: "a.py",
          text: "NameError: missing",
          anchor: true,
        },
        {
          kind: "diagnostic",
          file: "b.py",
          text: "NameError: missing",
          anchor: false,
        },
      ],
    },
  };
  assert.equal(
    verifyEvidence([{ id: "T1", quote: "NameError: missing" }], registry),
    null,
  );
});

test("snapshot anchor supports verification without live tools", async () => {
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-6-luna",
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      return request.tools
        ? response({
            content: JSON.stringify({
              ...cause,
              evidence: [{ id: "S1", quote: "NameError: missing" }],
            }),
          })
        : approvedVerification();
    },
  });
  const result = await agent.analyze(snapshot, {
    eventSnapshot: snapshot,
    invokeTool: () => assert.fail("unexpected tool"),
  });
  assert.equal(result.estimatedCause, cause.estimatedCause);
});

test("explicit record index disambiguates repeated structured evidence", async () => {
  const { verifyEvidence } =
    await import("../../src/services/analysisEvidence.js");
  const registry = {
    S1: {
      source: "snapshot",
      entries: [{ text: "NameError: missing", anchor: true }],
    },
    T1: {
      source: "tool",
      entries: [1, 2].map((index) => ({
        text: "shared value",
        record: { index, fields: {} },
      })),
    },
  };
  const anchor = { id: "S1", quote: "NameError: missing" };
  assert.equal(
    verifyEvidence([anchor, { id: "T1", quote: "shared value" }], registry),
    null,
  );
  assert.equal(
    verifyEvidence(
      [anchor, { id: "T1", quote: "shared value", recordIndex: 2 }],
      registry,
    )[1].recordIndex,
    2,
  );
  assert.equal(
    verifyEvidence(
      [anchor, { id: "T1", quote: "shared value", recordIndex: 3 }],
      registry,
    ),
    null,
  );
});

test("additional signing and webhook credentials are masked", () => {
  for (const secret of [
    "whsec_abcdefghijklmnop",
    "gsk_abcdefghijklmnop",
    "signing_key=short-value",
  ]) {
    assert.match(safeText(secret), /\[REDACTED\]/);
  }
});

test("camelCase JSON credentials are masked", () => {
  for (const key of [
    "apiKey",
    "refreshToken",
    "clientSecret",
    "privateKey",
    "authToken",
  ]) {
    assert.ok(
      !safeText(JSON.stringify({ [key]: "short-sensitive-value" })).includes(
        "short-sensitive-value",
      ),
    );
  }
});
