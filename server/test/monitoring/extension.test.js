import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
const nativeRequire = createRequire(import.meta.url);
const extensionSource = readFileSync(
  new URL("../../../student-extension/src/extension.js", import.meta.url),
  "utf8",
);

// 실제 VS Code 대신 API 응답과 타이머를 모의 구현한다.
function runExtensionInContext(context, { mockAccessCode = true } = {}) {
  const originalRequire = context.require;
  const vscodeMock = originalRequire("vscode");
  vscodeMock.env ??= { machineId: "test-vscode-machine" };
  if (mockAccessCode && vscodeMock.window?.showInputBox) {
    const originalInput = vscodeMock.window.showInputBox;
    vscodeMock.window.showInputBox = (options) =>
      options.password
        ? Promise.resolve("test-lecture-code-2026")
        : originalInput(options);
  }
  runInNewContext(extensionSource, {
    Buffer,
    process,
    AbortController,
    ...context,
    require: (name) => {
      if (name === "node:perf_hooks") return nativeRequire(name);
      if (name === "./network/floatingSession")
        return { findFloating: async () => null };
      if (name === "./network/sessionPersistence")
        return nativeRequire(
          "../../../student-extension/src/network/sessionPersistence",
        );
      if (name === "./network/realtimeTiming")
        return nativeRequire(
          "../../../student-extension/src/network/realtimeTiming",
        );
      if (name === "./network/agentToolRunner")
        return nativeRequire(
          "../../../student-extension/src/network/agentToolRunner",
        );
      if (name === "node:timers/promises")
        return { setTimeout: async () => {} };
      if (name === "./network/httpClient")
        return {
          requestJson: async (url, options) => {
            const packet = options.body ? JSON.parse(options.body) : null;
            const response = await context.fetch(url, {
              ...options,
              headers: options.headers ?? {},
              ...(packet ? { body: JSON.stringify(packet.body) } : {}),
            });
            return {
              ...response,
              status: response.status ?? (response.ok ? 200 : 500),
              json: async () => {
                const data = await (response.json ?? (async () => ({})))();
                return url.endsWith("/connect") && response.ok
                  ? { runId: "test-run", sessionToken: "A".repeat(43), ...data }
                  : data;
              },
            };
          },
        };
      return originalRequire(
        name.startsWith("./capture/") ? name.replace("./capture/", "./") : name,
      );
    },
  });
}

