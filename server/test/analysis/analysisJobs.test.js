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
    workSharingAllowed: true,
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
    workSharingAllowed: true,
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

test("manual diagnosis publishes pending history and commits full files before exposing its snapshot", async () => {
  const snapshot = {
    id: "snapshot",
    capturedAt: "2026-12-19T00:00:00Z",
    aiAllowedAtCapture: true,
    hasError: true,
    projectFiles: ["main.py"],
    sources: [{ file: "main.py", content: "old", startLine: 1 }],
  };
  const student = {
    seatId: "seat-1",
    telemetrySessionId: "session",
    aiAllowed: true,
    workSharingAllowed: true,
    workSnapshots: [snapshot],
    telemetry: { diagnostics: { counts: { errors: 1 } } },
  };
  const events = [];
  const stored = new Map();
  let finishListing;
  const handler = createRequestHandler({
    students: new Map([[student.seatId, student]]),
    telemetryStore: {
      loadDashboardWork: async () => Buffer.from(JSON.stringify(snapshot)),
      saveDiagnosisSnapshot: (_student, id, value) =>
        stored.set(id, structuredClone(value)),
    },
    activityLogs: { run: { id: "run" }, recordAnalysis() {} },
    errorAnalyzer: {
      configured: true,
      async analyze(_metadata, options) {
        assert.equal(options.eventSnapshot.sources[0].content, "old");
        return { analysisId: "analysis", errorType: "runtime" };
      },
    },
    agentTools: {
      invoke(_student, name, args, _canSend, options) {
        assert.equal(options.purpose, "diagnosis");
        if (name === "find_workspace_files")
          return new Promise((resolve) => {
            finishListing = resolve;
          });
        return Promise.resolve({
          ok: true,
          data: {
            file: args.file,
            content: args.file === "main.py" ? "new" : "helper",
            offset: 0,
            nextOffset: null,
            format: "text",
            version: "a".repeat(64),
          },
        });
      },
    },
    notify(event) {
      events.push(event);
    },
    log() {},
  });
  const endpoint = "/api/dashboard/error-analysis";
  const response = createResponse();
  await handler(
    createRequest("POST", endpoint, {
      seatId: student.seatId,
      snapshotId: snapshot.id,
    }),
    response,
  );
  assert.equal(response.status, 200);
  const history =
    "/api/dashboard/diagnosis-history?seatId=seat-1&sessionId=session";
  const pending = createResponse();
  await handler(
    createRequest("GET", history + "&analysisId=analysis"),
    pending,
  );
  assert.equal(pending.body.capturePending, true);
  assert.equal(pending.body.snapshot, null);
  assert.equal(stored.size, 0);
  finishListing({
    ok: true,
    data: {
      files: ["main.py", "utils/helper.py"],
      folders: ["utils", "empty"],
      nextOffset: null,
    },
  });
  await new Promise(setImmediate);
  const completed = createResponse();
  await handler(
    createRequest("GET", history + "&analysisId=analysis"),
    completed,
  );
  assert.deepEqual(completed.body.snapshot.projectFolders, ["empty", "utils"]);
  assert.deepEqual(completed.body.snapshot.projectFiles, [
    "main.py",
    "utils/helper.py",
  ]);
  assert.equal(
    completed.body.snapshot.sources.find(
      ({ file }) => file === "utils/helper.py",
    ).content,
    "helper",
  );
  assert.deepEqual(stored.get("analysis"), completed.body.snapshot);
  assert.equal(
    events.filter((event) => event === "diagnosis-history-changed").length,
    2,
  );
  handler.close();
});

test("automatic help analysis respects configured maxConcurrentAnalyses", async () => {
  const makeStudent = (seatId) => ({
    seatId,
    telemetrySessionId: `session-${seatId}`,
    aiAllowed: true,
    workSharingAllowed: true,
    workSnapshots: [
      {
        id: `snap-${seatId}`,
        capturedAt: "2026-12-19T00:00:00Z",
        aiAllowedAtCapture: true,
        hasError: true,
      },
    ],
    telemetry: { diagnostics: { counts: { errors: 1 } } },
  });

  // Case 1: maxConcurrentAnalyses = 1 prevents a second concurrent auto-analysis
  const s1 = makeStudent("seat-1");
  const s2 = makeStudent("seat-2");
  const resolvers1 = [];
  const handler1 = createRequestHandler({
    students: new Map([
      [s1.seatId, s1],
      [s2.seatId, s2],
    ]),
    maxConcurrentAnalyses: 1,
    activityLogs: { run: { id: "run" }, recordAnalysis() {} },
    errorAnalyzer: {
      configured: true,
      analyze() {
        return new Promise((resolve) => resolvers1.push(resolve));
      },
    },
    log() {},
  });
  const p1 = handler1.analyzeHelp(s1, { id: "h1" });
  const p2 = handler1.analyzeHelp(s2, { id: "h2" });
  assert.equal(resolvers1.length, 1);
  resolvers1[0]({ analysisId: "a1", errorType: "runtime", estimatedCause: "c", solution: "s" });
  await Promise.all([p1, p2]);
  handler1.close();

  // Case 2: maxConcurrentAnalyses = 3 allows 3 concurrent auto-analyses
  const students3 = [makeStudent("seat-1"), makeStudent("seat-2"), makeStudent("seat-3"), makeStudent("seat-4")];
  const resolvers3 = [];
  const handler3 = createRequestHandler({
    students: new Map(students3.map((s) => [s.seatId, s])),
    maxConcurrentAnalyses: 3,
    activityLogs: { run: { id: "run" }, recordAnalysis() {} },
    errorAnalyzer: {
      configured: true,
      analyze() {
        return new Promise((resolve) => resolvers3.push(resolve));
      },
    },
    log() {},
  });
  const jobs3 = students3.map((s, idx) => handler3.analyzeHelp(s, { id: `h-${idx}` }));
  assert.equal(resolvers3.length, 3);
  for (const [idx, resolve] of resolvers3.entries()) {
    resolve({ analysisId: `a-${idx}`, errorType: "runtime", estimatedCause: "c", solution: "s" });
  }
  await Promise.all(jobs3);
  handler3.close();
});
