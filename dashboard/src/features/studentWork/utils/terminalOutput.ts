import type { WorkSnapshot } from "../../../shared/types/dashboard";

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
  // 출력 시각과 셸 종류에 관계없이 동일한 ID 집합에서는 번호와 순서를 유지한다.
  const options =
    hasTranscript && executions.length > 1
      ? [...executions]
          .sort((first, second) =>
            first.executionId.localeCompare(second.executionId),
          )
          .map(({ executionId }, index) => ({
            id: executionId,
            label: `Terminal ${index + 1}`,
          }))
      : [];
  return {
    count: executions.length,
    selectedId: selected?.executionId ?? "",
    visibleRecords: selected ? [selected] : executions,
    options,
  };
}

// 기록의 정렬이나 수신 시각만 바뀌어도 변경 알림이 발생하지 않도록 한다.
export function getTerminalVersion(
  records: WorkSnapshot["terminalExecutions"],
): string {
  return JSON.stringify(
    [...(records ?? [])]
      .sort((first, second) =>
        first.executionId.localeCompare(second.executionId),
      )
      .map(({ executionId, shellName, command, output, exitCode }) => [
        executionId,
        shellName,
        command,
        output,
        exitCode,
      ]),
  );
}

export type TerminalNotice = "changed" | "output" | "empty" | "unknown";

export function getTerminalNotice({
  records,
  coverage,
  live,
  visible,
  hasViewed,
  version,
  seenVersion,
}: {
  records: WorkSnapshot["terminalExecutions"];
  coverage: WorkSnapshot["terminalCoverage"];
  live: boolean;
  visible: boolean;
  hasViewed: boolean;
  version: string;
  seenVersion: string;
}): TerminalNotice | null {
  if (!live) return null;
  const hasOutput = Boolean(
    records?.some((record) => cleanTerminalOutput(record.output).trim()),
  );
  const coverageKnown = coverage === "none" || coverage === "integrated";
  // 미수집 상태에서는 터미널 탭을 열거나 확인한 이후에도 해소될 때까지 지속적으로 표시한다.
  if (!hasOutput && !coverageKnown) return "unknown";
  if (visible) return null;
  if (version !== seenVersion) return "changed";
  if (hasViewed) return null;
  return hasOutput ? "output" : "empty";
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
