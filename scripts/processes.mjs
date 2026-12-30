import { execFile, spawn } from "node:child_process";
import { resolve } from "node:path";
import { projectRoot } from "./project-paths.mjs";
import { createConsoleLogger, isVerbose } from "./console.mjs";
import { useColor } from "../shared/console-logger.mjs";

const MAX_DIAGNOSTIC_CHARS = 128 * 1024;

// 외부 도구의 상세 출력은 제한된 크기로 보관하고 실패할 때만 다시 표시한다.
export function captureToolOutput(
  child,
  logger,
  {
    liveErrors = false,
    isStopping = () => false,
    environment = process.env,
  } = {},
) {
  let tail = "";
  let truncated = false;
  let shown = false;
  const verbose = isVerbose(environment);
  const secrets = [
    environment.TUNNEL_TOKEN,
    environment.CLOUDFLARE_TUNNEL_TOKEN,
  ].filter(Boolean);
  const redact = (text) =>
    secrets.reduce(
      (result, secret) => result.replaceAll(secret, "[REDACTED]"),
      text,
    );

  for (const [stream, isError] of [
    [child.stdout, false],
    [child.stderr, true],
  ]) {
    if (!stream) continue;
    stream.setEncoding("utf8");
    let pending = "";
    const onLine = (line) => {
      if (!line.trim() || isStopping()) return;
      const safeLine = redact(line);
      if (liveErrors && isError && /\b(?:error|err|fatal)\b/i.test(safeLine))
        logger.error(safeLine);
      else if (
        liveErrors &&
        isError &&
        /\b(?:warn|warning|wrn)\b/i.test(safeLine)
      )
        logger.warn(safeLine);
      else if (verbose) logger.debug(safeLine);
    };
    stream.on("data", (chunk) => {
      tail += chunk;
      if (tail.length > MAX_DIAGNOSTIC_CHARS) {
        tail = tail.slice(-MAX_DIAGNOSTIC_CHARS);
        truncated = true;
      }
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop().slice(-MAX_DIAGNOSTIC_CHARS);
      for (const line of lines) onLine(line);
    });
    stream.on("end", () => onLine(pending));
  }
  return () => {
    if (shown) return;
    shown = true;
    if (!verbose && tail.trim()) {
      if (truncated)
        logger.error("상세 출력의 마지막 128 KiB 상당을 표시합니다.");
      logger.error(redact(tail.trim()));
    }
  };
}

// 중계하는 스트림별로 최종 콘솔의 색상 지원 여부를 전달한다.
export function managedChildEnvironment(
  environment,
  { shutdownPipe, relayStdout, relayStderr },
  { stdout = process.stdout, stderr = process.stderr } = {},
) {
  const childEnvironment = { ...environment };
  delete childEnvironment.LCT_RELAY_STDOUT_COLOR;
  delete childEnvironment.LCT_RELAY_STDERR_COLOR;
  delete childEnvironment.LCT_SHUTDOWN_PIPE;
  if (shutdownPipe) childEnvironment.LCT_SHUTDOWN_PIPE = "1";
  if (relayStdout)
    childEnvironment.LCT_RELAY_STDOUT_COLOR = useColor(
      stdout,
      environment,
      "stdout",
    )
      ? "1"
      : "0";
  if (relayStderr)
    childEnvironment.LCT_RELAY_STDERR_COLOR = useColor(
      stderr,
      environment,
      "stderr",
    )
      ? "1"
      : "0";
  return childEnvironment;
}

