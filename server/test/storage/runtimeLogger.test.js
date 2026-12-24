import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createRuntimeLogger, formatConsoleLogEntry } from "../../src/logging/runtimeLogger.js";
import { createRuntimeJournal } from "../../test-support/runtimeJournal.js";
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
    entries.some((entry) => entry.event === "student_connection_request_received"),
    false,
  );
  const completed = entries.find(
    (entry) => entry.event === "http_request_completed",
  );
  assert.equal(completed.clientRequestId, clientRequestId);
  assert.equal(completed.correlationId, response.headers.get("X-Request-Id"));
  assert.equal(completed.statusCode, 403);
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
  assert.match(formatted, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[INFO \] student_connected seatId=seat-1 statusCode=200 durationMs=12$/);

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
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
  assert.equal(res.status, 200);
  assert.equal(
    infoEntries.some((entry) => entry.event === "http_request_completed"),
    false,
  );
});