test("disconnect waits for in-flight automatic registration during heartbeat reconnection", async () => {
  const commands = new Map();
  const inputs = ["01"];
  const actions = [];
  let timerCallback;
  let releaseRegistration;
  let notifyRegistration;
  const registrationStarted = new Promise((resolve) => {
    notifyRegistration = resolve;
  });
  let connected = false;
  const statusBars = [];
  const vscode = {
    StatusBarAlignment: { Left: 1 },
    window: {
      createStatusBarItem: () => {
        const bar = { show() {}, hide() {} };
        statusBars.push(bar);
        return bar;
      },
      showQuickPick: async () => "현장 수강생",
      showInputBox: async (options) =>
        options.title.includes("서버 연결") ? options.value : inputs.shift(),
      showInformationMessage() {},
      showErrorMessage() {},
      showWarningMessage() {},
    },
    workspace: {
      getConfiguration: () => ({ get: () => "http://127.0.0.1:3000" }),
    },
    commands: {
      registerCommand: (name, callback) => {
        commands.set(name, callback);
        return {};
      },
    },
  };
  const module = { exports: {} };
  runExtensionInContext({
    module,
    URL,
    AbortSignal,
    require: (name) => (name === "vscode" ? vscode : { randomUUID }),
    setTimeout: (callback) => {
      timerCallback = callback;
      return 1;
    },
    clearTimeout: () => {
      timerCallback = undefined;
    },
    fetch: async (url, options) => {
      if (url.endsWith("/api/health"))
        return {
          ok: true,
          json: async () => ({ ok: true, service: "lecture-control-tower" }),
        };
      const body = JSON.parse(options.body);
      const action = url.split("/").at(-1);
      actions.push(action);
      if (action === "heartbeat") {
        connected = false;
        return { ok: false, status: 404 };
      }
      if (action === "connect") {
        assert.equal(body.seatNumber, 1);
        assert.equal("studentName" in body, false);
        assert.equal(body.seatId, actions.length === 1 ? undefined : "seat-1");
        if (actions.filter((item) => item === "connect").length > 1) {
          notifyRegistration();
          await new Promise((resolve) => {
            releaseRegistration = resolve;
          });
        }
        connected = true;
      }
      if (action === "disconnect") connected = false;
      return {
        ok: true,
        json: async () => ({ ok: true, seatId: "seat-1", seatNumber: 1 }),
      };
    },
  });
  await module.exports.activate({ subscriptions: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inputs.length, 0);
  assert.match(statusBars[0].text, /1번/);
  assert.equal(statusBars[0].command, "lectureControl.disconnect");
  assert.equal(typeof timerCallback, "function");
  timerCallback();
  await new Promise((resolve) => setImmediate(resolve));
  timerCallback();
  await registrationStarted;
  const disconnectPromise = commands.get("lectureControl.disconnect")();
  assert.deepEqual(actions, ["connect", "heartbeat", "connect"]);
  releaseRegistration();
  await disconnectPromise;
  assert.deepEqual(actions, ["connect", "heartbeat", "connect", "disconnect"]);
  assert.equal(connected, false);
  assert.equal(timerCallback, undefined);
  assert.match(statusBars[0].text, /미접속/);
});

test("startup activation opens the seat prompt once and manual retry works after cancellation", async () => {
  const manifest = JSON.parse(
    readFileSync(
      new URL("../../../student-extension/package.json", import.meta.url),
      "utf8",
    ),
  );
  assert.ok(manifest.activationEvents.includes("onStartupFinished"));
  const commands = new Map();
  const prompts = [];
  const actions = [];
  const vscode = {
    StatusBarAlignment: { Left: 1 },
    window: {
      createStatusBarItem: () => ({ show() {}, hide() {} }),
      showQuickPick: async () => "현장 수강생",
      showInputBox: async (options) => {
        if (options.title.includes("서버 연결")) return options.value;
        prompts.push(options.prompt);
        return prompts.length === 1 ? undefined : "02";
      },
      showInformationMessage() {},
      showErrorMessage() {},
      showWarningMessage() {},
    },
    workspace: {
      getConfiguration: () => ({ get: () => "http://127.0.0.1:3000" }),
    },
    commands: {
      registerCommand: (name, callback) => {
        commands.set(name, callback);
        return {};
      },
    },
  };
  const module = { exports: {} };
  runExtensionInContext({
    module,
    URL,
    AbortSignal,
    require: (name) => (name === "vscode" ? vscode : { randomUUID }),
    setTimeout: () => 1,
    clearTimeout: () => {},
    fetch: async (url, options) => {
      if (url.endsWith("/api/health"))
        return {
          ok: true,
          json: async () => ({ ok: true, service: "lecture-control-tower" }),
        };
      actions.push(url.split("/").at(-1));
      if (actions.length === 1)
        assert.equal(JSON.parse(options.body).seatNumber, 2);
      return {
        ok: true,
        json: async () => ({ seatId: "seat-2", seatNumber: 2 }),
      };
    },
  });
  await module.exports.activate({ subscriptions: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prompts.length, 1);
  assert.deepEqual(actions, []);
  await commands.get("lectureControl.connect")();
  assert.equal(prompts.length, 2);
  assert.deepEqual(actions, ["connect"]);
  await module.exports.deactivate();
  assert.deepEqual(actions, ["connect", "suspend"]);
});

test("a deleted seat stops automatic reconnection and permits selecting a new seat", async () => {
  const commands = new Map();
  const statusBars = [];
  const actions = [];
  const warnings = [];
  let timerCallback;
  const vscode = {
    StatusBarAlignment: { Left: 1 },
    window: {
      createStatusBarItem: () => {
        const bar = { show() {}, hide() {} };
        statusBars.push(bar);
        return bar;
      },
      showQuickPick: async () => "현장 수강생",
      showInputBox: async (options) =>
        options.title.includes("서버 연결") ? options.value : "01",
      showInformationMessage() {},
      showErrorMessage() {},
      showWarningMessage: (message) => warnings.push(message),
    },
    workspace: {
      getConfiguration: () => ({ get: () => "http://127.0.0.1:3000" }),
    },
    commands: {
      registerCommand: (name, callback) => {
        commands.set(name, callback);
        return {};
      },
    },
  };
  const module = { exports: {} };
  runExtensionInContext({
    module,
    URL,
    AbortSignal,
    require: (name) => (name === "vscode" ? vscode : { randomUUID }),
    setTimeout: (callback) => {
      timerCallback = callback;
      return 1;
    },
    clearTimeout: () => {
      timerCallback = undefined;
    },
    fetch: async (url, options) => {
      if (url.endsWith("/api/health"))
        return {
          ok: true,
          json: async () => ({ ok: true, service: "lecture-control-tower" }),
        };
      const action = url.split("/").at(-1);
      actions.push(action);
      if (action === "heartbeat") return { ok: false, status: 404 };
      if (actions.length === 3) {
        assert.equal(JSON.parse(options.body).runId, "run-1");
        return { ok: false, status: 400 };
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          seatId: "seat-1",
          seatNumber: 1,
          runId: "run-1",
        }),
      };
    },
  });
  await module.exports.activate({ subscriptions: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof timerCallback, "function");
  timerCallback();
  await new Promise((resolve) => setImmediate(resolve));
  timerCallback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(actions, ["connect", "heartbeat", "connect", "disconnect"]);
  if (timerCallback) timerCallback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timerCallback, undefined);
  assert.equal(statusBars[0].command, "lectureControl.connect");
  assert.match(statusBars[0].text, /미접속/);
  assert.equal(warnings.length, 1);
  await commands.get("lectureControl.connect")();
  assert.equal(actions.at(-1), "connect");
  await module.exports.deactivate();
});

