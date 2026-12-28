import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

test(
  "actual Node watch mode ignores file-watching messages and completes student snapshot, survey and token work",
  { timeout: 35000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "lct-worker-watch-"));
    const fixture = fileURLToPath(
      new URL("../../test-support/watchWorkerProbe.js", import.meta.url),
    );
    const child = spawn(
      process.execPath,
      ["--watch", "--use-system-ca", fixture, directory],
      {
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const closed = once(child, "close");
    let output = "";
    let timer;
    try {
      await new Promise((resolve, reject) => {
        const receive = (chunk) => {
          output += chunk.toString();
          if (output.includes("LCT_WATCH_WORKERS_FAILED"))
            reject(new Error(output));
          else if (output.includes("LCT_WATCH_WORKERS_OK")) resolve();
        };
        child.stdout.on("data", receive);
        child.stderr.on("data", receive);
        child.once("error", reject);
        child.once("exit", (code) =>
          reject(new Error(`Watch process exited (${code})\n${output}`)),
        );
        timer = setTimeout(
          () => reject(new Error(`Watch verification timed out\n${output}`)),
          25000,
        );
      });
      assert.match(output, /LCT_WATCH_WORKERS_OK/);
    } finally {
      clearTimeout(timer);
      // 감시 부모와 자식 프로세스를 모두 종료하여 Windows에서도 테스트가 남지 않도록 한다.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32")
          spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
        else {
          try {
            process.kill(-child.pid, "SIGTERM");
          } catch {}
        }
      }
      await closed.catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  },
);
