import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { createRequestHandler } from "../../src/http/requestHandler.js";
import {
  createAnalysisJobs,
  validAnalysisJobId,
} from "../../src/services/analysisJobs.js";

function createRequest(method, path, body) {
  return Object.assign(
    Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []),
    {
      url: path,
      method,
      headers: {},
    },
  );
}
function createResponse() {
  const response = new EventEmitter();
  response.headers = {};
  response.setHeader = (name, value) => {
    response.headers[name] = value;
  };
  response.writeHead = (status) => {
    response.status = status;
  };
  response.end = (body) => {
    response.body = JSON.parse(body);
  };
  return response;
}

test("analysis job survives the original HTTP response and retries do not duplicate it", async () => {
  const snapshot = {
    id: "snapshot",
    capturedAt: "2026-12-19T00:00:00Z",
    aiAllowedAtCapture: true,
    hasError: true,
  };
  const student = {
    seatId: "seat-1",
    telemetrySessionId: "session",
    aiAllowed: true,
    workSnapshots: [snapshot],
    telemetry: { diagnostics: { counts: { errors: 1 } } },
  };
  let complete;
  let calls = 0;
  let recorded = 0;
  const handler = createRequestHandler({
    students: new Map([[student.seatId, student]]),
    telemetryStore: { loadDashboardWork: async () => Buffer.from("{}") },
    activityLogs: {
      run: { id: "run" },
      recordAnalysis() {
        recorded++;
      },
    },
    errorAnalyzer: {
      configured: true,
      async analyze() {
        calls++;
        return new Promise((resolve) => {
          complete = resolve;
        });
      },
    },
    log() {},
  });
  const jobId = randomUUID();
  const endpoint = "/api/dashboard/error-analysis";
  const payload = { seatId: student.seatId, snapshotId: snapshot.id, jobId };
  const start = createResponse();
  await handler(createRequest("POST", endpoint, payload), start);
  assert.equal(start.status, 202);
  start.emit("close");
  const retry = createResponse();
  await handler(createRequest("POST", endpoint, payload), retry);
  assert.equal(retry.status, 202);
  assert.equal(calls, 1);
  const statusPath = `${endpoint}/job?jobId=${jobId}`;
  const pending = createResponse();
  await handler(createRequest("GET", statusPath), pending);
  assert.equal(pending.status, 202);
  complete({ analysisId: "analysis", estimatedCause: "test" });
  await new Promise(setImmediate);
  const finished = createResponse();
  await handler(createRequest("GET", statusPath), finished);
  assert.equal(finished.status, 200);
  assert.equal(finished.headers["X-LCT-Analysis-State"], "completed");
  assert.equal(finished.body.snapshotId, snapshot.id);
  assert.equal(recorded, 1);
  student.aiAllowed = false;
  const revoked = createResponse();
  await handler(createRequest("GET", statusPath), revoked);
  assert.equal(revoked.status, 403);
  handler.close();
});

test("abandoned jobs abort and cancellation invalidates approval tokens", () => {
  let time = 0;
  const jobs = createAnalysisJobs({ now: () => time });
  const id = randomUUID();
  assert.equal(validAnalysisJobId(id), true);
  assert.equal(validAnalysisJobId("bad"), false);
  const cancelled = [];
  const job = jobs.start(id, {
    cancelApproval: (token) => cancelled.push(token),
  });
  time = 61_000;
  jobs.prune();
  assert.equal(job.controller.signal.aborted, false);
  time = 301_000;
  jobs.prune();
  assert.equal(job.controller.signal.aborted, true);
  const secondId = randomUUID();
  const secondJob = jobs.start(secondId, {
    cancelApproval: (token) => cancelled.push(token),
  });
  secondJob.finish(409, { confirmationToken: "approval" });
  jobs.cancel(secondId);
  assert.deepEqual(cancelled, ["approval"]);
  assert.equal(jobs.get(secondId).result.status, 409);
  assert.equal(jobs.get(secondId).result.body.confirmationToken, undefined);
  jobs.close();
});

test("only automatic help analysis records the error result", async () => {
  const snapshot = {
    id: "snapshot",
    capturedAt: "2026-12-19T00:00:00Z",
    aiAllowedAtCapture: true,
    hasError: true,
  };
  const student = {
    seatId: "seat-1",
    telemetrySessionId: "session",
    aiAllowed: true,
    workSnapshots: [snapshot],
    telemetry: { diagnostics: { counts: { errors: 1 } } },
  };
  const records = [];
  const result = {
    analysisId: "auto",
    errorType: "type",
    estimatedCause: "None",
    solution: "Check input",
  };
  const handler = createRequestHandler({
    students: new Map([[student.seatId, student]]),
    activityLogs: {
      run: { id: "run" },
      recordAnalysis: (_student, analysis) => records.push(analysis),
    },
    errorAnalyzer: { configured: true, analyze: async () => result },
    log() {},
  });
  await handler.analyzeHelp(student, { id: "help-1" });
  assert.equal(records.length, 1);
  for (const field of ["errorType", "estimatedCause", "solution"])
    assert.equal(records[0][field], result[field]);
  assert.equal(records[0].trigger, "help_requested");
  assert.equal(records[0].helpRequestId, "help-1");
  student.telemetry.diagnostics.counts.errors = 0;
  await handler.analyzeHelp(student);
  assert.equal(records.length, 1);
  handler.close();
});
