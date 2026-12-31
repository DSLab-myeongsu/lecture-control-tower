const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const {
  POLICY_VARIABLE,
  isPowerShellTerminal,
  inspectTerminalPolicy,
  replacementOptions,
  installedIntegrationScript,
  createPowerShellIntegration,
} = require("../../src/capture/powerShellIntegration");

const INTEGRATED_CWD = { scheme: "file", fsPath: "C:\\lab", path: "/C:/lab" };

function createHarness({
  platform = "win32",
  trusted = true,
  collectionAvailable = true,
  canRecover = () => true,
} = {}) {
  let shellIntegrationEnabled = true;
  const mutations = new Map([["UNRELATED_VARIABLE", { value: "keep" }]]);
  const logs = [];
  const notifications = [];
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
    inspectPolicy: null,
    checkDelayMs: 10,
    existingCheckDelayMs: 10,
    logger: (level, event) => logs.push([level, event]),
    canRecover,
  });
  function createTerminal({ integrated = false, inheritedPolicy } = {}) {
    // Restricted 사용자 정책은 그대로 두고, 새 프로세스가 받을 환경만 모의한다.
    const processPolicy =
      inheritedPolicy ?? mutations.get(POLICY_VARIABLE)?.value ?? "Restricted";
    const terminal = {
      name: "PowerShell",
      processPolicy,
      ...(integrated || processPolicy === "RemoteSigned"
        ? { shellIntegration: { cwd: INTEGRATED_CWD } }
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

test("sync never modifies default process policies, including newly opened terminals", () => {
  const harness = createHarness();
  const { integration, collection, mutations, createTerminal } = harness;
  const existing = createTerminal();
  assert.equal(existing.processPolicy, "Restricted");
  assert.equal(collection.persistent, false);
  integration.sync(true);
  assert.equal(mutations.has(POLICY_VARIABLE), false);
  for (const policy of ["Restricted", "AllSigned", "RemoteSigned", "Unrestricted", "Bypass"]) {
    assert.equal(createTerminal({ inheritedPolicy: policy }).processPolicy, policy);
  }
  assert.equal(createTerminal().processPolicy, "Restricted");
  integration.sync(false);
  assert.equal(mutations.has(POLICY_VARIABLE), false);
  assert.equal(mutations.get("UNRELATED_VARIABLE").value, "keep");
  integration.dispose();
});

test("untrusted workspace and non-Windows hosts do not register policy", () => {
  for (const options of [{ trusted: false }, { platform: "linux" }]) {
    const { integration, mutations } = createHarness(options);
    integration.sync(true);
    assert.equal(mutations.has(POLICY_VARIABLE), false);
    integration.dispose();
  }
});

test("shell integration disabled is reported in logs and re-enable does not register blanket policy", () => {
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
  assert.equal(harness.mutations.has(POLICY_VARIABLE), false);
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
  integrated.shellIntegration = { cwd: INTEGRATED_CWD };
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

test("collection unavailable does not prevent checking terminals; legacy mutation is removed on initialization", async () => {
  const unavailable = createHarness({ collectionAvailable: false });
  unavailable.createTerminal();
  unavailable.integration.sync(true);
  await delay(40);
  assert.deepEqual(unavailable.logs, [["warn", "powershell_shell_integration_unavailable"]]);
  unavailable.integration.dispose();
  const harness = createHarness();
  harness.collection.replace = () => assert.fail("blanket policy must not be registered");
  harness.integration.sync(true);
  assert.equal(harness.mutations.has(POLICY_VARIABLE), false);
  harness.integration.dispose();
});

test("native late shell integration recovery cancels checks and allows monitoring again", async () => {
  const harness = createHarness();
  const existing = harness.createTerminal();
  harness.integration.sync(true);
  await delay(30);
  assert.deepEqual(harness.logs, [
    ["warn", "powershell_shell_integration_unavailable"],
  ]);
  existing.shellIntegration = { cwd: INTEGRATED_CWD };
  harness.integration.shellIntegrationChanged(existing);
  assert.deepEqual(harness.logs.at(-1), [
    "info",
    "powershell_shell_integration_recovered",
  ]);
  delete existing.shellIntegration;
  harness.integration.shellIntegrationChanged(existing);
  existing.shellIntegration = { cwd: INTEGRATED_CWD };
  harness.integration.shellIntegrationChanged(existing);
  await delay(30);
  assert.equal(harness.logs.length, 2);
  harness.integration.dispose();
});

test("failed automatic integration is logged for each terminal without manual recovery notifications", async (t) => {
  const harness = createHarness();
  t.after(() => harness.integration.dispose());
  harness.createTerminal();
  harness.integration.sync(true);
  harness.createTerminal();
  await delay(40);
  assert.deepEqual(harness.notifications, []);
  assert.equal(harness.logs.filter(([, event]) =>
    event === "powershell_shell_integration_unavailable").length, 2);
});

test("installed integration script lookup rejects missing paths", () => {
  assert.equal(installedIntegrationScript(null), null);
  assert.equal(installedIntegrationScript("missing-lct-test-directory"), null);
});

const POWERSHELL_PATH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";

test("policy inspection uses the terminal PID and its real PowerShell executable", async () => {
  const calls = [];
  const terminal = {
    processId: Promise.resolve(123),
    creationOptions: {
      shellArgs: ["-NoLogo", "-ExecutionPolicy", "Restricted"],
    },
  };
  const policy = await inspectTerminalPolicy(terminal, {
    environment: { SystemRoot: "C:\\Windows" },
    async run(executable, args, options) {
      calls.push({ executable, args, options });
      return {
        stdout:
          calls.length === 1
            ? JSON.stringify({ shellPath: POWERSHELL_PATH, launchPolicy: "Restricted", customStartup: false })
            : "Restricted\r\nUndefined\r\nUndefined\r\n",
      };
    },
  });
  assert.match(calls[0].args.at(-1), /ProcessId = 123/);
  assert.equal(calls[1].executable, POWERSHELL_PATH);
  assert.ok(calls[1].args.includes("Restricted"));
  assert.deepEqual(policy, {
    shellPath: POWERSHELL_PATH,
    effectivePolicy: "Restricted",
    groupPolicy: "Undefined",
  });
  const notPowerShell = await inspectTerminalPolicy(terminal, {
    async run() {
      return { stdout: JSON.stringify({shellPath: "C:\\Windows\\System32\\cmd.exe", launchPolicy: ""}) };
    },
  });
  assert.equal(notPowerShell.shellPath, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(notPowerShell.effectivePolicy, undefined);
});

test("recreation preserves available launch settings and explicitly overrides process policy only", () => {
  const options = replacementOptions(
    {
      name: "실습",
      creationOptions: {
        cwd: "C:\\lab",
        shellArgs: ["-NoLogo", "-ExecutionPolicy", "Restricted"],
        env: { Path: "keep", psexecutionpolicypreference: "Restricted" },
      },
    },
    POWERSHELL_PATH,
  );
  assert.equal(options.name, "실습");
  assert.equal(options.shellPath, POWERSHELL_PATH);
  assert.equal(options.cwd, "C:\\lab");
  assert.deepEqual(options.shellArgs, [
    "-NoLogo",
    "-ExecutionPolicy",
    "RemoteSigned",
  ]);
  assert.deepEqual(options.env, {
    Path: "keep",
    [POLICY_VARIABLE]: "RemoteSigned",
  });
});

function recreationHarness({
  inspectPolicy,
  trusted = true,
  remoteName,
  platform = "win32",
  failCreation = false,
  isTerminalIdle = async () => true,
  integrationOverrides = {},
} = {}) {
  const terminals = [];
  const created = [];
  const notifications = [];
  const logs = [];
  const environment = new Map();
  const vscode = {
    env: { remoteName },
    workspace: {
      isTrusted: trusted,
      getConfiguration: () => ({ get: () => true }),
    },
    window: {
      terminals,
      showInformationMessage(...args) {
        notifications.push(args);
      },
      createTerminal(options) {
        if (failCreation) throw Error("terminal unavailable");
        const replacement = addTerminal({
          name: options.name,
          creationOptions: options,
          policy: "RemoteSigned",
        });
        created.push(replacement);
        return replacement;
      },
    },
  };
  const integration = createPowerShellIntegration({
    vscode,
    platform,
    collection: {
      replace: (key, value) => environment.set(key, value),
      delete: (key) => environment.delete(key),
    },
    existingCheckDelayMs: 2,
    checkDelayMs: 5,
    replacementVerifyDelayMs: 150,
    isTerminalIdle,
    inspectPolicy:
      inspectPolicy ??
      (async (terminal) => ({
        shellPath: terminal.actualShell ?? POWERSHELL_PATH,
        effectivePolicy: terminal.policy,
        groupPolicy: terminal.groupPolicy ?? "Undefined",
      })),
    findIntegrationScript: () => null,
    logger: (level, event) => logs.push([level, event]),
    ...integrationOverrides,
  });
  function addTerminal(properties = {}) {
    const terminal = {
      name: "PowerShell",
      policy: "Restricted",
      state: { isInteractedWith: false },
      ...properties,
      dispose() {
        terminal.disposed = true;
        const index = terminals.indexOf(terminal);
        if (index >= 0) terminals.splice(index, 1);
        integration.cancelCheck(terminal);
      },
      show() {
        terminal.wasShown = true;
      },
      sendText() {
        assert.fail("재생성 대상에 명령을 주입하면 안 된다");
      },
    };
    terminals.push(terminal);
    integration.checkTerminal(terminal);
    return terminal;
  }
  function integrate(terminal) {
    terminal.shellIntegration = { cwd: INTEGRATED_CWD };
    integration.shellIntegrationChanged(terminal);
  }
  return {
    vscode,
    created,
    terminals,
    notifications,
    logs,
    environment,
    integration,
    addTerminal,
    integrate,
  };
}

test("only existing Restricted PowerShell terminals are recreated without additional confirmation", async () => {
  const h = recreationHarness();
  const first = h.addTerminal({ name: "PowerShell" });
  const renamed = h.addTerminal({ name: "실습 터미널" });
  const cmd = h.addTerminal({
    name: "Command Prompt",
    actualShell: "C:\\Windows\\System32\\cmd.exe",
  });
  const misleading = h.addTerminal({
    name: "PowerShell",
    actualShell: "C:\\Windows\\System32\\cmd.exe",
  });
  const normal = h.addTerminal({
    policy: "RemoteSigned",
    shellIntegration: { cwd: INTEGRATED_CWD },
  });
  const integrated = h.addTerminal({
    shellIntegration: { cwd: INTEGRATED_CWD },
  });
  const custom = h.addTerminal({ creationOptions: { pty: {} } });
  const blocked = h.addTerminal({ groupPolicy: "Restricted" });
  h.vscode.window.activeTerminal = first;
  h.integration.sync(true);
  h.integration.sync(true);
  const newTerminal = h.addTerminal({
    policy: "RemoteSigned",
    shellIntegration: { cwd: INTEGRATED_CWD },
  });
  await delay(20);
  assert.equal(h.created.length, 2);
  assert.equal(
    first.disposed,
    undefined,
    "새 터미널의 셸 통합 확인 전에는 원본을 종료하지 않는다",
  );
  for (const replacement of h.created) {
    assert.equal(
      replacement.creationOptions.env[POLICY_VARIABLE],
      "RemoteSigned",
    );
    h.integrate(replacement);
  }
  await delay(5);
  assert.equal(first.disposed, true);
  assert.equal(renamed.disposed, true);
  assert.equal(h.created[0].wasShown, true);
  for (const untouched of [
    cmd,
    misleading,
    normal,
    integrated,
    custom,
    blocked,
    newTerminal,
  ])
    assert.equal(untouched.disposed, undefined);
  assert.equal(h.notifications.length, 0);
  assert.equal(
    h.logs.filter(([, event]) => event === "powershell_terminal_recreated")
      .length,
    2,
  );
  assert.ok(
    h.logs.some(([, event]) => event === "powershell_group_policy_restricted"),
  );
  h.integration.sync(true);
  await delay(20);
  assert.equal(h.created.length, 2);
  h.integration.dispose();
});

test("failed replacement startup preserves the original and never loops", async () => {
  const h = recreationHarness();
  const original = h.addTerminal();
  h.integration.sync(true);
  await delay(220);
  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].disposed, true);
  assert.equal(original.disposed, undefined);
  assert.deepEqual(h.notifications, []);
  assert.ok(
    h.logs.some(
      ([, event]) => event === "powershell_terminal_recreation_unverified",
    ),
  );
  h.integration.checkTerminal(original, { existing: true });
  await delay(15);
  assert.equal(h.created.length, 1);
  h.integration.dispose();
});

test("creation API failure and disconnect during pending checks preserve original terminal", async () => {
  const failed = recreationHarness({ failCreation: true });
  const original = failed.addTerminal();
  failed.integration.sync(true);
  await delay(20);
  assert.equal(original.disposed, undefined);
  assert.ok(
    failed.logs.some(
      ([, event]) => event === "powershell_terminal_recreation_failed",
    ),
  );
  failed.integration.dispose();

  let resolvePolicy;
  const pending = recreationHarness({
    inspectPolicy: () =>
      new Promise((resolve) => {
        resolvePolicy = resolve;
      }),
  });
  const pendingOriginal = pending.addTerminal();
  pending.integration.sync(true);
  await delay(10);
  pending.integration.sync(false);
  resolvePolicy({
    shellPath: POWERSHELL_PATH,
    effectivePolicy: "Restricted",
    groupPolicy: "Undefined",
  });
  await delay(10);
  assert.equal(pending.created.length, 0);
  assert.equal(pendingOriginal.disposed, undefined);
  assert.equal(pending.environment.has(POLICY_VARIABLE), false);
  pending.integration.dispose();

  const unverified = recreationHarness();
  const unverifiedOriginal = unverified.addTerminal();
  unverified.integration.sync(true);
  await delay(15);
  assert.equal(unverified.created.length, 1);
  unverified.integration.sync(false);
  assert.equal(unverifiedOriginal.disposed, undefined);
  await delay(5);
  assert.equal(unverified.created[0].disposed, true);
});

test("non-Windows, remote and untrusted workspaces do not recreate terminals", async () => {
  for (const options of [
    { platform: "linux" },
    { remoteName: "ssh-remote" },
    { trusted: false },
  ]) {
    const h = recreationHarness(options);
    const original = h.addTerminal();
    h.integration.sync(true);
    await delay(15);
    assert.equal(h.created.length, 0);
    assert.equal(original.disposed, undefined);
    h.integration.dispose();
  }
});

test("incomplete shell integration only recreates Restricted, preserving RemoteSigned", async (t) => {
  const harness = recreationHarness();
  t.after(() => harness.integration.dispose());
  const incomplete = harness.addTerminal({
    shellIntegration: {},
    policy: "RemoteSigned",
  });
  const restricted = harness.addTerminal({
    shellIntegration: {},
    policy: "Restricted",
  });
  const working = harness.addTerminal({
    shellIntegration: { cwd: INTEGRATED_CWD },
  });
  const organizationManaged = harness.addTerminal({
    shellIntegration: {},
    groupPolicy: "Restricted",
  });
  harness.integration.sync(true);
  await delay(20);
  assert.equal(harness.created.length, 1);
  for (const replacement of harness.created) {
    replacement.shellIntegration = {};
    harness.integration.shellIntegrationChanged(replacement);
  }
  assert.equal(incomplete.disposed, undefined);
  assert.equal(restricted.disposed, undefined);
  for (const replacement of harness.created) {
    // 별도 상태 변경 이벤트 없이 CWD가 뒤늦게 보고되는 경우도 검증한다.
    replacement.shellIntegration.cwd = INTEGRATED_CWD;
  }
  await delay(120);
  assert.equal(incomplete.disposed, undefined);
  assert.equal(restricted.disposed, true);
  assert.equal(working.disposed, undefined);
  assert.equal(organizationManaged.disposed, undefined);
  assert.equal(harness.created.length, 1);
});

test("observed execution cwd preserves an existing working shell with temporarily missing integration cwd", async (t) => {
  const harness = recreationHarness();
  t.after(() => harness.integration.dispose());
  const original = harness.addTerminal({ shellIntegration: {} });
  harness.integration.sync(true);
  harness.integration.shellExecutionStarted({
    terminal: original,
    execution: { cwd: INTEGRATED_CWD },
  });
  await delay(20);
  assert.equal(harness.created.length, 0);
  assert.equal(original.disposed, undefined);
});

test("incomplete replacement preserves previous terminal when cwd never arrives", async (t) => {
  const harness = recreationHarness();
  t.after(() => harness.integration.dispose());
  const original = harness.addTerminal({ shellIntegration: {} });
  harness.integration.sync(true);
  await delay(15);
  assert.equal(harness.created.length, 1);
  const replacement = harness.created[0];
  replacement.shellIntegration = {};
  harness.integration.shellIntegrationChanged(replacement);
  await delay(180);
  assert.equal(original.disposed, undefined);
  assert.equal(replacement.disposed, true);
});

test("busy existing Restricted terminal is forcibly replaced after shell integration verification", async (t) => {
  const harness = recreationHarness({ isTerminalIdle: async () => false });
  t.after(() => harness.integration.dispose());
  const original = harness.addTerminal({
    shellIntegration: {},
    state: { isInteractedWith: true },
    policy: "Restricted",
  });
  harness.integration.sync(true);
  await delay(20);
  assert.equal(harness.created.length, 1);
  assert.equal(original.disposed, undefined);
  harness.integrate(harness.created[0]);
  assert.equal(original.disposed, true);
  assert.deepEqual(harness.notifications, []);
});

test("new Restricted terminals are recreated individually without changing other shells", async (t) => {
  const harness = recreationHarness();
  t.after(() => harness.integration.dispose());
  harness.integration.sync(true);
  const restricted = harness.addTerminal();
  const others = ["AllSigned", "RemoteSigned", "Bypass", "Unrestricted", "Undefined", undefined]
    .map((policy) => harness.addTerminal({ policy }));
  await delay(25);
  assert.equal(harness.environment.has(POLICY_VARIABLE), false);
  assert.equal(harness.created.length, 1);
  harness.integrate(harness.created[0]);
  await delay(5);
  assert.equal(restricted.disposed, true);
  for (const other of others) assert.equal(other.disposed, undefined);
});

test("interacted and unknown Restricted originals are forcibly replaced, custom startup commands remain untouched", async (t) => {
  const harness = recreationHarness();
  t.after(() => harness.integration.dispose());
  const interacted = harness.addTerminal({ state: { isInteractedWith: true } });
  const unknown = harness.addTerminal({ state: undefined });
  const custom = [
    harness.addTerminal({ creationOptions: { shellArgs: ["-Command", "Start-Job"] } }),
    harness.addTerminal({ creationOptions: { shellArgs: ["-ExecutionPolicy", "AllSigned"] } }),
  ];
  harness.integration.sync(true);
  await delay(30);
  assert.equal(harness.created.length, 2);
  for (const replacement of harness.created) harness.integrate(replacement);
  assert.equal(interacted.disposed, true);
  assert.equal(unknown.disposed, true);
  for (const original of custom) assert.equal(original.disposed, undefined);
  assert.deepEqual(harness.notifications, []);
});

test("original Restricted terminal is forcibly deleted even if work starts during replacement verification", async (t) => {
  const harness = recreationHarness({ isTerminalIdle: async () => false });
  t.after(() => harness.integration.dispose());
  const first = harness.addTerminal();
  const second = harness.addTerminal();
  harness.integration.sync(true);
  await delay(20);
  assert.equal(harness.created.length, 2);
  first.state.isInteractedWith = true;
  harness.integration.shellExecutionStarted({ terminal: second, execution: {} });
  for (const replacement of harness.created) harness.integrate(replacement);
  assert.equal(first.disposed, true);
  assert.equal(second.disposed, true);
});

test("actual launch policy takes precedence over inferred shell settings; custom startup is not probed", async () => {
  const terminal = { processId: Promise.resolve(123), creationOptions: {
    shellArgs: ["-ExecutionPolicy", "Restricted"],
    env: { PSExecutionPolicyPreference: "Restricted" },
  } };
  const calls = [];
  const run = async (executable, args, options) => {
    calls.push({ executable, args, options });
    return { stdout: calls.length === 1
      ? JSON.stringify({ shellPath: POWERSHELL_PATH, launchPolicy: "AllSigned", customStartup: false })
      : "AllSigned\nUndefined\nUndefined" };
  };
  const policy = await inspectTerminalPolicy(terminal, { run });
  assert.equal(policy.effectivePolicy, "AllSigned");
  assert.ok(calls[1].args.includes("AllSigned"));
  let customCalls = 0;
  assert.equal(await inspectTerminalPolicy(terminal, { run: async () => {
    customCalls++;
    return { stdout: JSON.stringify({ shellPath: POWERSHELL_PATH, launchPolicy: "", customStartup: true }) };
  } }), null);
  assert.equal(customCalls, 1);
});

test("new terminal is preserved when it becomes used during failed verification", async (t) => {
  const harness = recreationHarness();
  t.after(() => harness.integration.dispose());
  const original = harness.addTerminal();
  harness.integration.sync(true);
  await delay(20);
  const replacement = harness.created[0];
  replacement.state.isInteractedWith = true;
  await delay(180);
  assert.equal(original.disposed, undefined);
  assert.equal(replacement.disposed, undefined);
});

test("a new terminal retries transient startup inspection failures and recovers individually", async (t) => {
  const attempts = new WeakMap();
  const harness = recreationHarness({
    inspectPolicy: async (terminal) => {
      const count = (attempts.get(terminal) ?? 0) + 1;
      attempts.set(terminal, count);
      if (count === 1) return null;
      if (count === 2) throw Error("process information not ready");
      return {
        shellPath: POWERSHELL_PATH,
        effectivePolicy: terminal.policy,
        groupPolicy: "Undefined",
      };
    },
    integrationOverrides: { inspectionRetryDelayMs: 5, checkDelayMs: 0 },
  });
  t.after(() => harness.integration.dispose());
  harness.integration.sync(true);
  const original = harness.addTerminal();
  await delay(45);
  assert.equal(attempts.get(original), 3);
  assert.equal(harness.created.length, 1);
  assert.equal(original.disposed, undefined);
  harness.integrate(harness.created[0]);
  await delay(10);
  assert.equal(original.disposed, true);
  const second = harness.addTerminal();
  await delay(45);
  assert.equal(attempts.get(second), 3);
  assert.equal(harness.created.length, 2);
  harness.integrate(harness.created[1]);
  await delay(10);
  assert.equal(second.disposed, true);
});

test("new terminal policy inspection begins immediately and late native integration wins", async (t) => {
  let resolveInspection;
  const harness = recreationHarness({
    inspectPolicy: () => new Promise((resolve) => { resolveInspection = resolve; }),
    integrationOverrides: { checkDelayMs: 0 },
  });
  t.after(() => harness.integration.dispose());
  harness.integration.sync(true);
  const original = harness.addTerminal();
  await delay(10);
  assert.equal(typeof resolveInspection, "function");
  harness.integrate(original);
  resolveInspection({
    shellPath: POWERSHELL_PATH,
    effectivePolicy: "Restricted",
    groupPolicy: "Undefined",
  });
  await delay(10);
  assert.equal(harness.created.length, 0);
  assert.equal(original.disposed, undefined);
});

test("new Restricted terminals with unknown or interacted state are forcibly replaced", async (t) => {
  const harness = recreationHarness({ isTerminalIdle: async () => false });
  t.after(() => harness.integration.dispose());
  harness.integration.sync(true);
  const unknown = harness.addTerminal({ state: undefined });
  const used = harness.addTerminal({ state: { isInteractedWith: true } });
  await delay(25);
  assert.equal(harness.created.length, 2);
  for (const replacement of harness.created) harness.integrate(replacement);
  assert.equal(unknown.disposed, true);
  assert.equal(used.disposed, true);
  assert.deepEqual(harness.notifications, []);
});

test("a pending terminal PID does not block the policy inspector indefinitely", async () => {
  const policy = await inspectTerminalPolicy(
    { processId: new Promise(() => {}) },
    {
      processIdTimeoutMs: 5,
      run: async () => assert.fail("no process may be queried before PID resolution"),
    },
  );
  assert.equal(policy, null);
});

test("connection resync detects a new terminal even when its open event was missed", async (t) => {
  const harness = recreationHarness();
  t.after(() => harness.integration.dispose());
  harness.integration.sync(true);
  const original = harness.addTerminal();
  harness.integration.cancelCheck(original);
  harness.integration.sync(true);
  await delay(25);
  assert.equal(harness.created.length, 1);
  harness.integrate(harness.created[0]);
  await delay(10);
  assert.equal(original.disposed, true);
});
