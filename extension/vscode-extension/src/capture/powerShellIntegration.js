const { statSync } = require("node:fs");
const { join, win32 } = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const POLICY_VARIABLE = "PSExecutionPolicyPreference";

function isPowerShellExecutable(shellPath) {
  return (
    typeof shellPath === "string" &&
    /(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(shellPath)
  );
}

function isPowerShellTerminal(terminal) {
  const shellPath = terminal?.creationOptions?.shellPath;
  return shellPath
    ? isPowerShellExecutable(shellPath)
    : /powershell|pwsh/i.test(terminal?.name ?? "");
}

const EXECUTION_POLICIES =
  /^(?:Restricted|AllSigned|RemoteSigned|Unrestricted|Bypass|Undefined|Default)$/i;
const POLICY_ARGUMENT =
  /(?:^|\s)-(?:ExecutionPolicy|ep)[:=]?\s+["']?(Restricted|AllSigned|RemoteSigned|Unrestricted|Bypass|Undefined|Default)["']?(?=\s|$)/i;

function launchPolicy(shellArgs) {
  const commandLine = Array.isArray(shellArgs)
    ? shellArgs.join(" ")
    : shellArgs;
  return typeof commandLine === "string"
    ? commandLine.match(POLICY_ARGUMENT)?.[1]
    : undefined;
}

function replacementShellArgs(shellArgs) {
  if (Array.isArray(shellArgs)) {
    return shellArgs.map((arg, index) =>
      /^Restricted$/i.test(arg) &&
      /^-(?:ExecutionPolicy|ep)$/i.test(shellArgs[index - 1] ?? "")
        ? "RemoteSigned"
        : arg,
    );
  }
  if (typeof shellArgs === "string")
    return shellArgs.replace(POLICY_ARGUMENT, (match, policy) =>
      policy.toLowerCase() === "restricted"
        ? match.replace(/Restricted/i, "RemoteSigned")
        : match,
    );
  return shellArgs;
}

const runProcess = promisify(execFile);

// 공개 Terminal API에는 기존 셸의 실행 정책 조회 기능이 없다.
// 실제 터미널 PID의 실행 파일로 새 프로세스를 조회해 시작 정책과 그룹 정책을 확인한다.
async function inspectTerminalPolicy(
  terminal,
  { run = runProcess, environment = process.env } = {},
) {
  const pid = await terminal.processId;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const options = {
    windowsHide: true,
    timeout: 5000,
    maxBuffer: 64 * 1024,
    encoding: "utf8",
  };
  const systemPowerShell = win32.join(
    environment.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const { stdout: executableOutput } = await run(
    systemPowerShell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Get-Process -Id ${pid} -ErrorAction Stop).Path`,
    ],
    options,
  );
  const shellPath = executableOutput.trim();
  if (!win32.isAbsolute(shellPath)) return null;
  if (!isPowerShellExecutable(shellPath)) return { shellPath };

  const creationOptions = terminal.creationOptions ?? {};
  const probeEnvironment = { ...environment };
  const configuredPolicy = Object.entries(creationOptions.env ?? {}).find(
    ([name]) => name.toLowerCase() === POLICY_VARIABLE.toLowerCase(),
  );
  if (configuredPolicy) {
    for (const key of Object.keys(probeEnvironment)) {
      if (key.toLowerCase() === POLICY_VARIABLE.toLowerCase())
        delete probeEnvironment[key];
    }
    if (typeof configuredPolicy[1] === "string")
      probeEnvironment[POLICY_VARIABLE] = configuredPolicy[1];
  }
  const explicitPolicy = launchPolicy(creationOptions.shellArgs);
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive"];
  if (explicitPolicy && EXECUTION_POLICIES.test(explicitPolicy))
    args.push("-ExecutionPolicy", explicitPolicy);
  args.push(
    "-Command",
    "Get-ExecutionPolicy; Get-ExecutionPolicy -Scope MachinePolicy; Get-ExecutionPolicy -Scope UserPolicy",
  );
  const { stdout } = await run(shellPath, args, {
    ...options,
    env: probeEnvironment,
  });
  const [effectivePolicy, machinePolicy, userPolicy, ...extra] = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim());
  if (
    extra.length ||
    ![effectivePolicy, machinePolicy, userPolicy].every((policy) =>
      EXECUTION_POLICIES.test(policy ?? ""),
    )
  )
    return null;
  return {
    shellPath,
    effectivePolicy,
    groupPolicy: machinePolicy !== "Undefined" ? machinePolicy : userPolicy,
  };
}

function replacementOptions(terminal, shellPath) {
  const options = terminal.creationOptions ?? {};
  const env = Object.fromEntries(
    Object.entries(options.env ?? {}).filter(
      ([name]) => name.toLowerCase() !== POLICY_VARIABLE.toLowerCase(),
    ),
  );
  return {
    ...options,
    name: terminal.name,
    shellPath,
    shellArgs: replacementShellArgs(options.shellArgs),
    cwd: terminal.shellIntegration?.cwd ?? options.cwd,
    // 컬렉션의 렌더러 전파 시점과 무관하게 새 프로세스에 적용한다.
    env: { ...env, [POLICY_VARIABLE]: "RemoteSigned" },
  };
}

// 기존 셸은 환경 변수 컬렉션만으로 변경할 수 없으므로 공식 스크립트를 직접 로드할 수 있게 한다.
function recoveryCommand(scriptPath) {
  const script = "'" + scriptPath.replace(/'/g, "''") + "'";
  return [
    "if ($env:TERM_PROGRAM -eq 'vscode') {",
    "if ((Get-ExecutionPolicy) -in @('Restricted', 'AllSigned')) {",
    "if ((Get-ExecutionPolicy -Scope MachinePolicy) -ne 'Undefined' -or (Get-ExecutionPolicy -Scope UserPolicy) -ne 'Undefined') {",
    "Write-Warning 'PowerShell group policy prevents shell integration.'",
    "} else {",
    "$__lctPreviousPolicy = Get-ExecutionPolicy -Scope Process;",
    "try { Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned -Force -ErrorAction Stop;",
    "if ((Get-ExecutionPolicy) -eq 'RemoteSigned') { . " + script + " }",
    "} finally { Set-ExecutionPolicy -Scope Process -ExecutionPolicy $__lctPreviousPolicy -Force; Remove-Variable __lctPreviousPolicy -ErrorAction SilentlyContinue }",
    "}",
    "} else { . " + script + " }",
    "}",
  ].join(" ");
}

function installedIntegrationScript(appRoot) {
  if (typeof appRoot !== "string" || !appRoot) return null;
  // PATH나 실습 폴더의 스크립트 대신 현재 실행 중인 VS Code의 설치 파일만 사용한다.
  const candidates = [
    join(
      appRoot,
      "out",
      "vs",
      "workbench",
      "contrib",
      "terminal",
      "common",
      "scripts",
      "shellIntegration.ps1",
    ),
    join(
      appRoot,
      "out",
      "vs",
      "workbench",
      "contrib",
      "terminal",
      "browser",
      "media",
      "shellIntegration.ps1",
    ),
  ];
  for (const scriptPath of candidates) {
    try {
      if (statSync(scriptPath).isFile()) return scriptPath;
    } catch {
      /* 다음 후보 경로를 확인한다. */
    }
  }
  return null;
}

function createPowerShellIntegration({
  vscode,
  collection,
  logger = () => {},
  platform = process.platform,
  checkDelayMs = 2500,
  existingCheckDelayMs,
  busyRetryDelayMs,
  maxBusyRetries = 10,
  verifyDelayMs,
  canRecover = () => true,
  findIntegrationScript = installedIntegrationScript,
  isTerminalIdle = null,
  inspectPolicy = process.platform === "win32" ? inspectTerminalPolicy : null,
  replacementVerifyDelayMs = 10000,
}) {
  let enabled = false;
  let unavailableReported = false;
  let disabledReported = false;
  let recoveryPrompted = false;
  let generation = 0;
  let checkedTerminals = new WeakSet();
  let autoRecoveredTerminals = new WeakSet();
  let awaitingRecoveryTerminals = new WeakSet();
  let busyRetryCounts = new WeakMap();
  let existingTerminals = new WeakSet();
  let inspectedTerminals = new WeakSet();
  let inspectingTerminals = new WeakSet();
  let reportedInspections = new WeakSet();
  let terminalsWithObservedCwd = new WeakSet();
  const pendingReplacements = new Map();
  const pendingChecks = new Map();
  const isSupported = platform === "win32" && Boolean(collection);
  const resolvedExistingDelay =
    existingCheckDelayMs ?? Math.min(checkDelayMs, 1200);
  const resolvedBusyRetryDelay =
    busyRetryDelayMs ?? Math.max(checkDelayMs, 3000);
  const resolvedVerifyDelay = verifyDelayMs ?? Math.max(checkDelayMs, 3000);

  function report(event, error) {
    logger("warn", event, error);
  }

  function cancelCheck(terminal) {
    clearTimeout(pendingChecks.get(terminal));
    pendingChecks.delete(terminal);
  }

  // 셸 통합 객체만 존재하는 상태는 실제 실행의 작업 경로를 보장하지 않는다.
  function integrationReady(terminal) {
    return Boolean(
      terminal?.shellIntegration &&
      (terminal.shellIntegration.cwd || terminalsWithObservedCwd.has(terminal)),
    );
  }

  function isRecoveryCandidate(terminal) {
    return Boolean(
      enabled &&
      vscode.workspace.isTrusted &&
      canRecover() &&
      !vscode.env?.remoteName &&
      terminal &&
      !terminal.creationOptions?.pty &&
      isPowerShellTerminal(terminal) &&
      !integrationReady(terminal) &&
      (vscode.window.terminals ?? []).includes(terminal),
    );
  }

  async function copyRecoveryCommand(terminal = vscode.window.activeTerminal) {
    if (!isRecoveryCandidate(terminal)) {
      vscode.window.showInformationMessage?.(
        "LCT: 연동된 실습 창에서 셸 통합이 되지 않은 PowerShell 터미널을 선택하세요.",
      );
      return false;
    }
    const script = findIntegrationScript(vscode.env?.appRoot);
    if (!script || !vscode.env?.clipboard?.writeText) {
      vscode.window.showWarningMessage?.(
        "LCT: 현재 VS Code의 셸 통합 스크립트를 찾을 수 없습니다. 작업을 마친 뒤 Terminal: Relaunch Active Terminal을 실행하세요.",
      );
      return false;
    }
    const currentGeneration = generation;
    try {
      await vscode.env.clipboard.writeText(recoveryCommand(script));
      if (currentGeneration !== generation || !isRecoveryCandidate(terminal))
        return false;
      // 실행 중인 프로그램에 명령을 주입하지 않고 학생이 프롬프트에서 직접 실행한다.
      terminal.show?.();
      vscode.window.showInformationMessage?.(
        "LCT: 복구 명령을 복사했습니다. PowerShell 프롬프트에서 붙여넣고 실행하세요. 현재 프로세스 정책만 일시 변경한 후 복원합니다.",
      );
      return true;
    } catch (error) {
      report("powershell_recovery_copy_failed", error);
      return false;
    }
  }

  function offerRecovery(terminal) {
    if (
      recoveryPrompted ||
      !isRecoveryCandidate(terminal) ||
      typeof vscode.window.showInformationMessage !== "function"
    )
      return;
    recoveryPrompted = true;
    const currentGeneration = generation;
    const action = "복구 명령 복사";
    // 자동 복구가 불가하거나 그룹 정책 등으로 실패한 경우 수동 복구 경로를 안내한다.
    void Promise.resolve(
      vscode.window.showInformationMessage(
        "LCT: PowerShell 셸 통합이 활성화되지 않았습니다. 기존 터미널을 종료하지 않고 복구할 수 있습니다.",
        action,
      ),
    ).then(
      (choice) => {
        if (
          choice === action &&
          currentGeneration === generation &&
          isRecoveryCandidate(terminal)
        )
          return copyRecoveryCommand(terminal);
      },
      (error) => report("powershell_recovery_copy_failed", error),
    );
  }

  function markUnavailable(terminal) {
    if (
      !enabled ||
      integrationReady(terminal) ||
      !(vscode.window.terminals ?? []).includes(terminal)
    )
      return;
    checkedTerminals.add(terminal);
    report("powershell_shell_integration_unavailable");
    offerRecovery(terminal);
  }

  function canReplace(terminal, currentGeneration) {
    return (
      currentGeneration === generation &&
      enabled &&
      vscode.workspace.isTrusted &&
      canRecover() &&
      !vscode.env?.remoteName &&
      !terminal.creationOptions?.pty &&
      !terminal.creationOptions?.hideFromUser &&
      !terminal.creationOptions?.isFeatureTerminal &&
      !terminal.creationOptions?.isTask &&
      !integrationReady(terminal) &&
      (vscode.window.terminals ?? []).includes(terminal)
    );
  }

  function finishReplacement(replacement, { timedOut = false } = {}) {
    const pending = pendingReplacements.get(replacement);
    if (!pending) return;
    if (!timedOut && !integrationReady(replacement)) return;
    pendingReplacements.delete(replacement);
    cancelCheck(replacement);
    checkedTerminals.add(replacement);
    if (
      integrationReady(replacement) &&
      canReplace(pending.original, pending.generation)
    ) {
      try {
        const wasActive =
          vscode.window.activeTerminal === pending.original ||
          (pending.wasActive && !vscode.window.activeTerminal);
        pending.original.dispose();
        if (wasActive) replacement.show?.(true);
        logger("info", "powershell_terminal_recreated");
      } catch (error) {
        report("powershell_terminal_recreation_failed", error);
      }
      return;
    }
    // 새 터미널의 통합이 실패했거나 연결이 해제되면 원본은 보존한다.
    try {
      if (!replacement.state?.isInteractedWith) replacement.dispose?.();
    } catch (error) {
      report("powershell_terminal_recreation_failed", error);
    }
    if (timedOut && pending.generation === generation)
      report("powershell_terminal_recreation_unverified");
  }

  function verifyReplacement(replacement) {
    const pending = pendingReplacements.get(replacement);
    if (!pending) return;
    const remaining = pending.deadline - Date.now();
    if (integrationReady(replacement) || remaining <= 0) {
      finishReplacement(replacement, { timedOut: remaining <= 0 });
      return;
    }
    cancelCheck(replacement);
    // CWD 보고가 통합 활성화 이벤트보다 늦어도 새 터미널을 다시 검사한다.
    const timer = setTimeout(
      () => verifyReplacement(replacement),
      Math.min(250, remaining),
    );
    timer.unref?.();
    pendingChecks.set(replacement, timer);
  }

  async function tryReplaceExisting(terminal, currentGeneration) {
    if (
      !existingTerminals.has(terminal) ||
      inspectedTerminals.has(terminal) ||
      typeof inspectPolicy !== "function" ||
      typeof vscode.window.createTerminal !== "function" ||
      typeof terminal.dispose !== "function" ||
      !canReplace(terminal, currentGeneration)
    )
      return false;

    inspectedTerminals.add(terminal);
    const currentInspections = inspectingTerminals;
    currentInspections.add(terminal);
    if (!reportedInspections.has(terminal)) {
      reportedInspections.add(terminal);
      logger("info", "powershell_existing_terminal_check_started", undefined, {
        shellIntegrationAvailable: Boolean(terminal.shellIntegration),
        cwdAvailable: Boolean(terminal.shellIntegration?.cwd),
      });
    }
    let policy;
    try {
      policy = await inspectPolicy(terminal);
    } catch (error) {
      if (currentGeneration === generation)
        report("powershell_policy_inspection_failed", error);
      return false;
    } finally {
      currentInspections.delete(terminal);
    }
    if (!canReplace(terminal, currentGeneration)) return true;
    if (policy?.shellPath && !isPowerShellExecutable(policy.shellPath))
      return true;
    if (!policy || !isPowerShellExecutable(policy.shellPath)) {
      report("powershell_policy_inspection_failed");
      return false;
    }

    if (policy.groupPolicy !== "Undefined") {
      // 조직에서 강제한 정책은 프로세스 범위에서도 우회하지 않는다.
      checkedTerminals.add(terminal);
      report("powershell_group_policy_restricted");
      return true;
    }

    // 별도 프로세스의 정책은 기존 세션의 실제 Process 정책과 다를 수 있다.
    // RemoteSigned로 조회되더라도 실제 셸 통합이 불완전하면 복구 대상으로 본다.
    if (!["Restricted", "RemoteSigned"].includes(policy.effectivePolicy))
      return false;

    if (typeof isTerminalIdle === "function") {
      let idle = false;
      currentInspections.add(terminal);
      try {
        idle = Boolean(await isTerminalIdle(terminal));
      } catch {
        idle = false;
      } finally {
        currentInspections.delete(terminal);
      }
      if (!canReplace(terminal, currentGeneration)) return true;
      if (!idle) {
        const retries = (busyRetryCounts.get(terminal) ?? 0) + 1;
        busyRetryCounts.set(terminal, retries);
        if (retries === 1) logger("info", "powershell_existing_terminal_busy");
        if (retries <= maxBusyRetries) {
          inspectedTerminals.delete(terminal);
          scheduleCheck(terminal, resolvedBusyRetryDelay);
        } else markUnavailable(terminal);
        return true;
      }
    }

    logger("info", "powershell_existing_terminal_recovery_started", undefined, {
      probedPolicy: policy.effectivePolicy,
      groupPolicy: policy.groupPolicy,
      shellIntegrationAvailable: Boolean(terminal.shellIntegration),
      cwdAvailable: Boolean(terminal.shellIntegration?.cwd),
    });

    try {
      const wasActive = vscode.window.activeTerminal === terminal;
      const replacement = vscode.window.createTerminal(
        replacementOptions(terminal, policy.shellPath),
      );
      checkedTerminals.add(terminal);
      pendingReplacements.set(replacement, {
        original: terminal,
        generation: currentGeneration,
        wasActive,
        deadline: Date.now() + replacementVerifyDelayMs,
      });
      verifyReplacement(replacement);
      return true;
    } catch (error) {
      checkedTerminals.add(terminal);
      report("powershell_terminal_recreation_failed", error);
      return true;
    }
  }

  async function evaluateTerminal(terminal, currentGeneration) {
    if (
      currentGeneration !== generation ||
      !enabled ||
      integrationReady(terminal) ||
      !(vscode.window.terminals ?? []).includes(terminal)
    )
      return;

    if (await tryReplaceExisting(terminal, currentGeneration)) return;
    if (currentGeneration !== generation || !isRecoveryCandidate(terminal))
      return;

    const script = findIntegrationScript(vscode.env?.appRoot);
    const canAttemptAutoRecovery =
      typeof isTerminalIdle === "function" &&
      !terminal.shellIntegration &&
      Boolean(script) &&
      typeof terminal.sendText === "function" &&
      !autoRecoveredTerminals.has(terminal) &&
      isRecoveryCandidate(terminal);

    if (!canAttemptAutoRecovery) {
      markUnavailable(terminal);
      return;
    }

    let idle = false;
    try {
      idle = Boolean(await isTerminalIdle(terminal));
    } catch {
      idle = false;
    }
    if (
      currentGeneration !== generation ||
      !enabled ||
      integrationReady(terminal) ||
      !(vscode.window.terminals ?? []).includes(terminal)
    )
      return;

    if (!idle) {
      const retries = (busyRetryCounts.get(terminal) ?? 0) + 1;
      busyRetryCounts.set(terminal, retries);
      if (retries <= maxBusyRetries) {
        scheduleCheck(terminal, resolvedBusyRetryDelay);
        return;
      }
      markUnavailable(terminal);
      return;
    }

    if (!isRecoveryCandidate(terminal) || autoRecoveredTerminals.has(terminal))
      return;

    autoRecoveredTerminals.add(terminal);
    awaitingRecoveryTerminals.add(terminal);
    try {
      // 유휴 상태의 기존 PowerShell 프롬프트에 프로세스 범위 복구 명령을 실행해 터미널 재생성 없이 셸 통합을 활성화한다.
      terminal.sendText(recoveryCommand(script), true);
      logger("info", "powershell_shell_integration_auto_recovery_sent");
    } catch (error) {
      awaitingRecoveryTerminals.delete(terminal);
      report("powershell_auto_recovery_failed", error);
      markUnavailable(terminal);
      return;
    }

    if (integrationReady(terminal)) return;

    const verifyTimer = setTimeout(() => {
      pendingChecks.delete(terminal);
      if (currentGeneration !== generation) return;
      awaitingRecoveryTerminals.delete(terminal);
      markUnavailable(terminal);
    }, resolvedVerifyDelay);
    verifyTimer.unref?.();
    pendingChecks.set(terminal, verifyTimer);
  }

  function scheduleCheck(terminal, delayMs) {
    cancelCheck(terminal);
    const currentGeneration = generation;
    const timer = setTimeout(() => {
      pendingChecks.delete(terminal);
      void evaluateTerminal(terminal, currentGeneration);
    }, delayMs);
    timer.unref?.();
    pendingChecks.set(terminal, timer);
  }

  function checkTerminal(terminal, { existing = false } = {}) {
    if (enabled && existing) existingTerminals.add(terminal);
    if (
      !enabled ||
      pendingReplacements.has(terminal) ||
      (!isPowerShellTerminal(terminal) &&
        !(existing && typeof inspectPolicy === "function")) ||
      terminal.creationOptions?.pty ||
      terminal.creationOptions?.hideFromUser ||
      terminal.creationOptions?.isFeatureTerminal ||
      terminal.creationOptions?.isTask ||
      integrationReady(terminal) ||
      checkedTerminals.has(terminal) ||
      inspectingTerminals.has(terminal) ||
      pendingChecks.has(terminal)
    )
      return;

    // 새 터미널은 자동 셸 통합 초기화를 기다리고 기존 터미널만 재생성을 검토한다.
    scheduleCheck(
      terminal,
      existingTerminals.has(terminal) ? resolvedExistingDelay : checkDelayMs,
    );
  }

  function shellIntegrationChanged(terminal) {
    if (pendingReplacements.has(terminal)) {
      finishReplacement(terminal);
      return;
    }
    if (!enabled || !isPowerShellTerminal(terminal)) return;
    if (!terminal.shellIntegration) terminalsWithObservedCwd.delete(terminal);
    if (integrationReady(terminal)) {
      cancelCheck(terminal);
      busyRetryCounts.delete(terminal);
      inspectedTerminals.delete(terminal);
      const wasUnavailable = checkedTerminals.delete(terminal);
      const wasAwaiting = awaitingRecoveryTerminals.delete(terminal);
      if (wasUnavailable || wasAwaiting)
        logger("info", "powershell_shell_integration_recovered");
    } else {
      checkTerminal(terminal);
    }
  }

  function shellExecutionStarted(event) {
    if (!enabled || !event?.terminal) return;
    const terminal = event.terminal;
    const cwd =
      event.execution?.cwd ??
      event.shellIntegration?.cwd ??
      terminal.shellIntegration?.cwd;
    if (!cwd || !terminal.shellIntegration) return;
    // 실행 이벤트에서 확인한 작업 경로도 수집기와 동일하게 정상 판단에 활용한다.
    terminalsWithObservedCwd.add(terminal);
    shellIntegrationChanged(terminal);
  }

  function removePolicy() {
    enabled = false;
    generation++;
    recoveryPrompted = false;
    for (const replacement of pendingReplacements.keys())
      finishReplacement(replacement, { timedOut: true });
    for (const terminal of pendingChecks.keys()) cancelCheck(terminal);
    checkedTerminals = new WeakSet();
    autoRecoveredTerminals = new WeakSet();
    awaitingRecoveryTerminals = new WeakSet();
    busyRetryCounts = new WeakMap();
    existingTerminals = new WeakSet();
    inspectedTerminals = new WeakSet();
    inspectingTerminals = new WeakSet();
    reportedInspections = new WeakSet();
    terminalsWithObservedCwd = new WeakSet();
    if (!isSupported) return;
    try {
      collection.delete(POLICY_VARIABLE);
    } catch (error) {
      report("powershell_environment_cleanup_failed", error);
    }
  }

  if (isSupported) {
    try {
      // 재시작 시 이전 동의 상태에 의한 정책 적용을 방지한다.
      collection.persistent = false;
      collection.delete(POLICY_VARIABLE);
    } catch (error) {
      report("powershell_environment_initialization_failed", error);
    }
  }

  function sync(allowed) {
    if (platform !== "win32") return;
    if (!allowed || !vscode.workspace.isTrusted || vscode.env?.remoteName) {
      if (enabled) removePolicy();
      disabledReported = false;
      unavailableReported = false;
      return;
    }
    if (!isSupported) {
      if (!unavailableReported)
        report("powershell_environment_api_unavailable");
      unavailableReported = true;
      return;
    }

    try {
      const shellIntegrationEnabled = vscode.workspace
        .getConfiguration("terminal.integrated")
        .get("shellIntegration.enabled", true);
      if (shellIntegrationEnabled === false) {
        if (enabled) removePolicy();
        if (!disabledReported) report("powershell_shell_integration_disabled");
        disabledReported = true;
        return;
      }
      disabledReported = false;
      if (enabled) return;

      // 프로세스 범위에서만 적용하며 사용자·컴퓨터·그룹 정책은 수정하지 않는다.
      collection.replace(POLICY_VARIABLE, "RemoteSigned", {
        applyAtProcessCreation: true,
        applyAtShellIntegration: false,
      });
      enabled = true;
      for (const terminal of vscode.window.terminals ?? [])
        checkTerminal(terminal, { existing: true });
    } catch (error) {
      removePolicy();
      if (!unavailableReported)
        report("powershell_environment_registration_failed", error);
      unavailableReported = true;
    }
  }

  return {
    sync,
    checkTerminal,
    shellIntegrationChanged,
    shellExecutionStarted,
    cancelCheck(terminal) {
      cancelCheck(terminal);
      // 수강생이 먼저 닫은 터미널의 예약된 재생성도 정리한다.
      pendingReplacements.delete(terminal);
    },
    copyRecoveryCommand,
    dispose: removePolicy,
  };
}

module.exports = {
  POLICY_VARIABLE,
  isPowerShellTerminal,
  inspectTerminalPolicy,
  replacementOptions,
  recoveryCommand,
  installedIntegrationScript,
  createPowerShellIntegration,
};
