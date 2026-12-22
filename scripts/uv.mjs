import { projectRoot, pythonComponent } from "./project-paths.mjs";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

export function findUv({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  spawn = spawnSync,
} = {}) {
  const executable = platform === "win32" ? "uv.exe" : "uv";
  const candidates = [
    executable,
    join(home, ".local", "bin", executable),
    join(home, ".cargo", "bin", executable),
  ];
  if (env.UV_INSTALL_DIR) candidates.push(join(env.UV_INSTALL_DIR, executable));
  return [...new Set(candidates)].find(
    (command) =>
      spawn(command, ["--version"], { stdio: "ignore", env }).status === 0,
  );
}

export async function ensureUv({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  spawn = spawnSync,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  confirm = askConsent,
} = {}) {
  const existing = findUv({ platform, home, env, spawn });
  if (existing) {
    console.log("uv가 이미 설치되어 있습니다.");
    return existing;
  }
  if (!["win32", "darwin", "linux"].includes(platform) || !interactive) {
    throw new Error(
      "uv is required. Install it from https://docs.astral.sh/uv/getting-started/installation/ and rerun setup.",
    );
  }
  if (!(await confirm()))
    throw new Error("uv installation declined. Setup cancelled.");

  // 설치 위치를 고정하여 현재 터미널의 PATH 갱신 여부와 무관하게 실행한다.
  const installDirectory = join(home, ".local", "bin");
  const installerEnv = { ...env, UV_INSTALL_DIR: installDirectory };
  const [command, args] =
    platform === "win32"
      ? [
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "$ErrorActionPreference = 'Stop'; irm https://astral.sh/uv/install.ps1 | iex",
          ],
        ]
      : [
          "sh",
          [
            "-c",
            'installer=$(mktemp) || exit 1; trap \'rm -f "$installer"\' EXIT; curl -fsSL https://astral.sh/uv/install.sh -o "$installer" && sh "$installer"',
          ],
        ];
  const result = spawn(command, args, { stdio: "inherit", env: installerEnv });
  if (result.error || result.status !== 0)
    throw new Error(
      `uv installation failed: ${result.error?.message ?? result.status}`,
    );
  // 설치한 실행 파일을 직접 검증하여 PATH를 수정하지 않는다.
  const installed = join(
    installDirectory,
    platform === "win32" ? "uv.exe" : "uv",
  );
  if (spawn(installed, ["--version"], { stdio: "ignore", env }).status !== 0) {
    throw new Error("uv installation could not be verified.");
  }
  console.log("uv 설치가 완료되었습니다.");
  return installed;
}

async function askConsent() {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await prompt.question(
      "uv is not installed. Would you like to install uv? [y/N]: ",
    );
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
}

// 설치된 가상환경을 직접 사용하여 실행 시 uv 재탐색을 생략한다.
export function resolvePythonExecutable({
  platform = process.platform,
  pathExists = existsSync,
  spawn = spawnSync,
} = {}) {
  const pythonExecutable = join(
    projectRoot,
    pythonComponent,
    ".venv",
    ...(platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]),
  );
  if (!pathExists(pythonExecutable)) {
    throw new Error("Run npm run setup first.");
  }
  const result = spawn(pythonExecutable, ["--version"], { stdio: "ignore" });
  if (result.error || result.status !== 0) {
    throw new Error("Python environment unavailable. Run npm run setup first.");
  }
  return pythonExecutable;
}
