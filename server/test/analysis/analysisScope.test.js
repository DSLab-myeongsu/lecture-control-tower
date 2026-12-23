import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { createRequestHandler } from "../../src/http/requestHandler.js";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";

const capturedAt = "2026-12-19T10:00:00.000Z";
const snapshot = {
  id: "original",
  capturedAt,
  hasError: true,
  aiAllowedAtCapture: true,
};

function createStudent() {
  return {
    seatId: "seat-1",
    telemetrySessionId: "session",
    aiAllowed: true,
    workSnapshots: [{ ...snapshot }],
    telemetry: {
      errorEvidenceAt: capturedAt,
      diagnostics: { counts: { errors: 1 } },
    },
  };
}
function requestForSnapshot() {
  const request = Readable.from([
    Buffer.from(JSON.stringify({ seatId: "seat-1", snapshotId: snapshot.id })),
  ]);
  return Object.assign(request, {
    url: "/api/dashboard/error-analysis",
    method: "POST",
    headers: {},
  });
}
function createResponse() {
  const response = new EventEmitter();
  response.writeHead = (status) => {
    response.status = status;
  };
  response.end = (body) => {
    response.body = JSON.parse(body);
  };
  return response;
}

test("the server rejects an analysis result after recovery, a new error, or a changed selected snapshot", async () => {
  for (const change of [
    (student) => {
      student.telemetry = {
        errorEvidenceAt: null,
        diagnostics: { counts: { errors: 0 } },
        runtimeError: false,
      };
    },
    (student) => {
      student.telemetry.errorEvidenceAt = "2026-12-19T10:01:00.000Z";
    },
    (student) => {
      student.workSnapshots.unshift({
        ...snapshot,
        id: "new-save",
        capturedAt: "2026-12-19T10:01:00.000Z",
      });
    },
  ]) {
    const student = createStudent();
    let recorded = 0;
    const handler = createRequestHandler({
      students: new Map([[student.seatId, student]]),
      telemetryStore: { loadDashboardWork: async () => Buffer.from("{}") },
      activityLogs: {
        run: { id: "run" },
        recordAnalysis: () => {
          recorded++;
        },
      },
      errorAnalyzer: {
        configured: true,
        async analyze(_metadata, options) {
          change(student);
          assert.equal(options.isScopeValid(), false);
          assert.equal(options.canSend(), false);
          return { analysisId: "analysis", estimatedCause: "stale result" };
        },
      },
      log() {},
    });
    const response = createResponse();
    await handler(requestForSnapshot(), response);
    assert.equal(response.status, 409);
    assert.equal(response.body.code, "ANALYSIS_SCOPE_CHANGED");
    assert.equal(recorded, 0);
    assert.equal(student.aiResults.size, 0);
    assert.equal(student.aiInFlight.size, 0);
  }
});

test("scope changes abort an in-flight provider request and prevent Tool dispatch", async () => {
  const student = createStudent();
  let providerCalls = 0;
  let providerAborted = false;
  let recorded = 0;
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "mock",
    model: "mock/model",
    budget: async () => null,
    countTokens: async () => ({ inputTokens: 100 }),
    fetchImpl: async (_url, { signal }) => {
      providerCalls++;
      student.telemetry.diagnostics.counts.errors = 0;
      student.telemetry.errorEvidenceAt = null;
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            providerAborted = true;
            reject(signal.reason);
          },
          { once: true },
        );
      });
    },
  });
  const handler = createRequestHandler({
    students: new Map([[student.seatId, student]]),
    telemetryStore: { loadDashboardWork: async () => Buffer.from("{}") },
    activityLogs: {
      run: { id: "run" },
      recordAnalysis: () => {
        recorded++;
      },
    },
    analysisSettings: {
      get: () => ({ maxInputTokens: 1000, maxTotalInputTokens: 1000 }),
    },
    agentTools: { invoke: () => assert.fail("stale tool invoked") },
    errorAnalyzer: analyzer,
    log() {},
  });
  const response = createResponse();

  const keepAlive = setTimeout(() => {}, 2000);
  try {
    await handler(requestForSnapshot(), response);
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(providerAborted, true);
  assert.equal(providerCalls, 1);
  assert.equal(response.status, 409);
  assert.equal(recorded, 0);
  assert.equal(student.aiInFlight.size, 0);
});

test("a recovered occurrence cannot be diagnosed while the replacement evidence is pending", async () => {
  const { diagnosableSnapshotId } =
    await import("../../src/http/requestHandler.js");
  const student = createStudent();
  const oldTarget = "a".repeat(8) + "-0000-4000-8000-" + "a".repeat(12);
  const currentTarget = "b".repeat(8) + "-0000-4000-8000-" + "b".repeat(12);
  student.workSnapshots[0].analysisTargetId = oldTarget;
  student.telemetry.analysisTargetId = oldTarget;
  assert.equal(diagnosableSnapshotId(student), snapshot.id);
  student.telemetry.analysisTargetId = currentTarget;
  student.telemetry.errorEvidenceAt = null;
  assert.equal(diagnosableSnapshotId(student), null);
  const replacement = {
    ...snapshot,
    id: "replacement",
    analysisTargetId: currentTarget,
  };
  student.workSnapshots.unshift(replacement);
  student.telemetry.errorEvidenceAt = replacement.capturedAt;
  assert.equal(diagnosableSnapshotId(student), replacement.id);
});
