const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const {
  POLICY_VARIABLE,
  isPowerShellTerminal,
  recoveryCommand,
  installedIntegrationScript,
  createPowerShellIntegration,
} = require("../../src/capture/powerShellIntegration");

function createHarness({
  platform = "win32",
  trusted = true,
  collectionAvailable = true,
  recoveryOptions = {},
  canRecover = () => true,
} = {}) {
  let shellIntegrationEnabled = true;
  const mutations = new Map([["UNRELATED_VARIABLE", { value: "keep" }]]);
  const logs = [];
  const notifications = [];
  const clipboard = [];
  const collection = {
    persistent: true,
    replace(variable, value, options) {
      mutations.set(variable, { value, options });
    },
    delete(variable) {
      mutations.delete(variable);
    },
  };
  const terminals = [];
  const vscode = {
    env: {
      appRoot: "C:\\Program Files\\VS Code\\resources\\app",
      clipboard: {
        async writeText(command) {
          clipboard.push(command);
        },
      },
    },
    workspace: {
      isTrusted: trusted,
      getConfiguration: () => ({
        get: (key) => {
          assert.equal(key, "shellIntegration.enabled");
          return shellIntegrationEnabled;
        },
      }),
    },
    window: {
      terminals,
      createTerminal() {
        assert.fail("LCT must not create its own terminal");
      },
      showInformationMessage(message, action) {
        notifications.push({ message, action });
        return action && recoveryOptions.choose?.(action);
      },
      showWarningMessage(message) {
        notifications.push({ message });
      },
    },
  };
  const integration = createPowerShellIntegration({
    vscode,
    collection: collectionAvailable ? collection : undefined,
    platform,
    checkDelayMs: 10,
    logger: (level, event) => logs.push([level, event]),
    canRecover,
    findIntegrationScript: () =>
      recoveryOptions.script === undefined
        ? "C:\\Program Files\\VS Code\\shellIntegration.ps1"
        : recoveryOptions.script,
  });
  function createTerminal({ integrated = false, inheritedPolicy } = {}) {
    // Restricted 사용자 정책은 그대로 두고, 새 프로세스가 받을 환경만 모의한다.
    const processPolicy =
      inheritedPolicy ?? mutations.get(POLICY_VARIABLE)?.value ?? "Restricted";
    const terminal = {
      name: "PowerShell",
      processPolicy,
      ...(integrated || processPolicy === "RemoteSigned"
        ? { shellIntegration: {} }
        : {}),
      dispose() {
        assert.fail("An existing terminal must not be terminated");
      },
      sendText() {
        assert.fail("An existing terminal must not receive injected commands");
      },
      show() {
        terminal.revealed = true;
      },
    };
    terminals.push(terminal);
    integration.checkTerminal(terminal);
    return terminal;
  }
  function removeTerminal(terminal) {
    terminals.splice(terminals.indexOf(terminal), 1);
    integration.cancelCheck(terminal);
  }
  return {
    collection,
    mutations,
    logs,
    notifications,
    clipboard,
    vscode,
    integration,
    createTerminal,
    removeTerminal,
    setShellIntegration: (enabled) => {
      shellIntegrationEnabled = enabled;
    },
  };
}

