import type { WorkSnapshot } from "../../../shared/types/dashboard";

type TerminalExecution = NonNullable<
  WorkSnapshot["terminalExecutions"]
>[number];

// 탭의 선택 상태는 터미널 ID로 유지하고, 종료된 터미널은 최신 기록으로 대체한다.
export function getTerminalView(
  records: WorkSnapshot["terminalExecutions"],
  preferredId: string,
) {
  const executions = [...(records ?? [])].sort(
    (first, second) => Date.parse(first.at) - Date.parse(second.at),
  );
  const hasTranscript = executions.some((record) => record.transcript);
  const selected = hasTranscript
    ? (executions.find((record) => record.executionId === preferredId) ??
      executions.at(-1))
    : undefined;
  const names = new Map<string, TerminalExecution[]>();
  for (const execution of executions) {
    const name = execution.shellName || "Terminal";
    const matching = names.get(name) ?? [];
    matching.push(execution);
    names.set(name, matching);
  }
  const labels = new Map<string, string>();
  // 동일한 이름의 터미널도 입력 시각 순서가 바뀌면 번호가 뒤섞이지 않도록 구분한다.
  for (const [name, matching] of names) {
    matching.sort((first, second) =>
      first.executionId.localeCompare(second.executionId),
    );
    matching.forEach((execution, index) =>
      labels.set(
        execution.executionId,
        matching.length > 1 ? `${name} ${index + 1}` : name,
      ),
    );
  }
  return {
    count: executions.length,
    selectedId: selected?.executionId ?? "",
    visibleRecords: selected ? [selected] : executions,
    options:
      hasTranscript && executions.length > 1
        ? executions.map(({ executionId }) => ({
            id: executionId,
            label: labels.get(executionId) ?? "Terminal",
          }))
        : [],
  };
}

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
