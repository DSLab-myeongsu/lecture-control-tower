import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import {
  createRuntimeLogger,
  createConsoleLogSink,
  formatConsoleLogEntry,
} from "../../src/logging/runtimeLogger.js";
import { createRuntimeJournal } from "../../src/logging/runtimeJournal.js";
import { createLectureServer, fetch } from "../../test-support/studentAuth.js";

test("runtime level filtering and allowlisted metadata", () => {
  const entries = [];
  const { log } = createRuntimeLogger({
    runId: "run-1",
    level: "warn",
    sink: (entry) => entries.push(entry),
  });
  log("info", "ignored");
  log("warn", "failure", {
    code: "EIO",
    seatId: "seat-1",
    apiKey: "secret",
    body: { source: "private" },
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].runId, "run-1");
  assert.equal(entries[0].code, "EIO");
  assert.equal(entries[0].seatId, "seat-1");
  assert.ok(!JSON.stringify(entries).includes("secret"));
  assert.ok(!JSON.stringify(entries).includes("private"));
});

test("runtime journal preserves complete records across rotation", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-runtime-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const write = createRuntimeJournal(directory, 1024);
  const entries = Array.from({ length: 12 }, (_, index) => ({
    index,
    detail: "한글".repeat(50),
  }));
  entries.forEach(write);
  const files = readdirSync(directory).sort();
  assert.ok(files.length > 1);
  const saved = files.flatMap((file) =>
    readFileSync(join(directory, file), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse),
  );
  assert.deepEqual(
    saved.sort((first, second) => first.index - second.index),
    entries,
  );
});

test("runtime journal asyncBatch rotates without blocking and flushes cleanly on shutdown", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-runtime-async-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const write = createRuntimeJournal(directory, 1024, {
    asyncBatch: true,
    flushIntervalMs: 20,
  });
  const entries = Array.from({ length: 12 }, (_, index) => ({
    index,
    detail: "한글".repeat(50),
  }));
  entries.slice(0, 8).forEach(write);
  await write.flush();
  entries.slice(8).forEach(write);
  write.flushSync();
  const files = readdirSync(directory).sort();
  assert.ok(files.length > 1);
  const saved = files.flatMap((file) =>
    readFileSync(join(directory, file), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse),
  );
  assert.deepEqual(
    saved.sort((first, second) => first.index - second.index),
    entries,
  );
});

test("logging failure does not propagate to business logic", () => {
  const entries = [];
  const { log } = createRuntimeLogger({
    runId: "run-1",
    write: () => {
      throw Object.assign(new Error("private"), { code: "EIO" });
    },
    sink: (entry) => entries.push(entry),
  });
  assert.doesNotThrow(() => log("info", "event"));
  assert.deepEqual(
    entries.map((entry) => entry.event),
    ["runtime_log_write_failed", "event"],
  );
  assert.ok(!JSON.stringify(entries).includes("private"));
});