test("student status bar switches from request to cancel and back", async () => {
  const commands = new Map();
  const bars = [];
  const actions = [];
  const requestId = randomUUID();
  const vscode = {
    StatusBarAlignment: { Left: 1 },
    window: {
      createStatusBarItem: () => {
        const bar = { show() {}, hide() {} };
        bars.push(bar);
        return bar;
      },
      showQuickPick: async () => "현장 수강생",
      showInputBox: async (options) =>
        options.title.includes("서버 연결") ? options.value : "01",
      showInformationMessage() {},
      showErrorMessage() {},
      showWarningMessage() {},
    },
    workspace: {
      getConfiguration: () => ({ get: () => "http://127.0.0.1:3000" }),
    },
    commands: {
      registerCommand: (name, callback) => {
        commands.set(name, callback);
        return {};
      },
    },
  };
  const module = { exports: {} };
  runExtensionInContext({
    module,
    URL,
    AbortSignal,
    require: (name) => (name === "vscode" ? vscode : { randomUUID }),
    setTimeout: () => 1,
    clearTimeout() {},
    fetch: async (url, options) => {
      if (url.endsWith("/api/health"))
        return {
          ok: true,
          json: async () => ({ ok: true, service: "lecture-control-tower" }),
        };
      const action = url.split("/").at(-1);
      actions.push(action);
      if (action === "help-cancel")
        assert.equal(JSON.parse(options.body).id, requestId);
      return {
        ok: true,
        json: async () =>
          action === "help-request"
            ? { request: { id: requestId, status: "pending" } }
            : { seatId: "seat-1", seatNumber: 1 },
      };
    },
  });
  await module.exports.activate({ subscriptions: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bars[1].command, "lectureControl.requestHelp");
  await commands.get(bars[1].command)();
  assert.equal(bars[1].command, "lectureControl.cancelHelp");
  assert.match(bars[1].text, /취소/);
  await commands.get(bars[1].command)();
  assert.equal(bars[1].command, "lectureControl.requestHelp");
  assert.deepEqual(actions, ["connect", "help-request", "help-cancel"]);
});

test("single Ctrl+F5 launch uses the normal extension entrypoint without a fixed workspace", () => {
  const manifest = JSON.parse(
    readFileSync(
      new URL("../../../student-extension/package.json", import.meta.url),
      "utf8",
    ),
  );
  const launch = JSON.parse(
    readFileSync(
      new URL(
        "../../../student-extension/.vscode/launch.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal(manifest.version, "0.0.7");
  assert.equal(launch.inputs, undefined);
  assert.equal(manifest.main, "./src/extension.js");
  assert.equal(launch.configurations.length, 1);
  assert.equal(launch.configurations[0].preLaunchTask, undefined);
  assert.equal(launch.configurations[0].env, undefined);
  assert.equal(launch.configurations[0].type, "extensionHost");
  assert.equal(launch.configurations[0].request, "launch");
  assert.ok(
    launch.configurations[0].args.includes(
      "--extensionDevelopmentPath=${workspaceFolder}",
    ),
  );
  assert.ok(!launch.configurations[0].args.includes("--disable-extensions"));
  assert.deepEqual(launch.configurations[0].args, [
    "--extensionDevelopmentPath=${workspaceFolder}",
  ]);
  const notebook = JSON.parse(
    readFileSync(
      new URL(
        "../../../student-extension/test-workspace/notebook-test.ipynb",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal(notebook.metadata.kernelspec.name, "python3");
});

test("installed extension and development host share the configured address and connection lifecycle", async () => {
  const activationResults = [];
  for (const extensionMode of [1, 2]) {
    const module = { exports: {} };
    const registeredCommands = [];
    const prompts = [];
    const vscode = {
      ExtensionMode: { Production: 1, Development: 2 },
      StatusBarAlignment: { Left: 1 },
      workspace: {
        workspaceFolders: [{ uri: { fsPath: "/lab" } }],
        getConfiguration: () => ({ get: () => "https://lecture.example.test" }),
      },
      window: {
        createStatusBarItem: () => ({ show() {}, hide() {} }),
        showQuickPick: async () => {
          prompts.push("attendance");
          return undefined;
        },
        showInputBox: async () =>
          assert.fail("Server address must not be requested"),
        showErrorMessage: (message) => assert.fail(message),
      },
      commands: {
        registerCommand: (name) => {
          registeredCommands.push(name);
          return {};
        },
      },
    };
    runExtensionInContext({
      module,
      URL,
      AbortSignal,
      require: (name) => (name === "vscode" ? vscode : nativeRequire(name)),
      setTimeout: () => 1,
      clearTimeout() {},
      fetch: async () =>
        assert.fail("Cancelled connection must not send requests"),
    });
    await module.exports.activate({ extensionMode, subscriptions: [] });
    await new Promise((resolve) => setImmediate(resolve));
    await module.exports.deactivate();
    activationResults.push({ registeredCommands, prompts });
  }
  assert.deepEqual(activationResults[0], activationResults[1]);
  assert.deepEqual(activationResults[0].prompts, ["attendance"]);
});

// 빈 개발 호스트는 폴더 선택 전에 자동 연결을 시작하지 않는다.
test("empty development host waits for folder selection while manual connect remains available", async () => {
  const module = { exports: {} };
  const commands = new Map();
  let attendancePrompts = 0;
  const vscode = {
    ExtensionMode: { Production: 1, Development: 2 },
    StatusBarAlignment: { Left: 1 },
    workspace: {
      workspaceFolders: undefined,
      getConfiguration: () => ({ get: () => "http://127.0.0.1:3000" }),
    },
    window: {
      createStatusBarItem: () => ({ show() {}, hide() {} }),
      showQuickPick: async () => {
        attendancePrompts++;
        return undefined;
      },
      showInputBox: async () =>
        assert.fail("Server address must not be requested"),
      showErrorMessage: (message) => assert.fail(message),
    },
    commands: {
      registerCommand: (name, handler) => {
        commands.set(name, handler);
        return {};
      },
    },
  };
  runExtensionInContext({
    module,
    URL,
    AbortSignal,
    require: (name) => (name === "vscode" ? vscode : nativeRequire(name)),
    setTimeout: () => 1,
    clearTimeout() {},
    fetch: async () => assert.fail("No requests before consent"),
  });
  module.exports.activate({ extensionMode: 2, subscriptions: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attendancePrompts, 0);
  await commands.get("lectureControl.connect")();
  assert.equal(attendancePrompts, 1);
  await module.exports.deactivate();
});

test("a conflicting seat can be corrected without repeating address or access code entry", async () => {
  const prompts = [];
  const registrations = [];
  const warnings = [];
  const seatInputs = ["01", "03"];
  const commands = new Map();
  const vscode = {
    StatusBarAlignment: { Left: 1 },
    window: {
      createStatusBarItem: () => ({ show() {}, hide() {} }),
      showQuickPick: async () => {
        prompts.push("attendance");
        return "현장 수강생";
      },
      showInputBox: async (options) => {
        if (options.password) {
          prompts.push("code");
          return "test-lecture-code-2026";
        }
        if (options.title.includes("서버 연결")) {
          prompts.push("address");
          return options.value;
        }
        prompts.push("seat");
        return seatInputs.shift();
      },
      showInformationMessage() {},
      showErrorMessage() {},
      showWarningMessage(message) {
        warnings.push(message);
      },
    },
    workspace: {
      getConfiguration: () => ({ get: () => "http://127.0.0.1:3000" }),
    },
    commands: {
      registerCommand: (name, callback) => {
        commands.set(name, callback);
        return {};
      },
    },
  };
  const module = { exports: {} };
  runExtensionInContext(
    {
      module,
      URL,
      AbortSignal,
      require: (name) => (name === "vscode" ? vscode : { randomUUID }),
      setTimeout: () => 1,
      clearTimeout: () => {},
      fetch: async (url, options) => {
        if (url.endsWith("/api/health"))
          return {
            ok: true,
            json: async () => ({ ok: true, service: "lecture-control-tower" }),
          };
        if (url.endsWith("/connect")) {
          const { seatNumber } = JSON.parse(options.body);
          registrations.push(seatNumber);
          if (seatNumber === 1)
            return {
              ok: false,
              status: 409,
              json: async () => ({ error: "Seat already connected" }),
            };
          return {
            ok: true,
            json: async () => ({ seatId: "seat-3", seatNumber: 3 }),
          };
        }
        return { ok: true };
      },
    },
    { mockAccessCode: false },
  );
  await module.exports.activate({ subscriptions: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(registrations, [1, 3]);
  assert.deepEqual(prompts, ["attendance", "seat", "code", "seat"]);
  assert.equal(warnings.length, 1);
  await module.exports.deactivate();
});
