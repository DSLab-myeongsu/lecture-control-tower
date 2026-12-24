import { existsSync } from "node:fs";
import { win32 } from "node:path";

export function installDevelopmentExtension({
  packagePath, spawnSync, platform = process.platform,
  environment = process.env, pathExists = existsSync,
}) {
  const isWindows = platform === "win32";
  const cleanEnvironment = { ...environment };
  // 기존 VS Code 인스턴스의 CLI 환경을 상속하지 않는다.
  for (const key of Object.keys(cleanEnvironment)) {
    if (/^(VSCODE_|ELECTRON_RUN_AS_NODE$)/i.test(key)) delete cleanEnvironment[key];
  }
  const configuredExecutable = environment.LCT_CODE_EXE;
  const candidates = isWindows ? [
    configuredExecutable && /\.exe$/i.test(configuredExecutable)
      ? win32.join(win32.dirname(configuredExecutable), "bin", "code.cmd") : configuredExecutable,
    ...[environment.LOCALAPPDATA && win32.join(environment.LOCALAPPDATA, "Programs"), environment.ProgramFiles, environment["ProgramFiles(x86)"]]
      .filter(Boolean).map(directory => win32.join(directory, "Microsoft VS Code", "bin", "code.cmd")),
  ] : [configuredExecutable, ...(platform === "darwin" ? ["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"] : [])];
  // 공식 CLI 런처가 설치 버전에 맞는 내부 경로를 결정하도록 한다.
  const executable = candidates.filter(Boolean).find(pathExists) ||
    (configuredExecutable && !/\.exe$/i.test(configuredExecutable) ? configuredExecutable : (isWindows ? "code.cmd" : "code"));
  return spawnSync(executable, ["--install-extension", packagePath, "--force"], {
    env: cleanEnvironment, stdio: "inherit", windowsHide: true,
  });
}