test("HTTP request correlation uses server-generated IDs without logging queries", async (t) => {
  const entries = [];
  const server = createLectureServer({
    logLevel: "debug",
    logger: (entry) => entries.push(entry),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/health?token=private`,
    { headers: { "X-Request-Id": "untrusted" } },
  );
  await response.json();
  const entry = entries.find((item) => item.event === "http_request_completed");
  assert.equal(entry.correlationId, response.headers.get("X-Request-Id"));
  assert.notEqual(entry.correlationId, "untrusted");
  assert.equal(entry.statusCode, 200);
  assert.ok(!JSON.stringify(entries).includes("private"));
});

test("connection logs correlate client request IDs even on tunnel rejection", async (t) => {
  const entries = [];
  const server = createLectureServer({
    logger: (entry) => entries.push(entry),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const clientRequestId = "12345678-1234-1234-1234-123456789abc";
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/health`,
    {
      headers: {
        "X-LCT-Request-Id": clientRequestId,
        "X-Forwarded-Proto": "http",
      },
    },
  );
  assert.equal(response.status, 403);
  await response.json();
  assert.equal(
    entries.some(
      (entry) => entry.event === "student_connection_request_received",
    ),
    false,
  );
  const completed = entries.find(
    (entry) => entry.event === "http_request_completed",
  );
  assert.equal(completed.clientRequestId, clientRequestId);
  assert.equal(completed.correlationId, response.headers.get("X-Request-Id"));
  assert.equal(completed.statusCode, 403);
  assert.equal(completed.code, "EXTERNAL_HTTPS_REQUIRED");
});

test("snapshot diagnostic metadata is retained without source payload", () => {
  const entries = [];
  const { log } = createRuntimeLogger({
    runId: "run-1",
    sink: (entry) => entries.push(entry),
  });
  log("warn", "work_snapshot_rejected", {
    reason: "invalid trigger",
    sourceCount: 3,
    projectFileCount: 10,
    body: "private source",
  });
  assert.equal(entries[0].reason, "invalid trigger");
  assert.equal(entries[0].sourceCount, 3);
  assert.equal(entries[0].projectFileCount, 10);
  assert.equal(entries[0].body, undefined);
});

test("console formatter produces readable structured lines and /api/health 200 logs at debug level", async (t) => {
  const formatted = formatConsoleLogEntry({
    timestamp: "2026-12-23T10:15:30.000Z",
    level: "info",
    event: "student_connected",
    seatId: "seat-1",
    statusCode: 200,
    durationMs: 12,
  });
  assert.match(
    formatted,
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}  INFO   Server {8}수강생 연결 · seat-1$/,
  );

  const infoEntries = [];
  const server = createLectureServer({
    logLevel: "info",
    logger: (entry) => infoEntries.push(entry),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const res = await fetch(
    `http://127.0.0.1:${server.address().port}/api/health`,
  );
  assert.equal(res.status, 200);
  assert.equal(
    infoEntries.some((entry) => entry.event === "http_request_completed"),
    false,
  );
});

test("default console hides expected state transitions and deduplicates repetitive warnings without changing JSON entries", () => {
  const lines = [];
  const environment = {};
  let time = 0;
  const stream = { write: (line) => lines.push(line), isTTY: false };
  const sink = createConsoleLogSink({
    environment,
    stdout: stream,
    stderr: stream,
    now: () => time,
  });
  const base = {
    timestamp: "2026-12-27T10:00:00Z",
    level: "warn",
    event: "http_request_completed",
    correlationId: "correlation",
    clientRequestId: "client",
    runId: "run",
    method: "POST",
    endpoint: "/api/student/chrome/state",
    statusCode: 409,
    code: "SERVER_RUN_CHANGED",
  };
  sink(base);
  assert.equal(lines.length, 0);
  const warning = { ...base, statusCode: 403, code: "LOCAL_DEVELOPMENT_ONLY" };
  sink(warning);
  sink(warning);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /correlation|clientRequestId|runId/);
  time = 30_001;
  sink(warning);
  assert.match(lines[1], /반복 1회 생략/);
  sink({ ...base, statusCode: 500, code: "INTERNAL_ERROR" });
  assert.match(lines[2], /ERROR.*HTTP 500/);
  environment.LOG_VERBOSE = "1";
  sink(base);
  assert.match(lines[3], /correlationId=correlation/);
  environment.LOG_FORMAT = " JSON ";
  sink(base);
  assert.deepEqual(JSON.parse(lines[4]), { module: "Server", ...base });
});

test("runtime logger normalizes level case and preserves AI budget token fields", () => {
  const entries = [];
  const { log } = createRuntimeLogger({
    runId: "run-1",
    level: " INFO ",
    sink: (entry) => entries.push(entry),
  });
  log("debug", "ignored");
  log("info", "ai_analysis_confirmation_required", {
    seatId: "seat-1",
    snapshotId: "snap-1",
    inputTokens: 12000,
    maxInputTokens: 10000,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].inputTokens, 12000);
  assert.equal(entries[0].maxInputTokens, 10000);
});

test("runtime logger retains realtime action and backpressure fields with localized console labels", () => {
  const entries = [];
  const { log } = createRuntimeLogger({
    runId: "run-1",
    sink: (entry) => entries.push(entry),
  });
  log("warn", "realtime_backpressure_disconnect", { bufferedAmount: 4194304 });
  log("error", "realtime_action_failed", {
    action: "student/connect",
    code: "EIO",
  });
  assert.equal(entries[0].bufferedAmount, 4194304);
  assert.equal(entries[1].action, "student/connect");
  assert.match(
    formatConsoleLogEntry(entries[0]),
    /실시간 전송 버퍼 초과로 연결 종료 · 버퍼 4194304B/,
  );
  assert.match(
    formatConsoleLogEntry(entries[1]),
    /실시간 작업 처리 실패 · EIO · student\/connect/,
  );
});

test("runtime logger writes FILE_LOG_LEVEL entries even when console LOG_LEVEL is stricter", () => {
  const consoleEntries = [];
  const fileEntries = [];
  const { log } = createRuntimeLogger({
    runId: "run-1",
    level: "warn",
    fileLevel: "info",
    write: (entry) => fileEntries.push(entry),
    sink: (entry) => consoleEntries.push(entry),
  });
  log("debug", "ignored_debug");
  log("info", "file_only_info");
  log("warn", "both_warn");
  assert.deepEqual(
    consoleEntries.map((entry) => entry.event),
    ["both_warn"],
  );
  assert.deepEqual(
    fileEntries.map((entry) => entry.event),
    ["file_only_info", "both_warn"],
  );
});

test("runtime journal asyncBatch flushSync drains in-flight async writes without loss or duplication", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-runtime-race-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const write = createRuntimeJournal(directory, 1024, {
    asyncBatch: true,
    flushIntervalMs: 50,
  });
  const entries = Array.from({ length: 16 }, (_, index) => ({
    index,
    detail: "가".repeat(40),
  }));
  entries.slice(0, 8).forEach(write);
  const inFlight = write.flush();
  entries.slice(8).forEach(write);
  write.flushSync();
  await inFlight;
  const files = readdirSync(directory).sort();
  const saved = files.flatMap((file) =>
    readFileSync(join(directory, file), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse),
  );
  assert.equal(saved.length, entries.length);
  assert.deepEqual(
    saved.sort((first, second) => first.index - second.index),
    entries,
  );
});