export function createProcessManager({ shutdownTimeoutMs = 15_000 } = {}) {
  const log = createConsoleLogger("Runtime");
  const children = new Set();
  const cleanups = new Set();
  const diagnostics = new Map();
  let stopping = false;
  const shutdownRequests = new Map();
  let completionLogged = false;
  let shutdownFailed = false;
  let forceRequested = false;
  const isWindows = process.platform === "win32";

  function killTree(child, signal) {
    if (!child.pid) return;
    if (isWindows) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      // taskkill이 지연되어도 다른 구성 요소의 정리와 로그 출력을 막지 않는다.
      execFile(
        "taskkill.exe",
        ["/pid", String(child.pid), "/t", "/f"],
        { windowsHide: true, timeout: 5_000 },
        (error) => {
          if (!error || child.exitCode !== null || child.signalCode !== null)
            return;
          try {
            if (child.kill()) return;
          } catch {}
          log.error(`${child.managedLabel} 강제 종료 실패`);
        },
      );
    } else {
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") log.error(error.message);
      }
    }
  }

  function finishIfStopped() {
    if (!stopping || children.size || completionLogged) return;
    completionLogged = true;
    if (shutdownFailed)
      log.warn("구성 요소 종료 완료 · 정상 종료되지 않은 항목 있음");
    else log.info("구성 요소 종료 완료");
  }

  function markShutdownFailure(exitCode = 1) {
    if (!stopping) return;
    shutdownFailed = true;
    // 이미 기록한 오류나 사용자 중단 종료 코드를 덮어쓰지 않는다.
    if (!process.exitCode) process.exitCode = exitCode;
  }

  function forceChildStop(child) {
    const request = shutdownRequests.get(child);
    if (!children.has(child) || !request || request.forced) return;
    request.forced = true;
    clearTimeout(request.timer);
    markShutdownFailure();
    killTree(child, "SIGKILL");
  }

  function requestChildStop(child) {
    if (!children.has(child)) return Promise.resolve();
    const previous = shutdownRequests.get(child);
    if (previous) {
      if (previous.forced) markShutdownFailure();
      return previous.promise;
    }
    let resolveClosed;
    const promise = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    // Windows SIGTERM은 정상 종료 신호가 아니므로 관리 서비스에는 stdin EOF를 전달한다.
    const timer = setTimeout(() => {
      log.warn(`정상 종료 제한 시간 초과 · ${child.managedLabel} 강제 종료`);
      forceChildStop(child);
    }, shutdownTimeoutMs);
    shutdownRequests.set(child, {
      timer,
      promise,
      resolveClosed,
      forced: false,
    });
    if (child.managedShutdownPipe) child.stdin.end();
    else if (!isWindows) killTree(child, "SIGTERM");
    // Windows 콘솔의 Ctrl+C는 연결된 외부 도구에도 전달된다. 응답이 없을 때만 강제 종료한다.
    return promise;
  }

  function stop(exitCode = 0) {
    if (stopping) return;
    stopping = true;
    if (exitCode !== 0 || !process.exitCode) process.exitCode = exitCode;
    if (exitCode !== 0) for (const reveal of diagnostics.values()) reveal();
    if (children.size || cleanups.size) log.info("구성 요소 종료 중");
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch (error) {
        markShutdownFailure();
        log.error(`종료 리소스 정리 실패 · ${error?.message ?? String(error)}`);
      }
    }
    cleanups.clear();
    for (const child of [...children].reverse()) requestChildStop(child);
    finishIfStopped();
  }

  function forceRemainingChildren() {
    if (forceRequested || completionLogged || !children.size) return;
    forceRequested = true;
    markShutdownFailure(130);
    log.warn("종료 요청 재입력 · 남은 구성 요소 강제 종료");
    for (const child of children) forceChildStop(child);
  }

  function spawnManaged(
    args,
    directory,
    env = process.env,
    executable = process.execPath,
    stdio = "inherit",
    { shutdownPipe = false, label = directory } = {},
  ) {
    if (stopping) throw new Error("Execution cancelled");
    const detached = !isWindows || shutdownPipe;
    const baseStdio = Array.isArray(stdio) ? [...stdio] : [stdio, stdio, stdio];
    if (shutdownPipe) baseStdio[0] = "pipe";
    // Windows에서 detached + windowsHide 조합은 콘솔 핸들 상속이 깨질 수 있어 파이프로 중계한다.
    const relayStdout = isWindows && detached && baseStdio[1] === "inherit";
    const relayStderr = isWindows && detached && baseStdio[2] === "inherit";
    if (relayStdout) baseStdio[1] = "pipe";
    if (relayStderr) baseStdio[2] = "pipe";
    const child = spawn(executable, args, {
      cwd: resolve(projectRoot, directory),
      stdio: baseStdio,
      env: managedChildEnvironment(env, {
        shutdownPipe,
        relayStdout,
        relayStderr,
      }),
      // 관리 서비스의 콘솔 Ctrl+C 중복 수신을 막고 명시적인 종료 요청만 전달한다.
      detached,
      windowsHide: true,
    });
    if (relayStdout) child.stdout?.pipe(process.stdout, { end: false });
    if (relayStderr) child.stderr?.pipe(process.stderr, { end: false });
    child.managedShutdownPipe = shutdownPipe;
    child.managedLabel = label;
    if (shutdownPipe) child.stdin.on("error", () => {});
    children.add(child);
    child.once("close", (code, signal) => {
      children.delete(child);
      diagnostics.delete(child);
      const requested = shutdownRequests.get(child);
      if (requested) {
        // 자체 정상 종료 프로토콜을 가진 서비스는 성공 코드로 끝나야 한다.
        if (
          stopping &&
          shutdownPipe &&
          !requested.forced &&
          (code !== 0 || signal)
        ) {
          markShutdownFailure();
          log.warn(`${label} 종료 실패 (${signal ?? code})`);
        }
        clearTimeout(requested.timer);
        shutdownRequests.delete(child);
        requested.resolveClosed();
      }
      finishIfStopped();
    });
    return child;
  }

  function run(args, directory, env, label = directory) {
    return new Promise((resolveRun, rejectRun) => {
      const logger = createConsoleLogger(label);
      const child = spawnManaged(
        args,
        directory,
        env,
        process.execPath,
        ["ignore", "pipe", "pipe"],
        { label },
      );
      const showDiagnostics = captureToolOutput(child, logger, {
        isStopping: () => stopping,
        environment: env,
      });
      child.once("error", rejectRun);
      child.once("close", (code, signal) => {
        if (code === 0) resolveRun();
        else {
          if (!stopping) showDiagnostics();
          rejectRun(new Error(`${label}: 작업 실패 (${signal ?? code})`));
        }
      });
    });
  }

  function startService(
    args,
    directory,
    {
      env,
      executable,
      label = directory,
      quietOnShutdown = false,
      shutdownPipe = false,
      restartable = false,
    } = {},
  ) {
    const logger = createConsoleLogger(
      label === "Cloudflare Tunnel" ? "Cloudflare" : label,
    );
    const external = quietOnShutdown || label === "Dashboard";
    const child = spawnManaged(
      args,
      directory,
      env,
      executable,
      external ? ["ignore", "pipe", "pipe"] : "inherit",
      {
        shutdownPipe,
        label: label === "Cloudflare Tunnel" ? "Cloudflare" : label,
      },
    );
    const showDiagnostics = external
      ? captureToolOutput(child, logger, {
          liveErrors: true,
          isStopping: () => stopping,
          environment: env,
        })
      : () => {};
    if (external) diagnostics.set(child, showDiagnostics);
    let failureReported = false;
    function failed(reason) {
      if (stopping || child.expectedStop || failureReported) return;
      failureReported = true;
      showDiagnostics();
      logger.error(restartable ? reason + " · 변경 대기 중" : reason);
      if (!restartable) stop(1);
    }
    child.stopForRestart = () => {
      if (!restartable) throw new Error("Service is not restartable");
      child.expectedStop = true;
      return requestChildStop(child);
    };
    child.once("error", (error) => failed(error.message));
    child.once("close", (code, signal) =>
      failed(`서비스 비정상 종료 (${signal ?? code})`),
    );
    return child;
  }

  process.on("SIGINT", () => {
    if (stopping) forceRemainingChildren();
    else stop();
  });
  // 중복 SIGTERM은 정상 정리의 유예 시간을 단축하지 않는다.
  process.on("SIGTERM", () => stop());
  return {
    run,
    startService,
    spawnManaged,
    stop,
    isStopping: () => stopping,
    onStop: (cleanup) => {
      if (stopping) cleanup();
      else cleanups.add(cleanup);
    },
  };
}
