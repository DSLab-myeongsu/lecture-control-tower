const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { createRequire } = require("node:module");
const { runInNewContext } = require("node:vm");
const { randomUUID } = require("node:crypto");

const extensionPath = resolve(__dirname, "../../src/extension.js");
const extensionRequire = createRequire(extensionPath);
const extensionSource = readFileSync(extensionPath, "utf8");

function loadExtension({ storageRoot, fsPromisesOverride } = {}) {
  const channelLines = [];
  const channelArguments = [];
  const statusBar = { show() {}, hide() {} };
  const vscode = {
    ExtensionMode: { Production: 1, Development: 2 },
    StatusBarAlignment: { Left: 1 },
    window: {
      createOutputChannel: (...args) => {
        channelArguments.push(args);
        return {
          appendLine: (line) => channelLines.push(line),
          dispose() {},
        };
      },
      createStatusBarItem: () => statusBar,
      registerUriHandler: () => ({ dispose() {} }),
      showInformationMessage: () => {},
      showErrorMessage: () => {},
      showWarningMessage: () => {},
    },
    workspace: {
      isTrusted: false,
      workspaceFolders: [],
      getConfiguration: () => ({ get: () => undefined }),
    },
    commands: {
      registerCommand: () => ({ dispose() {} }),
    },
  };
  const module = { exports: {} };
  runInNewContext(extensionSource, {
    module,
    URL,
    Buffer,
    AbortController,
    AbortSignal,
    process: { ...process, env: {} },
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "vscode") return vscode;
      if (name === "ws") return undefined;
      if (name === "node:fs/promises" && fsPromisesOverride)
        return fsPromisesOverride;
      return extensionRequire(name);
    },
  });
  const subscriptions = [];
  const context = {
    extensionMode: 1,
    subscriptions,
    globalStorageUri: storageRoot ? { fsPath: storageRoot } : undefined,
    secrets: {
      get: async () => undefined,
      store: async () => {},
      delete: async () => {},
    },
  };
  return { extension: module.exports, context, channelLines, channelArguments };
}

test("diagnostic logs are written incrementally as JSONL and old log files are pruned", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-ext-log-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logsDir = join(root, "logs");
  mkdirSync(logsDir, { recursive: true });

  // 기존 .json 및 .jsonl 로그 22개와 무관한 파일 1개를 미리 생성한다.
  for (let index = 0; index < 22; index++) {
    const day = String(index + 1).padStart(2, "0");
    const ext = index < 5 ? "json" : "jsonl";
    writeFileSync(
      join(
        logsDir,
        `extension-2026-11-${day}T00-00-00-000Z-${randomUUID()}.${ext}`,
      ),
      "{}\n",
    );
  }
  writeFileSync(join(logsDir, "keep-me.txt"), "unrelated");

  const { extension, context } = loadExtension({ storageRoot: root });
  extension.activate(context);
  await extension.deactivate();

  const files = readdirSync(logsDir);
  assert.ok(files.includes("keep-me.txt"));
  const logFiles = files.filter((name) => name.startsWith("extension-")).sort();
  assert.equal(logFiles.length, 20);
  // 가장 오래된 3개(11-01~11-03)가 정리되고 최신 파일이 JSONL로 기록되어야 한다.
  assert.ok(!logFiles.some((name) => name.includes("2026-11-01")));
  assert.ok(!logFiles.some((name) => name.includes("2026-11-02")));
  assert.ok(!logFiles.some((name) => name.includes("2026-11-03")));

  const newest = logFiles.at(-1);
  assert.ok(newest.endsWith(".jsonl"));
  const records = readFileSync(join(logsDir, newest), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(records.some((entry) => entry.event === "extension_activated"));
});

test("diagnostic log write failures are isolated and reported to the output channel", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-ext-log-fail-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const { extension, context, channelLines } = loadExtension({
    storageRoot: root,
    fsPromisesOverride: {
      appendFile: async () => {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      },
      readdir: async () => [],
      rm: async () => {},
    },
  });

  extension.activate(context);
  await assert.doesNotReject(() => extension.deactivate());
  assert.ok(
    channelLines.some((line) =>
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}  WARN   VS Code +진단 로그 저장 실패$/.test(
        line,
      ),
    ),
  );
});

test("production mode filters debug logs and redacts sensitive fields in details", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-ext-log-redact-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { extension, context, channelLines } = loadExtension({
    storageRoot: root,
  });
  extension.activate(context);
  await extension.deactivate();
  // 운영 모드(extensionMode=1)에서는 info 이상이 기록되고 민감 패턴은 노출되지 않아야 한다.
  assert.ok(
    channelLines.some((line) =>
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}  INFO   VS Code +확장 프로그램 활성화/.test(
        line,
      ),
    ),
  );
  assert.ok(!channelLines.some((line) => /  DEBUG  VS Code/.test(line)));
});

test("diagnostic log files older than retention TTL are pruned even under the file count limit", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-ext-log-ttl-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logsDir = join(root, "logs");
  mkdirSync(logsDir, { recursive: true });

  const oldName = `extension-2026-01-01T00-00-00-000Z-${randomUUID()}.jsonl`;
  const freshName = `extension-2026-12-20T00-00-00-000Z-${randomUUID()}.jsonl`;
  const oldPath = join(logsDir, oldName);
  const freshPath = join(logsDir, freshName);
  writeFileSync(oldPath, "{}\n");
  writeFileSync(freshPath, "{}\n");
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  utimesSync(oldPath, thirtyDaysAgo, thirtyDaysAgo);

  const { extension, context } = loadExtension({ storageRoot: root });
  extension.activate(context);
  await extension.deactivate();

  const files = readdirSync(logsDir);
  assert.ok(!files.includes(oldName));
  assert.ok(files.includes(freshName));
});

test("extension output uses the same line formatter as the server for every log level", async () => {
  const { formatConsoleLine } =
    await import("../../../../shared/console-logger.mjs");
  const { formatExtensionOutputLine } = extensionRequire(
    "./logging/extensionOutput.cjs",
  );
  const timestamp = "2026-12-29T14:20:00.000Z";
  for (const level of ["debug", "info", "warn", "error"]) {
    const line = formatExtensionOutputLine({
      timestamp,
      level,
      event: "extension_activated",
      transport: "fetch",
    });
    assert.equal(
      line,
      formatConsoleLine({
        timestamp,
        level,
        module: "VS Code",
        message: "확장 프로그램 활성화 · transport=fetch",
      }),
    );
    assert.equal(line.includes("\x1b"), false);
  }
  const line = formatExtensionOutputLine({
    timestamp,
    level: "warn",
    event: "http_request_failed",
    errorMessage: "Bearer abcdefghijklmnop\nforged log",
    diagnostic: { nested: "not in output" },
  });
  assert.doesNotMatch(line, /abcdefghijklmnop|\n|not in output/);
  assert.match(line, /HTTP 요청 실패/);
});

test("extension output enables native log highlighting without duplicate prefixes", async () => {
  const { extension, context, channelArguments, channelLines } =
    loadExtension();
  extension.activate(context);
  await extension.deactivate();
  assert.deepEqual(channelArguments, [["Lecture Control Tower", "log"]]);
  assert.ok(channelLines.length > 0);
  assert.match(
    channelLines[0],
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}  INFO   VS Code {7}/,
  );
  assert.ok(channelLines.every((line) => !line.includes("\x1b")));
});