test("production server shutdown persists server_stopped to runtime.jsonl", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-runtime-stop-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const server = createLectureServer({
    activityLogFile: join(directory, "activity.jsonl"),
    unifiedRunStorage: true,
    developmentMode: false,
    logger: () => {},
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const closed = once(server, "close");
  server.closeAllConnections();
  server.close();
  await closed;
  const runtimeFiles = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (
        entry.name.startsWith("runtime") &&
        entry.name.endsWith(".jsonl")
      ) {
        runtimeFiles.push(fullPath);
      }
    }
  };
  walk(directory);
  assert.ok(runtimeFiles.length > 0);
  const events = runtimeFiles.flatMap((file) =>
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line).event),
  );
  assert.ok(events.includes("server_stopped"));
});

test("runtime journal asyncBatch rotates cleanly without archives when maxArchives is 0", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-runtime-zero-arch-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const write = createRuntimeJournal(directory, 1024, {
    maxArchives: 0,
    asyncBatch: true,
    flushIntervalMs: 10,
  });
  for (let i = 0; i < 40; i++) {
    write({
      timestamp: new Date().toISOString(),
      level: "info",
      event: "server_started",
      detail: `entry-${i}-${"x".repeat(80)}`,
    });
  }
  await write.flush();
  write.flushSync();
  const files = readdirSync(directory).filter((name) =>
    name.endsWith(".jsonl"),
  );
  assert.deepEqual(files, ["runtime.jsonl"]);
  const lines = readFileSync(join(directory, "runtime.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.ok(lines.length > 0);
  assert.ok(lines.every((line) => JSON.parse(line).event === "server_started"));
});

test("old_run_directories_detected preserves count and retentionDays with localized message", () => {
  const entries = [];
  const { log } = createRuntimeLogger({
    runId: "run-1",
    write(entry) {
      entries.push(entry);
    },
    level: "info",
  });
  log("warn", "old_run_directories_detected", {
    count: 3,
    retentionDays: 14,
    detail: "정리 안내",
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].count, 3);
  assert.equal(entries[0].retentionDays, 14);
  const localized = formatConsoleLogEntry(entries[0], {
    verbose: false,
    color: false,
  });
  assert.match(localized, /오래된 실행 로그 디렉터리 감지/);
  assert.match(localized, /3개/);
  assert.match(localized, /기준 14일/);
  const verboseFormatted = formatConsoleLogEntry(entries[0], {
    verbose: true,
    color: false,
  });
  assert.match(verboseFormatted, /old_run_directories_detected/);
  assert.match(verboseFormatted, /count=3/);
  assert.match(verboseFormatted, /retentionDays=14/);
});

test("runtimeLogger redacts bearer tokens and query secrets in JSON console and stored logs", () => {
  const written = [];
  const stdoutLines = [];
  const sink = createConsoleLogSink({
    environment: { LOG_FORMAT: "json", LOG_LEVEL: "info" },
    stdout: { write: (line) => stdoutLines.push(line), isTTY: false },
    stderr: { write: (line) => stdoutLines.push(line), isTTY: false },
  });
  const logger = createRuntimeLogger({
    runId: "test-run",
    write: (entry) => written.push(entry),
    sink,
    level: "info",
  });
  logger.log("info", "request_failed", {
    detail: "Authorization: Bearer super_secret_token_12345",
    reason: "https://example.com/hook?api_key=secret-key-999&ok=1",
  });
  assert.equal(written.length, 1);
  assert.doesNotMatch(written[0].detail, /super_secret_token_12345/);
  assert.doesNotMatch(written[0].reason, /secret-key-999/);
  assert.match(written[0].detail, /\[REDACTED\]/);
  assert.match(written[0].reason, /api_key=\[REDACTED\]/);
  assert.equal(stdoutLines.length, 1);
  const parsed = JSON.parse(stdoutLines[0]);
  assert.doesNotMatch(parsed.detail, /super_secret_token_12345/);
  assert.doesNotMatch(parsed.reason, /secret-key-999/);
});

test("shutdown continues after a resource cleanup error and persists a failure status", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-runtime-stop-error-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const entries = [];
  const server = createLectureServer({
    activityLogFile: join(directory, "activity.jsonl"),
    unifiedRunStorage: true,
    developmentMode: false,
    logger: (entry) => entries.push(entry),
    errorAnalyzer: {
      configured: false,
      close() {
        throw Object.assign(new Error("cleanup failure"), { code: "EIO" });
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const closed = once(server, "close");
  server.close();
  await closed;
  assert.equal(server.shutdownFailed, true);
  assert.ok(
    entries.some(
      (entry) =>
        entry.event === "server_shutdown_cleanup_failed" &&
        entry.stage === "errorAnalyzer" &&
        entry.code === "EIO",
    ),
  );
  assert.ok(
    entries.some((entry) => entry.event === "server_shutdown_incomplete"),
  );
  assert.ok(!entries.some((entry) => entry.event === "server_stopped"));
  const runtimeFiles = readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  }).filter((entry) => entry.isFile() && /^runtime.*\.jsonl$/.test(entry.name));
  assert.ok(runtimeFiles.length > 0);
  const persisted = runtimeFiles.flatMap((entry) =>
    readFileSync(join(entry.parentPath, entry.name), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse),
  );
  assert.ok(
    persisted.some((entry) => entry.event === "server_shutdown_incomplete"),
  );
});

test("console repetition suppression keeps distinct error stages and details", () => {
  const lines = [];
  const stream = { write: (line) => lines.push(line), isTTY: false };
  const sink = createConsoleLogSink({
    stdout: stream,
    stderr: stream,
    environment: {},
  });
  const base = {
    timestamp: "2026-01-01T00:00:00Z",
    level: "error",
    event: "server_shutdown_cleanup_failed",
  };
  sink({ ...base, stage: "report", detail: "first" });
  sink({ ...base, stage: "report", detail: "first" });
  sink({ ...base, stage: "journal", detail: "second" });
  assert.equal(lines.length, 2);
  assert.match(lines[0], /report/);
  assert.match(lines[1], /journal/);
});
