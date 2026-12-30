const { statSync } = require("node:fs");
const { join } = require("node:path");

const POLICY_VARIABLE = "PSExecutionPolicyPreference";

function isPowerShellTerminal(terminal) {
  const path = terminal?.creationOptions?.shellPath;
  return (
    /powershell|pwsh/i.test(terminal?.name ?? "") ||
    (typeof path === "string" &&
      /(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(path))
  );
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
  const pendingChecks = new Map();
  const isSupported = platform === "win32" && Boolean(collection);
  const resolvedExistingDelay = existingCheckDelayMs ?? Math.min(checkDelayMs, 400);
  const resolvedBusyRetryDelay = busyRetryDelayMs ?? Math.max(checkDelayMs, 3000);
  const resolvedVerifyDelay = verifyDelayMs ?? Math.max(checkDelayMs, 3000);

  function report(event, error) {
    logger("warn", event, error);
  }

  function cancelCheck(terminal) {
    clearTimeout(pendingChecks.get(terminal));
    pendingChecks.delete(terminal);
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
      !terminal.shellIntegration &&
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
      terminal.shellIntegration ||
      !(vscode.window.terminals ?? []).includes(terminal)
    )
      return;
    checkedTerminals.add(terminal);
    report("powershell_shell_integration_unavailable");
    offerRecovery(terminal);
  }

  async function evaluateTerminal(terminal, currentGeneration) {
    if (
      currentGeneration !== generation ||
      !enabled ||
      terminal.shellIntegration ||
      !(vscode.window.terminals ?? []).includes(terminal)
    )
      return;

    const script = findIntegrationScript(vscode.env?.appRoot);
    const canAttemptAutoRecovery =
      typeof isTerminalIdle === "function" &&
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
      terminal.shellIntegration ||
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

    if (terminal.shellIntegration) return;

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
    if (
      !enabled ||
      !isPowerShellTerminal(terminal) ||
      terminal.shellIntegration ||
      checkedTerminals.has(terminal) ||
      pendingChecks.has(terminal)
    )
      return;

    // 기존 터미널은 빠르게 확인하고, 새 터미널은 VS Code의 자동 셸 통합 초기화를 기다린 뒤 미통합 터미널만 복구한다.
    scheduleCheck(terminal, existing ? resolvedExistingDelay : checkDelayMs);
  }

  function shellIntegrationChanged(terminal) {
    if (!enabled || !isPowerShellTerminal(terminal)) return;
    if (terminal.shellIntegration) {
      cancelCheck(terminal);
      busyRetryCounts.delete(terminal);
      const wasUnavailable = checkedTerminals.delete(terminal);
      const wasAwaiting = awaitingRecoveryTerminals.delete(terminal);
      if (wasUnavailable || wasAwaiting)
        logger("info", "powershell_shell_integration_recovered");
    } else {
      checkedTerminals.delete(terminal);
      checkTerminal(terminal);
    }
  }

  function removePolicy() {
    enabled = false;
    generation++;
    recoveryPrompted = false;
    for (const terminal of pendingChecks.keys()) cancelCheck(terminal);
    checkedTerminals = new WeakSet();
    autoRecoveredTerminals = new WeakSet();
    awaitingRecoveryTerminals = new WeakSet();
    busyRetryCounts = new WeakMap();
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
    if (!allowed || !vscode.workspace.isTrusted) {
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
    cancelCheck,
    copyRecoveryCommand,
    dispose: removePolicy,
  };
}

module.exports = {
  POLICY_VARIABLE,
  isPowerShellTerminal,
  recoveryCommand,
  installedIntegrationScript,
  createPowerShellIntegration,
};
