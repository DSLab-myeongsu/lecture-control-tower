export function cleanTerminalOutput(value: string): string {
  const controlStrings =
    /(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/g;
  const escapeSequences =
    /(?:\x1b\[|\x9b)[0-?]*[ -/]*(?:[@-~]|$)|\x1b[ -/]*[0-~]/g;
  return value
    .replace(controlStrings, "")
    .replace(escapeSequences, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

// PowerShell 프롬프트의 누락 부분만 복원하고 일반 출력은 유지한다.

export function formatTerminalExecution(record: {
  command?: string;
  cwd?: string;
  shellName?: string;
  output: string;
  exitCode?: number | null;
}) {
  const output = cleanTerminalOutput(record.output);
  const command = cleanTerminalOutput(record.command ?? "");
  const isPowerShell = /powershell|pwsh/i.test(record.shellName ?? "");
  const workingDirectory = (record.cwd ?? "").replace(/^[a-z]:/, (drive) =>
    drive.toUpperCase(),
  );
  const basePrompt = workingDirectory
    ? `${isPowerShell ? "PS " : ""}${workingDirectory}>`
    : "";
  const trailingPrompt =
    isPowerShell && record.exitCode != null && basePrompt
      ? /(?:^|\n)(\([\w. -]+\))[ \t]*(?:PS [^\r\n>]+>[ \t]*)?\s*$/.exec(output)
      : null;
  const environmentPrefix = trailingPrompt ? `${trailingPrompt[1]} ` : "";
  const prompt = `${environmentPrefix}${basePrompt}`;
  return {
    commandLine: command ? `${prompt ? `${prompt} ` : ""}${command}` : "",
    output: trailingPrompt
      ? output.slice(0, trailingPrompt.index) +
        (trailingPrompt[0].startsWith("\n") ? "\n" : "") +
        prompt
      : output,
  };
}
