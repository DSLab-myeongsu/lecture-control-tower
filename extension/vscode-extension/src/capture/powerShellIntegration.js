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
  /(?:^|\s)-(?:ExecutionPolicy|ep)(?:\s+|[:=])["']?(Restricted|AllSigned|RemoteSigned|Unrestricted|Bypass|Undefined|Default)["']?(?=\s|$)/i;

function policyEntry(environment) {
  return Object.entries(environment ?? {}).find(
    ([name]) => name.toLowerCase() === POLICY_VARIABLE.toLowerCase(),
  );
}

function launchPolicy(shellArgs) {
  const commandLine = Array.isArray(shellArgs)
    ? shellArgs.join(" ")
    : shellArgs;
  return typeof commandLine === "string"
    ? commandLine.match(POLICY_ARGUMENT)?.[1]
    : undefined;
}

// 명령이나 스크립트 실행용 프로필을 재생성하면 작업이 중복 실행될 수 있다.
function safeLaunchArguments(shellArgs) {
  if (shellArgs == null) return true;
  const args = Array.isArray(shellArgs)
    ? shellArgs
    : typeof shellArgs === "string"
      ? shellArgs.trim().split(/\s+/).filter(Boolean)
      : null;
  if (!args) return false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (/^-(?:NoLogo|NoProfile|NoExit)$/i.test(arg)) continue;
    if (
      /^-(?:ExecutionPolicy|ep)$/i.test(arg) &&
      /^Restricted$/i.test(args[index + 1] ?? "")
    ) {
      index++;
      continue;
    }
    return false;
  }
  return true;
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
  {
    run = runProcess,
    environment = process.env,
    terminalEnvironment = {},
    integrationScript,
    processIdTimeoutMs = 5000,
  } = {},
) {
  let timer;
  let pid;
  try {
    // 신규 터미널의 PID가 끝내 보고되지 않아 복구가 멈추는 상황을 방지한다.
    pid = await Promise.race([
      terminal.processId,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), processIdTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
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
  const allowedScript = (integrationScript ?? "").replace(/'/g, "''");
  const { stdout: executableOutput } = await run(
    systemPowerShell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      [
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
        `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop;`,
        "if (!$p.ExecutablePath -or !$p.CommandLine) { throw 'Terminal process unavailable' };",
        // 명령줄 전체 대신 시작 옵션의 실행 정책만 반환한다.
        "$parts = @($p.CommandLine -split '(?i)\\s+-(?:command|c|file|f|encodedcommand|enc|ec)(?:\\s|$)', 2);",
        "$startup = $parts[0];",
        `$approvedScript = '${allowedScript}';`,
        // VS Code의 공식 초기화 스크립트 이외의 시작 작업은 자동 재실행하지 않는다.
        "$customStartup = $parts.Count -gt 1 -and (!$approvedScript -or $parts[1].IndexOf($approvedScript, [StringComparison]::OrdinalIgnoreCase) -lt 0);",
        `$policy = [regex]::Match($startup, '(?i)(?:^|\\s)-(?:executionpolicy|ep|ex)(?:\\s+|[:=])["'']?([a-z]+)');`,
        "$launchPolicy = if ($policy.Success) { $policy.Groups[1].Value } else { '' };",
        "@{ shellPath = $p.ExecutablePath; launchPolicy = $launchPolicy; customStartup = $customStartup } | ConvertTo-Json -Compress",
      ].join(" "),
    ],
    options,
  );
  const {
    shellPath,
    launchPolicy: actualLaunchPolicy,
    customStartup,
  } = JSON.parse(executableOutput);
  if (typeof shellPath !== "string" || typeof actualLaunchPolicy !== "string")
    return null;
  if (!win32.isAbsolute(shellPath)) return null;
  if (!isPowerShellExecutable(shellPath)) return { shellPath };
  if (customStartup !== false) return null;

  const creationOptions = terminal.creationOptions ?? {};
  const probeEnvironment = { ...environment };
  const configuredPolicy =
    policyEntry(creationOptions.env) ?? policyEntry(terminalEnvironment);
  if (configuredPolicy) {
    for (const key of Object.keys(probeEnvironment)) {
      if (key.toLowerCase() === POLICY_VARIABLE.toLowerCase())
        delete probeEnvironment[key];
    }
    if (typeof configuredPolicy[1] === "string") {
      if (!EXECUTION_POLICIES.test(configuredPolicy[1])) return null;
      probeEnvironment[POLICY_VARIABLE] = configuredPolicy[1];
    }
  }
  const explicitPolicy =
    actualLaunchPolicy || launchPolicy(creationOptions.shellArgs);
  if (explicitPolicy && !EXECUTION_POLICIES.test(explicitPolicy)) return null;
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive"];
  if (explicitPolicy) args.push("-ExecutionPolicy", explicitPolicy);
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
  checkDelayMs = 0,
  existingCheckDelayMs,
  inspectionRetryDelayMs = 750,
  maxInspectionRetries = 2,
  canRecover = () => true,
  findIntegrationScript = installedIntegrationScript,
  isTerminalIdle = null,
  inspectPolicy = process.platform === "win32"
    ? (terminal) => {
        const config = vscode.workspace.getConfiguration("terminal.integrated");
        // 생성 옵션에 없는 프로필별 정책을 정확히 특정할 수 없으면 자동 변경하지 않는다.
        const profiles = config.get("profiles.windows", {});
        if (
          !policyEntry(terminal.creationOptions?.env) &&
          Object.values(profiles ?? {}).some((profile) => policyEntry(profile?.env))
        )
          return null;
        return inspectTerminalPolicy(terminal, {
          terminalEnvironment: config.get("env.windows", {}),
          integrationScript: findIntegrationScript(vscode.env?.appRoot),
        });
      }
    : null,
  replacementVerifyDelayMs = 10000,
}) {
  let enabled = false;
  let disabledReported = false;
  let generation = 0;
  let checkedTerminals = new WeakSet();
  let inspectedTerminals = new WeakSet();
  let inspectionRetryCounts = new WeakMap();
  let inspectingTerminals = new WeakSet();
  let reportedInspections = new WeakSet();
  let terminalsWithObservedCwd = new WeakSet();
  const terminalsWithExecution = new WeakSet();
  const pendingReplacements = new Map();
  const pendingChecks = new Map();
  const isSupported = platform === "win32";
  const resolvedExistingDelay =
    existingCheckDelayMs ?? 1200;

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

  function markUnavailable(terminal) {
    if (
      !enabled ||
      integrationReady(terminal) ||
      !(vscode.window.terminals ?? []).includes(terminal)
    )
      return;
    checkedTerminals.add(terminal);
    report("powershell_shell_integration_unavailable");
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
      !terminal.exitStatus &&
      !integrationReady(terminal) &&
      (vscode.window.terminals ?? []).includes(terminal)
    );
  }

  function replacementUnused(terminal) {
    // 자식 프로세스가 없어도 입력 중인 명령, PowerShell 내장 명령, 세션 상태는 남아 있을 수 있다.
    return (
      terminal.state?.isInteractedWith === false &&
      !terminalsWithExecution.has(terminal)
    );
  }

  async function confirmReplacementIdle(terminal) {
    if (!replacementUnused(terminal) || typeof isTerminalIdle !== "function")
      return false;
    try {
      return (await isTerminalIdle(terminal)) === true && replacementUnused(terminal);
    } catch {
      return false;
    }
  }

  function discardReplacement(replacement, pending, { timedOut = false } = {}) {
    if (pendingReplacements.get(replacement) !== pending) return;
    pendingReplacements.delete(replacement);
    cancelCheck(replacement);
    checkedTerminals.add(replacement);
    // 새 터미널에서 학생이 작업을 시작했다면 새 터미널도 보존한다.
    if (!integrationReady(replacement)) {
      void confirmReplacementIdle(replacement).then((idle) => {
        if (
          !idle ||
          !replacementUnused(replacement) ||
          integrationReady(replacement) ||
          !(vscode.window.terminals ?? []).includes(replacement)
        )
          return;
        try {
          const wasActive = vscode.window.activeTerminal === replacement;
          replacement.dispose?.();
          if (
            wasActive &&
            (vscode.window.terminals ?? []).includes(pending.original)
          )
            pending.original.show?.(true);
        } catch (error) {
          report("powershell_terminal_recreation_failed", error);
        }
      });
    }
    if (timedOut && pending.generation === generation) {
      report("powershell_terminal_recreation_unverified");
      markUnavailable(pending.original);
    }
  }

  function finishReplacement(replacement, { timedOut = false } = {}) {
    const pending = pendingReplacements.get(replacement);
    if (!pending) return;
    if (
      timedOut ||
      Date.now() >= pending.deadline ||
      !canReplace(pending.original, pending.generation) ||
      !(vscode.window.terminals ?? []).includes(replacement)
    ) {
      discardReplacement(replacement, pending, {
        timedOut: timedOut || Date.now() >= pending.deadline,
      });
      return;
    }
    if (!integrationReady(replacement)) return;

    // 새 셸 통합이 확인되면 원본의 입력 여부나 실행 중인 작업과 관계없이 종료한다.
    pendingReplacements.delete(replacement);
    cancelCheck(replacement);
    checkedTerminals.add(replacement);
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
  }

  function verifyReplacement(replacement) {
    const pending = pendingReplacements.get(replacement);
    if (!pending) return;
    const remaining = pending.deadline - Date.now();
    if (remaining <= 0) {
      finishReplacement(replacement, { timedOut: true });
      return;
    }
    if (integrationReady(replacement)) finishReplacement(replacement);
    if (!pendingReplacements.has(replacement)) return;
    cancelCheck(replacement);
    // CWD 보고가 통합 활성화 이벤트보다 늦어도 새 터미널을 다시 검사한다.
    const timer = setTimeout(
      () => verifyReplacement(replacement),
      Math.min(100, remaining),
    );
    timer.unref?.();
    pendingChecks.set(replacement, timer);
  }

  function retryPolicyInspection(terminal, currentGeneration) {
    if (!canReplace(terminal, currentGeneration)) return true;
    const retries = (inspectionRetryCounts.get(terminal) ?? 0) + 1;
    inspectionRetryCounts.set(terminal, retries);
    if (retries > maxInspectionRetries) return false;
    // 생성 직후 PID 또는 프로세스 정보가 준비되지 않은 경우 다시 확인한다.
    inspectedTerminals.delete(terminal);
    scheduleCheck(terminal, inspectionRetryDelayMs);
    return true;
  }

  async function tryReplaceTerminal(terminal, currentGeneration) {
    if (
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
      if (retryPolicyInspection(terminal, currentGeneration)) return true;
      report("powershell_policy_inspection_failed", error);
      return false;
    } finally {
      currentInspections.delete(terminal);
    }
    if (!canReplace(terminal, currentGeneration)) return true;
    if (policy?.shellPath && !isPowerShellExecutable(policy.shellPath))
      return true;
    if (!policy || !isPowerShellExecutable(policy.shellPath)) {
      if (retryPolicyInspection(terminal, currentGeneration)) return true;
      report("powershell_policy_inspection_failed");
      return false;
    }
    inspectionRetryCounts.delete(terminal);

    if (policy.groupPolicy !== "Undefined") {
      // 조직에서 강제한 정책은 프로세스 범위에서도 우회하지 않는다.
      checkedTerminals.add(terminal);
      report("powershell_group_policy_restricted");
      return true;
    }

    // 별도 프로세스 조회는 시작 정책의 추정치이다. 명확한 Restricted 후보만 재생성한다.
    if (
      policy.effectivePolicy !== "Restricted" ||
      !safeLaunchArguments(terminal.creationOptions?.shellArgs)
    )
      return false;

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
      // 선택된 원본을 계속 입력하기 전에 새 셸을 보여주되, 검증 전에는 원본을 삭제하지 않는다.
      if (wasActive && canReplace(terminal, currentGeneration))
        replacement.show?.(true);
      return true;
    } catch (error) {
      report("powershell_terminal_recreation_failed", error);
      markUnavailable(terminal);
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

    if (await tryReplaceTerminal(terminal, currentGeneration)) return;
    if (!canReplace(terminal, currentGeneration) || !isPowerShellTerminal(terminal))
      return;

    // 자동 복구 실패는 로그로만 기록한다.
    markUnavailable(terminal);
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
    if (
      !enabled ||
      pendingReplacements.has(terminal) ||
      [...pendingReplacements.values()].some(
        ({ original }) => original === terminal,
      ) ||
      (terminal.creationOptions?.shellPath && !isPowerShellTerminal(terminal)) ||
      (!isPowerShellTerminal(terminal) && typeof inspectPolicy !== "function") ||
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

    // 새 셸은 즉시 조회하고 비동기 검증 중 정상 통합이 확인되면 재생성하지 않는다.
    scheduleCheck(terminal, existing ? resolvedExistingDelay : checkDelayMs);
  }

  function shellIntegrationChanged(terminal) {
    if (pendingReplacements.has(terminal)) {
      finishReplacement(terminal);
      return;
    }
    if (!enabled) return;
    if (!terminal.shellIntegration) terminalsWithObservedCwd.delete(terminal);
    if (integrationReady(terminal)) {
      for (const [replacement, pending] of pendingReplacements) {
        if (pending.original === terminal)
          discardReplacement(replacement, pending);
      }
      cancelCheck(terminal);
      inspectedTerminals.delete(terminal);
      inspectionRetryCounts.delete(terminal);
      const wasUnavailable = checkedTerminals.delete(terminal);
      if (wasUnavailable)
        logger("info", "powershell_shell_integration_recovered");
    } else {
      checkTerminal(terminal);
    }
  }

  function shellExecutionStarted(event) {
    if (!event?.terminal) return;
    const terminal = event.terminal;
    terminalsWithExecution.add(terminal);
    if (!enabled) return;
    const cwd =
      event.execution?.cwd ??
      event.shellIntegration?.cwd ??
      terminal.shellIntegration?.cwd;
    if (!cwd || !terminal.shellIntegration) return;
    // 실행 이벤트에서 확인한 작업 경로도 수집기와 동일하게 정상 판단에 활용한다.
    terminalsWithObservedCwd.add(terminal);
    shellIntegrationChanged(terminal);
  }

  function stopChecks() {
    enabled = false;
    generation++;
    for (const [replacement, pending] of pendingReplacements)
      discardReplacement(replacement, pending);
    for (const terminal of pendingChecks.keys()) cancelCheck(terminal);
    checkedTerminals = new WeakSet();
    inspectedTerminals = new WeakSet();
    inspectionRetryCounts = new WeakMap();
    inspectingTerminals = new WeakSet();
    reportedInspections = new WeakSet();
    terminalsWithObservedCwd = new WeakSet();
  }

  if (isSupported && collection) {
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
      if (enabled) stopChecks();
      disabledReported = false;
      return;
    }
    try {
      const shellIntegrationEnabled = vscode.workspace
        .getConfiguration("terminal.integrated")
        .get("shellIntegration.enabled", true);
      if (shellIntegrationEnabled === false) {
        if (enabled) stopChecks();
        if (!disabledReported) report("powershell_shell_integration_disabled");
        disabledReported = true;
        return;
      }
      disabledReported = false;
      if (enabled) {
        // 이벤트와 연결 상태 갱신의 순서가 바뀌어도 미확인 터미널을 놓치지 않는다.
        for (const terminal of vscode.window.terminals ?? [])
          checkTerminal(terminal);
        return;
      }

      enabled = true;
      for (const terminal of vscode.window.terminals ?? []) {
        checkTerminal(terminal, { existing: true });
      }
    } catch (error) {
      stopChecks();
      report("powershell_shell_integration_check_failed", error);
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
      for (const [replacement, pending] of pendingReplacements) {
        if (pending.original === terminal)
          discardReplacement(replacement, pending);
      }
    },
    dispose: stopChecks,
  };
}

module.exports = {
  POLICY_VARIABLE,
  isPowerShellTerminal,
  inspectTerminalPolicy,
  replacementOptions,
  installedIntegrationScript,
  createPowerShellIntegration,
};