test("detects PowerShell profiles without treating other shells as PowerShell", () => {
  assert.equal(isPowerShellTerminal({ name: "pwsh" }), true);
  assert.equal(
    isPowerShellTerminal({
      name: "Terminal",
      creationOptions: {
        shellPath:
          "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      },
    }),
    true,
  );
  assert.equal(isPowerShellTerminal({ name: "Git Bash" }), false);
});

test("Restricted process model: consent applies to new terminals, including deletion and recreation", () => {
  const harness = createHarness();
  const { integration, collection, mutations, createTerminal, removeTerminal } =
    harness;
  const existing = createTerminal();
  assert.equal(existing.processPolicy, "Restricted");
  assert.equal(collection.persistent, false);
  integration.sync(false);
  assert.equal(mutations.has(POLICY_VARIABLE), false);

  integration.sync(true);
  assert.deepEqual(mutations.get(POLICY_VARIABLE), {
    value: "RemoteSigned",
    options: { applyAtProcessCreation: true, applyAtShellIntegration: false },
  });
  assert.equal(existing.processPolicy, "Restricted");
  const first = createTerminal();
  assert.equal(first.processPolicy, "RemoteSigned");
  assert.ok(first.shellIntegration);
  removeTerminal(first);
  const replacement = createTerminal();
  const additional = createTerminal();
  for (const terminal of [replacement, additional]) {
    assert.equal(terminal.processPolicy, "RemoteSigned");
    assert.ok(terminal.shellIntegration);
  }
  integration.sync(false);
  assert.equal(mutations.has(POLICY_VARIABLE), false);
  assert.equal(mutations.get("UNRELATED_VARIABLE").value, "keep");
  assert.equal(replacement.processPolicy, "RemoteSigned");
  assert.equal(createTerminal().processPolicy, "Restricted");
  integration.sync(true);
  assert.equal(createTerminal().processPolicy, "RemoteSigned");
  integration.dispose();
  assert.equal(mutations.has(POLICY_VARIABLE), false);
});

test("untrusted workspace and non-Windows hosts do not register policy", () => {
  for (const options of [{ trusted: false }, { platform: "linux" }]) {
    const { integration, mutations } = createHarness(options);
    integration.sync(true);
    assert.equal(mutations.has(POLICY_VARIABLE), false);
    integration.dispose();
  }
});

test("shell integration disabled is reported in logs, not a modal; re-enable registers policy", () => {
  const harness = createHarness();
  harness.setShellIntegration(false);
  harness.integration.sync(true);
  harness.integration.sync(true);
  assert.equal(harness.mutations.has(POLICY_VARIABLE), false);
  assert.deepEqual(harness.logs, [
    ["warn", "powershell_shell_integration_disabled"],
  ]);
  harness.setShellIntegration(true);
  harness.integration.sync(true);
  assert.equal(harness.mutations.has(POLICY_VARIABLE), true);
  harness.setShellIntegration(false);
  harness.integration.sync(true);
  assert.equal(harness.mutations.has(POLICY_VARIABLE), false);
  harness.integration.dispose();
});

test("missing shell integration is logged once, but closed terminals are ignored", async () => {
  const harness = createHarness();
  const existing = harness.createTerminal();
  const closed = harness.createTerminal();
  const integrated = harness.createTerminal();
  integrated.shellIntegration = {};
  harness.integration.sync(true);
  harness.removeTerminal(closed);
  await delay(40);
  assert.deepEqual(harness.logs, [
    ["warn", "powershell_shell_integration_unavailable"],
  ]);
  harness.integration.checkTerminal(existing);
  await delay(30);
  assert.equal(harness.logs.length, 1);
  harness.integration.dispose();
});

test("collection unavailable or registration failure is handled without creating terminals", () => {
  const unavailable = createHarness({ collectionAvailable: false });
  unavailable.integration.sync(true);
  assert.deepEqual(unavailable.logs, [
    ["warn", "powershell_environment_api_unavailable"],
  ]);
  const failed = createHarness();
  failed.collection.replace = () => {
    throw Error("API error");
  };
  failed.integration.sync(true);
  assert.equal(failed.mutations.has(POLICY_VARIABLE), false);
  assert.deepEqual(failed.logs, [
    ["warn", "powershell_environment_registration_failed"],
  ]);
  failed.integration.dispose();
});

test("native late shell integration recovery cancels checks and allows monitoring again", async () => {
  const harness = createHarness();
  const existing = harness.createTerminal();
  harness.integration.sync(true);
  await delay(30);
  assert.deepEqual(harness.logs, [
    ["warn", "powershell_shell_integration_unavailable"],
  ]);
  existing.shellIntegration = {};
  harness.integration.shellIntegrationChanged(existing);
  assert.deepEqual(harness.logs.at(-1), [
    "info",
    "powershell_shell_integration_recovered",
  ]);
  delete existing.shellIntegration;
  harness.integration.shellIntegrationChanged(existing);
  existing.shellIntegration = {};
  harness.integration.shellIntegrationChanged(existing);
  await delay(30);
  assert.equal(harness.logs.length, 2);
  harness.integration.dispose();
});

test("preexisting Restricted terminal and first-terminal environment race receive an in-place recovery option", async () => {
  const harness = createHarness({
    recoveryOptions: { choose: (action) => action },
  });
  const existing = harness.createTerminal();
  harness.integration.sync(true);

  // 환경 컬렉션 변경이 렌더러에 전파되기 전에 시작된 첫 PowerShell을 재현한다.
  const first = harness.createTerminal({ inheritedPolicy: "Restricted" });
  assert.equal(existing.processPolicy, "Restricted");
  assert.equal(first.processPolicy, "Restricted");
  await delay(40);
  assert.equal(harness.notifications.filter(({ action }) => action).length, 1);
  assert.equal(harness.clipboard.length, 1);
  assert.equal(existing.revealed, true);
  assert.match(
    harness.clipboard[0],
    /Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned/,
  );
  assert.match(
    harness.clipboard[0],
    /finally \{ Set-ExecutionPolicy -Scope Process/,
  );
  assert.match(harness.clipboard[0], /shellIntegration\.ps1/);

  // 학생이 복구 명령을 실행해 VS Code 셸 통합 이벤트가 발생한 경우의 상태 복구.
  existing.shellIntegration = {};
  harness.integration.shellIntegrationChanged(existing);
  assert.equal(await harness.integration.copyRecoveryCommand(first), true);
  first.shellIntegration = {};
  harness.integration.shellIntegrationChanged(first);
  assert.equal(await harness.integration.copyRecoveryCommand(first), false);
  assert.equal(
    harness.logs.filter(
      ([, event]) => event === "powershell_shell_integration_recovered",
    ).length,
    2,
  );
  assert.ok(harness.createTerminal().shellIntegration);
  harness.integration.dispose();
});

test("a delayed recovery choice after consent is revoked cannot copy or run anything", async () => {
  let choose;
  const harness = createHarness({
    recoveryOptions: {
      choose: () =>
        new Promise((resolve) => {
          choose = resolve;
        }),
    },
  });
  const existing = harness.createTerminal();
  harness.integration.sync(true);
  await delay(40);
  assert.equal(typeof choose, "function");
  harness.integration.sync(false);
  choose("복구 명령 복사");
  await delay(5);
  assert.deepEqual(harness.clipboard, []);
  assert.equal(await harness.integration.copyRecoveryCommand(existing), false);
  assert.equal(harness.mutations.has(POLICY_VARIABLE), false);
  harness.integration.dispose();
});

test("recovery is guarded by workspace eligibility and local Windows shell", async () => {
  let allowed = true;
  const harness = createHarness({ canRecover: () => allowed });
  const terminal = harness.createTerminal();
  harness.integration.sync(true);
  allowed = false;
  assert.equal(await harness.integration.copyRecoveryCommand(terminal), false);
  allowed = true;
  harness.vscode.env.remoteName = "ssh-remote";
  assert.equal(await harness.integration.copyRecoveryCommand(terminal), false);
  assert.equal(harness.clipboard.length, 0);
  harness.integration.dispose();
});

test("manual recovery respects group policy, restores the process policy and quotes installed paths", () => {
  const command = recoveryCommand("C:\\O'Brien\\shellIntegration.ps1");
  assert.match(command, /MachinePolicy/);
  assert.match(command, /UserPolicy/);
  assert.match(command, /Get-ExecutionPolicy -Scope Process/);
  assert.match(command, /finally/);
  assert.match(command, /O''Brien/);
  assert.doesNotMatch(
    command,
    /(?:Set-ExecutionPolicy -Scope (?:CurrentUser|LocalMachine)|Bypass|Unrestricted)/,
  );
  assert.equal(installedIntegrationScript(null), null);
  assert.equal(installedIntegrationScript("missing-lct-test-directory"), null);
});

test("missing installed script gives a native relaunch fallback without copying a command", async () => {
  const harness = createHarness({ recoveryOptions: { script: null } });
  const terminal = harness.createTerminal();
  harness.integration.sync(true);
  assert.equal(await harness.integration.copyRecoveryCommand(terminal), false);
  assert.equal(harness.clipboard.length, 0);
  assert.match(
    harness.notifications.at(-1).message,
    /Relaunch Active Terminal/,
  );
  harness.integration.dispose();
});

test("preexisting idle Restricted PowerShell terminal auto-recovers in place without recreating terminal", async () => {
  const sent = [];
  const logs = [];
  const mutations = new Map();
  const terminals = [];
  const collection = {
    persistent: true,
    replace(variable, value, options) {
      mutations.set(variable, { value, options });
    },
    delete(variable) {
      mutations.delete(variable);
    },
  };
  const vscode = {
    env: { appRoot: "C:\\Program Files\\VS Code\\resources\\app" },
    workspace: {
      isTrusted: true,
      getConfiguration: () => ({ get: () => true }),
    },
    window: {
      terminals,
      createTerminal() {
        assert.fail("Must not create a new terminal");
      },
      showInformationMessage() {
        assert.fail("Should not prompt manual copy when auto-recovery succeeds");
      },
    },
  };
  const existing = {
    name: "PowerShell",
    processId: Promise.resolve(1234),
    dispose() {
      assert.fail("Must not terminate preexisting terminal");
    },
    sendText(text, addNewLine) {
      sent.push({ text, addNewLine });
      // PowerShell이 shellIntegration.ps1을 로드한 직후 셸 통합 이벤트를 발생시키는 동작을 모의한다.
      queueMicrotask(() => {
        existing.shellIntegration = {};
        integration.shellIntegrationChanged(existing);
      });
    },
  };
  terminals.push(existing);

  const integration = createPowerShellIntegration({
    vscode,
    collection,
    platform: "win32",
    checkDelayMs: 20,
    existingCheckDelayMs: 5,
    verifyDelayMs: 30,
    logger: (level, event) => logs.push([level, event]),
    findIntegrationScript: () => "C:\\Program Files\\VS Code\\shellIntegration.ps1",
    isTerminalIdle: async () => true,
  });

  integration.sync(true);
  await delay(50);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].addNewLine, true);
  assert.match(
    sent[0].text,
    /Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned/,
  );
  assert.match(sent[0].text, /finally \{ Set-ExecutionPolicy -Scope Process/);
  assert.ok(existing.shellIntegration);
  assert.deepEqual(logs, [
    ["info", "powershell_shell_integration_auto_recovery_sent"],
    ["info", "powershell_shell_integration_recovered"],
  ]);
  integration.dispose();
});

test("busy preexisting PowerShell terminal defers auto-recovery until child process finishes", async () => {
  const sent = [];
  const logs = [];
  const terminals = [];
  let idle = false;
  const collection = {
    persistent: true,
    replace() {},
    delete() {},
  };
  const vscode = {
    env: { appRoot: "C:\\Program Files\\VS Code\\resources\\app" },
    workspace: {
      isTrusted: true,
      getConfiguration: () => ({ get: () => true }),
    },
    window: {
      terminals,
      showInformationMessage() {},
    },
  };
  const existing = {
    name: "PowerShell",
    processId: Promise.resolve(2345),
    sendText(text, addNewLine) {
      sent.push({ text, addNewLine });
      queueMicrotask(() => {
        existing.shellIntegration = {};
        integration.shellIntegrationChanged(existing);
      });
    },
  };
  terminals.push(existing);

  const integration = createPowerShellIntegration({
    vscode,
    collection,
    platform: "win32",
    checkDelayMs: 10,
    existingCheckDelayMs: 5,
    busyRetryDelayMs: 15,
    maxBusyRetries: 3,
    verifyDelayMs: 30,
    logger: (level, event) => logs.push([level, event]),
    findIntegrationScript: () => "C:\\Program Files\\VS Code\\shellIntegration.ps1",
    isTerminalIdle: async () => idle,
  });

  integration.sync(true);
  await delay(12);
  assert.equal(sent.length, 0, "실행 중인 프로그램이 있을 때는 명령을 주입하지 않는다");
  idle = true;
  await delay(40);
  assert.equal(sent.length, 1);
  assert.ok(existing.shellIntegration);
  assert.deepEqual(logs, [
    ["info", "powershell_shell_integration_auto_recovery_sent"],
    ["info", "powershell_shell_integration_recovered"],
  ]);
  integration.dispose();
});

test("revoking consent during async idle check cancels auto-recovery and failed auto-recovery falls back once", async () => {
  const sent = [];
  const logs = [];
  const notifications = [];
  const terminals = [];
  let resolveIdle;
  const collection = {
    persistent: true,
    replace() {},
    delete() {},
  };
  const vscode = {
    env: { appRoot: "C:\\Program Files\\VS Code\\resources\\app" },
    workspace: {
      isTrusted: true,
      getConfiguration: () => ({ get: () => true }),
    },
    window: {
      terminals,
      showInformationMessage(message, action) {
        notifications.push({ message, action });
      },
    },
  };
  const existing = {
    name: "PowerShell",
    sendText(text) {
      sent.push(text);
    },
  };
  terminals.push(existing);

  const integration = createPowerShellIntegration({
    vscode,
    collection,
    platform: "win32",
    checkDelayMs: 10,
    existingCheckDelayMs: 5,
    verifyDelayMs: 15,
    logger: (level, event) => logs.push([level, event]),
    findIntegrationScript: () => "C:\\Program Files\\VS Code\\shellIntegration.ps1",
    isTerminalIdle: () =>
      new Promise((resolve) => {
        resolveIdle = resolve;
      }),
  });

  integration.sync(true);
  await delay(12);
  integration.sync(false);
  resolveIdle(true);
  await delay(20);
  assert.equal(sent.length, 0, "동의 철회 후에는 자동 복구 명령을 전송하지 않는다");

  // 그룹 정책 등으로 자동 복구 후에도 셸 통합이 활성화되지 않으면 수동 복구 안내로 폴백하고 재주입하지 않는다.
  integration.sync(true);
  await delay(12);
  resolveIdle(true);
  await delay(35);
  assert.equal(sent.length, 1);
  assert.equal(notifications.length, 1);
  assert.deepEqual(logs, [
    ["info", "powershell_shell_integration_auto_recovery_sent"],
    ["warn", "powershell_shell_integration_unavailable"],
  ]);
  integration.dispose();
});

test("recoveryCommand relaxes both Restricted and AllSigned process execution policies safely", () => {
  const command = recoveryCommand("C:\\Program Files\\VS Code\\shellIntegration.ps1");
  assert.match(command, /Restricted/);
  assert.match(command, /AllSigned/);
  assert.match(command, /Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned/);
});
