import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { projectRoot } from "./project-paths.mjs";
import { createConsoleLogger, isVerbose } from "./console.mjs";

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

export function createProcessManager() {
  const log = createConsoleLogger("Runtime");
  const children = new Set();
  const cleanups = new Set();
  const diagnostics = new Map();
  let stopping = false;
  let forceKillTimer = null;
  const isWindows = process.platform === "win32";

  function killTree(child, signal) {
    if (!child.pid) return;
    if (isWindows) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const result = spawnSync(
        "taskkill.exe",
        ["/pid", String(child.pid), "/t", "/f"],
        { stdio: "ignore", windowsHide: true },
      );
      if (result.error || result.status !== 0) {
        try {
          child.kill();
        } catch {}
      }
    } else {
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") log.error(error.message);
      }
    }
  }

  function stop(exitCode = 0) {
    if (stopping) return;
    stopping = true;
    process.exitCode = exitCode;
    if (exitCode !== 0) for (const reveal of diagnostics.values()) reveal();
    if (children.size || cleanups.size) log.info("구성 요소 종료 중");
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch (error) {
        log.error(error?.message ?? String(error));
      }
    }
    const active = [...children].reverse();
    for (const child of active) killTree(child, "SIGTERM");
    if (!isWindows && active.length) {
      // 자식 프로세스 그룹이 남으면 제한 시간 후 정리한다.
      forceKillTimer = setTimeout(() => {
        for (const child of active) killTree(child, "SIGKILL");
      }, 2000);
      forceKillTimer.unref();
    }
  }

  function spawnManaged(
    args,
    directory,
    env = process.env,
    executable = process.execPath,
    stdio = "inherit",
  ) {
    if (stopping) throw new Error("Execution cancelled");
    const child = spawn(executable, args, {
      cwd: resolve(projectRoot, directory),
      stdio,
      env,
      detached: !isWindows,
      windowsHide: true,
    });
    children.add(child);
    child.once("close", () => {
      children.delete(child);
      diagnostics.delete(child);
      if (stopping && children.size === 0) {
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
          forceKillTimer = null;
        }
        log.info("구성 요소 종료 완료");
      }
    });
    return child;
  }

  function run(args, directory, env, label = directory) {
    return new Promise((resolveRun, rejectRun) => {
      const logger = createConsoleLogger(label);
      const child = spawnManaged(args, directory, env, process.execPath, [
        "ignore",
        "pipe",
        "pipe",
      ]);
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
    { env, executable, label = directory, quietOnShutdown = false } = {},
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
    );
    const showDiagnostics = external
      ? captureToolOutput(child, logger, {
          liveErrors: true,
          isStopping: () => stopping,
          environment: env,
        })
      : () => {};
    if (external) diagnostics.set(child, showDiagnostics);
    function failed(reason) {
      if (stopping) return;
      showDiagnostics();
      logger.error(reason);
      stop(1);
    }
    child.once("error", (error) => failed(error.message));
    child.once("close", (code, signal) =>
      failed(`서비스 비정상 종료 (${signal ?? code})`),
    );
    return child;
  }

  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop());
  return {
    run,
    startService,
    spawnManaged,
    stop,
    isStopping: () => stopping,
    onStop: (cleanup) => cleanups.add(cleanup),
  };
}
