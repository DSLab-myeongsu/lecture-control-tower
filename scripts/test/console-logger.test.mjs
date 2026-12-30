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
import { captureToolOutput, managedChildEnvironment } from "../processes.mjs";
import { createConsoleLogSink } from "../../server/src/logging/runtimeLogger.js";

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

test("Windows relay preserves destination-specific colors for launcher and server logs", () => {
  const destinations = { stdout: { isTTY: true }, stderr: { isTTY: false } };
  const environment = managedChildEnvironment(
    {},
    { shutdownPipe: true, relayStdout: true, relayStderr: true },
    destinations,
  );
  assert.deepEqual(environment, {
    LCT_SHUTDOWN_PIPE: "1",
    LCT_RELAY_STDOUT_COLOR: "1",
    LCT_RELAY_STDERR_COLOR: "0",
  });
  const output = streams();
  const launcher = createConsoleLogger("Runtime", { ...output, environment });
  const server = createConsoleLogSink({ ...output, environment });
  launcher.info("구성 요소 종료 중");
  server({
    level: "info",
    event: "server_stopped",
    timestamp: new Date().toISOString(),
  });
  launcher.warn("정상 종료 제한 시간 초과");
  server({
    level: "error",
    event: "server_error",
    timestamp: new Date().toISOString(),
  });
  assert.equal(output.output.length, 2);
  assert.ok(
    output.output.every((line) => line.includes("\x1b[36mINFO \x1b[0m")),
  );
  assert.ok(output.errors.every((line) => !line.includes("\x1b")));
  environment.LOG_FORMAT = "json";
  launcher.info("구성 요소 종료 완료");
  server({
    level: "info",
    event: "server_stopped",
    timestamp: new Date().toISOString(),
  });
  assert.equal(JSON.parse(output.output[2]).module, "Runtime");
  assert.equal(JSON.parse(output.output[3]).module, "Server");
});

test("relayed color respects explicit settings and is not applied to captured tools", () => {
  const destinations = { stdout: { isTTY: true }, stderr: { isTTY: true } };
  for (const settings of [
    { NO_COLOR: "" },
    { CI: "1" },
    { TERM: "dumb" },
    { LOG_COLOR: "never" },
  ]) {
    const environment = managedChildEnvironment(
      settings,
      { relayStdout: true, relayStderr: true },
      destinations,
    );
    assert.equal(useColor({ isTTY: false }, environment, "stdout"), false);
    assert.equal(useColor({ isTTY: false }, environment, "stderr"), false);
  }
  const environment = managedChildEnvironment(
    { LOG_COLOR: "always" },
    { relayStdout: true, relayStderr: true },
    { stdout: { isTTY: false }, stderr: { isTTY: false } },
  );
  assert.equal(useColor({ isTTY: false }, environment, "stdout"), true);
  const captured = managedChildEnvironment(environment, {}, destinations);
  assert.equal(captured.LCT_RELAY_STDOUT_COLOR, undefined);
  assert.equal(captured.LCT_RELAY_STDERR_COLOR, undefined);
});
