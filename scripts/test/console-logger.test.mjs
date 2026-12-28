import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import {
  createConsoleLogger,
  formatConsoleLine,
  useColor,
  loadConsoleEnvironment,
} from "../../shared/console-logger.mjs";
import { captureToolOutput } from "../processes.mjs";

function streams() {
  const output = [];
  const errors = [];
  return {
    output,
    errors,
    stdout: { write: (line) => output.push(line), isTTY: false },
    stderr: { write: (line) => errors.push(line), isTTY: false },
  };
}

test("console columns align, control characters are removed and colors respect CI", () => {
  const line = formatConsoleLine({
    timestamp: "2026-12-27T08:00:00Z",
    level: "warn",
    module: "Server",
    message: "message\x1b[31m\r\nnext",
  });
  assert.match(
    line,
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}  WARN   Server {8}message next$/,
  );
  assert.equal(useColor({ isTTY: true }, { CI: "1" }), false);
  assert.equal(useColor({ isTTY: true }, { NO_COLOR: "" }), false);
  assert.equal(useColor({ isTTY: false }, { LOG_COLOR: "always" }), true);
  assert.equal(useColor({ isTTY: false }, { LOG_COLOR: " ALWAYS " }), true);
  assert.equal(useColor({ isTTY: true }, { LOG_COLOR: " NEVER " }), false);
  assert.match(
    formatConsoleLine(
      { level: "error", module: "Build", message: "failed" },
      { color: true },
    ),
    /\x1b\[31mERROR\x1b\[0m/,
  );
});

test("logger supports concise text, debug, severity routing and JSON output", () => {
  const output = streams();
  const environment = {};
  const log = createConsoleLogger("Build", { ...output, environment });
  log.debug("hidden");
  log.info("ready");
  log.warn("warning");
  assert.equal(output.output.length, 1);
  assert.equal(output.errors.length, 1);
  environment.LOG_VERBOSE = "1";
  log.debug("detail");
  assert.match(output.output[1], /DEBUG.*detail/);
  environment.LOG_FORMAT = " JSON ";
  log.error("failed");
  assert.equal(JSON.parse(output.errors[1]).module, "Build");
  assert.equal(JSON.parse(output.errors[1]).level, "error");
});

test("external tool output is quiet on success and available when a task fails", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const logs = [];
  const logger = {
    debug: () => {},
    warn: () => {},
    error: (line) => logs.push(line),
  };
  const saved = process.env.LOG_VERBOSE;
  delete process.env.LOG_VERBOSE;
  try {
    const reveal = captureToolOutput({ stdout, stderr }, logger);
    const ended = Promise.all([once(stdout, "end"), once(stderr, "end")]);
    stdout.end("normal build output\n");
    stderr.end("compiler failure\n");
    await ended;
    assert.deepEqual(logs, []);
    reveal();
    assert.match(logs.join("\n"), /compiler failure/);
    assert.match(logs.join("\n"), /normal build output/);
  } finally {
    if (saved !== undefined) process.env.LOG_VERBOSE = saved;
  }
});

test("only logging settings are imported from server env and shell settings win", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-log-env-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, ".env");
  writeFileSync(
    path,
    "LOG_LEVEL=debug\nLOG_VERBOSE=1\nLOG_COLOR=never\nSTUDENT_ACCESS_CODE=private\n",
  );
  const environment = { LOG_LEVEL: "warn" };
  loadConsoleEnvironment(path, environment);
  assert.deepEqual(environment, {
    LOG_LEVEL: "warn",
    LOG_VERBOSE: "1",
    LOG_COLOR: "never",
  });
});

test("external error output masks the managed tunnel token and stops displaying during shutdown", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const logs = [];
  let stopping = false;
  const logger = {
    debug: (line) => logs.push(line),
    warn: (line) => logs.push(line),
    error: (line) => logs.push(line),
  };
  const reveal = captureToolOutput({ stdout, stderr }, logger, {
    liveErrors: true,
    isStopping: () => stopping,
    environment: { TUNNEL_TOKEN: "private-token" },
  });
  stderr.write("ERR token=private-token\n");
  assert.match(logs[0], /REDACTED/);
  stopping = true;
  const ended = Promise.all([once(stdout, "end"), once(stderr, "end")]);
  stdout.end();
  stderr.end("ERR expected shutdown\n");
  await ended;
  assert.equal(logs.length, 1);
  reveal();
  assert.doesNotMatch(logs.join("\n"), /private-token/);
});

test("LOG_LEVEL is normalized case-insensitively and LOG_VERBOSE enables all levels without inversion", () => {
  const output = streams();
  const environment = { LOG_LEVEL: " WARN " };
  const log = createConsoleLogger("Build", { ...output, environment });
  log.debug("hidden-debug");
  log.info("hidden-info");
  log.warn("shown-warn");
  assert.equal(output.output.length, 0);
  assert.equal(output.errors.length, 1);
  environment.LOG_VERBOSE = "1";
  log.debug("shown-debug");
  log.info("shown-info");
  assert.equal(output.output.length, 2);
  assert.match(output.output[0], /DEBUG.*shown-debug/);
  assert.match(output.output[1], /INFO.*shown-info/);
});

test("verbose captureToolOutput does not emit truncation notice without reprinting tail", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const errors = [];
  const logger = {
    debug: () => {},
    warn: () => {},
    error: (line) => errors.push(line),
  };
  const reveal = captureToolOutput({ stdout, stderr }, logger, {
    environment: { LOG_VERBOSE: "1" },
  });
  const ended = Promise.all([once(stdout, "end"), once(stderr, "end")]);
  stdout.end("x".repeat(130 * 1024) + "\n");
  stderr.end();
  await ended;
  reveal();
  assert.deepEqual(errors, []);
});
