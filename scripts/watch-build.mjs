import { watch } from "node:fs";
import { resolve } from "node:path";
import { createConsoleLogger } from "./console.mjs";
import { projectRoot } from "./project-paths.mjs";

// 여러 저장 이벤트를 하나의 빌드로 합치고 실행 중의 변경은 다음 빌드로 처리한다.
export function watchBuild({
  paths,
  directory,
  build,
  label,
  processes,
  successMessage = "변경 사항 빌드 완료",
}) {
  const log = createConsoleLogger(label);
  let timer;
  let running = false;
  let pending = false;
  let closed = false;
  async function runBuild() {
    if (closed || processes.isStopping() || running) return;
    running = true;
    pending = false;
    try {
      await build();
      if (!processes.isStopping()) log.info(successMessage);
    } catch (error) {
      if (!processes.isStopping()) log.error(`${error.message} · 변경 대기 중`);
    } finally {
      running = false;
      if (pending && !closed) schedule();
    }
  }
  function schedule() {
    if (closed) return;
    pending = true;
    clearTimeout(timer);
    if (!running) timer = setTimeout(runBuild, 250);
  }
  const watchers = [];
  function close() {
    closed = true;
    clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  }
  processes.onStop(close);
  try {
    for (const { path, recursive = false, files } of paths) {
      const watcher = watch(
        resolve(projectRoot, directory, path),
        { recursive },
        (_event, filename) => {
          if (!files || !filename || files.includes(filename)) schedule();
        },
      );
      watcher.on("error", (error) => {
        if (closed || processes.isStopping()) return;
        log.error(`변경 감시 실패: ${error.message}`);
        processes.stop(1);
      });
      watchers.push(watcher);
    }
  } catch (error) {
    close();
    throw error;
  }
  return close;
}
