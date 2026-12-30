const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { randomUUID } = require("node:crypto");

const source = readFileSync(join(__dirname, "../../src/extension.js"), "utf8");
function harness(responses, options = {}) {
  const warnings = [],
    rejected = [],
    acknowledged = [],
    requests = [];
  const snapshot = { id: randomUUID(), execution: {} };
  const pending = [snapshot];
  const module = { exports: {} };
  const vscode = {
    workspace: {
      isTrusted: true,
      workspaceFolders: [
        {
          name: "lab",
          uri: { scheme: "file", fsPath: require("node:os").tmpdir() },
        },
      ],
    },
    window: {
      showWarningMessage(message) {
        warnings.push(message);
      },
    },
  };
  const context = {
    module,
    Buffer,
    AbortController,
    setTimeout: () => 1,
    clearTimeout() {},
    require(name) {
      if (name.startsWith("./logging/"))
        return require("../../src/" + name.slice(2));
      if (name === "./capture/powerShellIntegration")
        return require("../../src/capture/powerShellIntegration");
      if (name === "vscode") return vscode;
      if (name === "./network/processIdentity")
        return require("../../src/network/processIdentity");
      if (name === "./network/developmentWorkspace")
        return require("../../src/network/developmentWorkspace");
      if (name === "./network/connectionIdentity")
        return require("../../src/network/connectionIdentity");
      if (name === "./network/realtimeRpc")
        return require("../../src/network/realtimeRpc");

      if (name === "./network/realtimeTiming")
        return require("../../src/network/realtimeTiming");
      if (name === "./network/agentToolRunner")
        return require("../../src/network/agentToolRunner");
      if (name === "node:timers/promises")
        return { setTimeout: async () => {} };
      if (name === "./network/httpClient")
        return {
          requestJson: async (url, options) => {
            requests.push(
              Buffer.isBuffer(options.body)
                ? {
                    binary: Buffer.from(options.body),
                    headers: options.headers,
                  }
                : JSON.parse(options.body),
            );
            const response = responses.shift();
            return {
              ...response,
              ok: response.status === 200,
              diagnostic: { serverRequestId: "server-id" },
              json: async () => response.data,
            };
          },
        };
      return require(name);
    },
  };
  runInNewContext(
    source +
      "\nmodule.exports.testFlush = session => { activeSession = session; return flushWork(session); };",
    context,
  );
  const session = {
    ready: true,
    serverUrl: "http://127.0.0.1:3000",
    clientId: randomUUID(),
    seatId: "seat-1",
    runId: "test-run",
    sessionToken: "A".repeat(43),
    ...options,
    workSnapshots: {
      pendingSummary: () => undefined,
      pending: async () => pending.slice(),
      acknowledgeSummary() {},
      async acknowledge(ids) {
        acknowledged.push(...ids);
        if (ids.includes(snapshot.id)) pending.length = 0;
      },
      async reject(ids) {
        rejected.push(...ids);
        if (ids.includes(snapshot.id)) pending.length = 0;
      },
    },
  };
  return {
    flush: () => module.exports.testFlush(session),
    warnings,
    rejected,
    acknowledged,
    requests,
    pending,
    snapshot,
  };
}

test("generic 400 preserves pending snapshot and shows error code", async () => {
  const state = harness([
    {
      status: 400,
      data: { error: "Invalid request", code: "INVALID_REQUEST_ENVELOPE" },
    },
  ]);
  await state.flush();
  assert.equal(state.pending.length, 1);
  assert.equal(state.rejected.length, 0);
  assert.match(state.warnings[0], /HTTP 400.*INVALID_REQUEST_ENVELOPE/);
});

test("server 500 retries and acknowledges only after successful storage", async () => {
  const responses = [
    {
      status: 500,
      data: {
        error: "Server processing failed",
        code: "SNAPSHOT_WRITE_FAILED",
      },
    },
  ];
  const state = harness(responses);
  responses.push({
    status: 200,
    data: { acknowledgedSnapshotIds: [state.snapshot.id] },
  });
  await state.flush();
  assert.equal(state.requests.length, 2);
  assert.equal(state.requests[0].id, state.requests[1].id);
  assert.deepEqual(state.acknowledged, [state.snapshot.id]);
  assert.equal(state.pending.length, 0);
});

test("file-backed delivery sends the exact original UTF-8 bytes in bounded chunks", async (t) => {
  const { mkdtemp, writeFile, rm } = require("node:fs/promises");
  const { tmpdir } = require("node:os");
  const root = await mkdtemp(join(tmpdir(), "lct-delivery-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const responses = [];
  const state = harness(responses);
  const raw = Buffer.from(
    JSON.stringify({ ...state.snapshot, source: "한".repeat(1500000) }),
  );
  const path = join(root, "snapshot.json");
  await writeFile(path, raw);
  state.pending[0] = {
    id: state.snapshot.id,
    queueFile: { path, size: raw.length },
  };
  responses.push(
    { status: 200, data: { receivedBytes: 4 * 1024 * 1024 } },
    { status: 200, data: { receivedBytes: raw.length } },
    { status: 200, data: { acknowledgedSnapshotIds: [state.snapshot.id] } },
  );
  await state.flush();
  assert.equal(state.requests.length, 3);
  assert.deepEqual(
    Buffer.concat(
      state.requests
        .slice(0, 2)
        .map((request) => Buffer.from(request.body.data, "base64")),
    ),
    raw,
  );
  assert.equal(state.requests[2].body.uploadId, state.snapshot.id);
  assert.deepEqual(state.acknowledged, [state.snapshot.id]);
});

test("updated server capability sends binary chunks and never puts Ping ACK in work sync", async () => {
  const responses = [];
  const state = harness(responses, {
    binaryChunks: true,
    heartbeatPingAck: true,
    acknowledgedPing: randomUUID(),
  });
  state.snapshot.source = "한".repeat(1500000);
  const payload = Buffer.from(JSON.stringify(state.snapshot));
  responses.push(
    { status: 200, data: { receivedBytes: 4 * 1024 * 1024 } },
    { status: 200, data: { receivedBytes: payload.length } },
    { status: 200, data: { acknowledgedSnapshotIds: [state.snapshot.id] } },
  );
  await state.flush();
  assert.equal(state.requests.length, 3);
  assert.deepEqual(
    Buffer.concat(state.requests.slice(0, 2).map((request) => request.binary)),
    payload,
  );
  assert.equal(
    state.requests[0].headers["Content-Type"],
    "application/octet-stream",
  );
  assert.equal(
    state.requests[0].headers.Authorization,
    `Bearer ${"A".repeat(43)}`,
  );
  assert.equal(state.requests[0].headers["X-LCT-Run-Id"], "test-run");
  assert.equal(state.requests[0].headers["X-LCT-Upload-Id"], state.snapshot.id);
  assert.equal(
    state.requests[1].headers["X-LCT-Offset"],
    String(4 * 1024 * 1024),
  );
  assert.equal(
    Object.hasOwn(state.requests[2].body, "acknowledgedPing"),
    false,
  );
  assert.deepEqual(state.acknowledged, [state.snapshot.id]);
});
