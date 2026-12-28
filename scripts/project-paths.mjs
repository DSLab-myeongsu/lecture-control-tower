import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = fileURLToPath(new URL("../", import.meta.url));
export const nodeComponents = [
  "server",
  "dashboard",
  "extension/vscode-extension",
  "extension/chrome-extension",
];

// npm의 JavaScript 진입점을 직접 실행하기 위한 경로 확인
export function resolveReportVenvPython(reportDirectory) {
  const candidates =
    process.platform === "win32"
      ? ["Scripts/python.exe", "bin/python"]
      : ["bin/python", "Scripts/python.exe"];
  for (const relative of candidates) {
    const full = join(reportDirectory, ".venv", relative);
    if (existsSync(full)) return full;
  }
  return null;
}

export function resolveNpmCli(npmCliPath = process.env.npm_execpath) {
  if (!npmCliPath || !existsSync(npmCliPath)) {
    throw new Error(
      "Run npm run setup, build, dev, start or test through npm.",
    );
  }
  return npmCliPath;
}
