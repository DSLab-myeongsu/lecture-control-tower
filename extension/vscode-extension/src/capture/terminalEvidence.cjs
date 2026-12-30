const { stripVTControlCharacters } = require("node:util");

const OMITTED_OUTPUT = "[... terminal output omitted ...]";

// Shell Integration의 통합 출력에서 오류 메시지 후보와 원문 위치만 식별한다.
function terminalErrorLines(output) {
  if (typeof output !== "string" || !output.trim()) return [];
  const errorMessagePatterns = [
    /^(?:E\s+)?(?:[\w.$]+\.)?(?:[\w$]*(?:Error|Exception|Fatal|Fault|Panic)|Error|Exception)\s*:\s*\S/i,
    // Node.js의 코드가 포함된 예외와 링커의 파일 위치가 포함된 오류.
    /^(?:[\w.$]+)?(?:Error|Exception)\s+\[(?:ERR|E)_[A-Z0-9_]+\]\s*:\s*\S/i,
    /^.{1,500}:\s*(?:undefined reference to|unresolved external symbol)\s+\S/i,
    /^.{1,500}:\s*(?:fatal\s+)?error\s+LNK\d+\s*:\s*\S/i,
    // Java JVM의 미처리 예외와 .NET의 미처리 예외 형식.
    /^Exception in thread "[^"\r\n]+"\s+(?:[\w$]+\.)*[\w$]*(?:Exception|Error)(?:\s*:\s*\S.*)?$/i,
    /^Unhandled exception\.\s+(?:[\w$]+\.)*[\w$]*(?:Exception|Error)(?:\s*:\s*\S.*)?$/i,

    /^E\s+assert\s+\S/,
    /^(?:uncaught(?:\s+exception)?|unhandled(?:\s+exception|\s+rejection)?|fatal(?:\s+error)?|panic)\b(?:\s*[:\[]|\s+)\s*\S/i,
    /^failed(?:\s+to\s+|\s*:\s*)\S/i,
    /^error\s*:\s*\S/i,
    /^(?:\[error\]|\[fatal\]|npm (?:err!|error)|error(?:\[[A-Z0-9]+\]|\s+[A-Z]+\d+))\s*[: ]*\S/i,
    /^.+?:\d+(?::\d+)?:\s*(?:fatal\s+)?error\b\s*[: ]*\S/i,

    /^.+?\(\d+(?:,\d+)*\):\s*(?:fatal\s+)?error\b\s*[: ]*\S/i,
    // 실행 파일 탐색 및 런처 실패는 Traceback 없이도 직접 오류 근거가 된다.
    /^Python was not found(?:;\s*run without arguments to install from the Microsoft Store\b.*|[.!]?)$/i,
    /^No (?:suitable|installed) Python(?: (?:runtime|installation))?(?: was)? found[.!]?(?:\s.*)?$/i,
    /^No Python at ['"].+?['"][.!]?$/i,
    /^(?:Fatal error in launcher:\s*)?Unable to create process using\s+\S.+/i,
    /^(?:\/usr\/bin\/)?env:\s*.+?:\s*(?:No such file or directory|Permission denied|not found)[.!]?$/i,
    /^(?:[^:\s]+:\s*)?[^:\s]+:\s*(?:command not found|bad interpreter:\s*(?:No such file or directory|Permission denied))[.!]?$/i,
    /^The system cannot find the (?:file|path) specified[.!]?$/i,
    /^JAVA_HOME (?:is not set|is set to an invalid directory)\b/i,
    /^(?:[^:]+:\s*)?the term ['"].+?['"] is not recognized as the name of a cmdlet\b/i,
    /^['"].+?['"] is not recognized as an internal or external command\b/i,
    /^(?:[^:]+:\s*)?(?:용어|명령).*?(?:cmdlet|실행할 수 있는 프로그램).*?인식되지 않/i,
    /^.+?\s*:\s*(?:cannot bind argument to parameter|cannot find path|cannot be loaded because running scripts is disabled)\b/i,
    /^(?:bash|sh|zsh|powershell|pwsh|python(?:3)?|node|git|gcc|clang):\s*.+(?:not found|no such file|permission denied|cannot|failed|error)\b/i,

    /^["']?(?:(?:[A-Z]:)?[\\/](?:[^:\r\n"']*[\\/])?)?(?:bash|sh|dash|zsh|fish|powershell|pwsh|python(?:3(?:\.\d+)?)?|node)(?:\.exe)?["']?:\s*.*(?:\b(?:not found|no such file|permission denied|cannot|can't open file)\b|\bfailed\s+(?:to|because)\b|\b(?:failed|(?:fatal\s+)?error)\s*:)/i,

    /^(?:(?:[A-Z]:)?[^:\r\n]+):\s*(?:line\s+)?\d+:\s*(?:[^:\r\n]+:\s*)?(?:command not found|not found|no such file or directory|permission denied|bad substitution|syntax error(?:\s*[:(].*)?)\s*[.!]?$/i,

    /^(?:curl(?:\.exe)?):\s*\([1-9]\d{0,2}\)\s+\S/i,

    /^ERROR\s+\d{4,5}\s+\([0-9A-Z]{5}\):\s*\S/i,
    /^(?:psql|mysql|mariadb):\s*(?:error|fatal):\s*\S/i,
    /^(?:command not found|permission denied|segmentation fault|access is denied|no such file or directory|cannot find (?:module|path)|undefined reference to)\b/i,
    /^(?:[^:]+:\s*)?(?:명령을 찾을 수 없습니다|액세스가 거부되었습니다|오류\s*:|실패\s*:)/,
  ];
  // 동일 실행의 원문 위치를 남겨 주변 출력을 검증할 수 있게 한다.
  const lines = Array.from(output.matchAll(/[^\r\n]+/g), (match) => ({
    text: match[0].trim(),
    offset: match.index + match[0].indexOf(match[0].trim()),
  }));
  let tracebackObserved = false;
  return lines.filter(({ text }) => {
    const line = stripVTControlCharacters(text).trim();
    if (line === OMITTED_OUTPUT) {
      tracebackObserved = false;
      return false;
    }
    // 오류 건수나 상태 요약은 개별 명령 실패의 원인이 아니다.

    if (
      /^(?:(?:\[error\]|errors?|failures?|failed)\s*[:=]\s*)?(?:\d+\s+(?:errors?|failures?|failed|warnings?)(?:\s+(?:found|detected|occurred|reported))?|(?:no|zero)\s+(?:errors?|failures?)(?:\s+(?:found|detected|occurred|reported))?)[.!]?$/i.test(
        line,
      ) ||
      /^(?:errors?|failures?)\s*[:=]\s*\d+[.!]?$/i.test(line)
    )
      return false;
    if (/^Traceback \(most recent call last\):$/.test(line))
      tracebackObserved = true;
    // 메시지 없는 Python 예외는 traceback 또는 명시적 실패 표시와 함께 식별한다.

    const bareException =
      /^(?:E\s+)?(?:AssertionError|KeyboardInterrupt|NotImplementedError|StopIteration|EOFError|ValueError|TypeError|RuntimeError|ZeroDivisionError)$/;
    return (
      errorMessagePatterns.some((pattern) => pattern.test(line)) ||
      (bareException.test(line) && (tracebackObserved || /^E\s+/.test(line)))
    );
  });
}

// 줄 단위로 원문을 보존하고, 떨어진 구간에는 누락 표시를 삽입한다.
function compactTerminalOutput(value, limit) {
  const output = String(value ?? "").replace(/\r\n?/g, "\n");
  if (output.length <= limit)
    return { output, truncated: output.includes(OMITTED_OUTPUT) };
  const lines = output.split("\n");
  const selected = new Set();
  let used = OMITTED_OUTPUT.length;
  // 선택된 줄의 길이와 구간 사이 누락 표시를 함께 계산한다.
  function add(index, ceiling = limit) {
    if (index < 0 || index >= lines.length || selected.has(index)) return false;
    const before = selected.has(index - 1) || index === 0;
    const after = selected.has(index + 1) || index === lines.length - 1;
    const delta =
      lines[index].length +
      1 +
      (before === after ? (before ? -1 : 1) * (OMITTED_OUTPUT.length + 1) : 0);
    if (used + delta > ceiling) return false;
    selected.add(index);
    used += delta;
    return true;
  }
  // 시작과 끝을 확보하되, 긴 한 줄 때문에 나머지 구간을 포기하지 않는다.
  for (
    let index = 0;
    index < lines.length && add(index, Math.floor(limit * 0.2));
    index++
  );
  const tailBudget = used + Math.floor(limit * 0.3);
  for (
    let index = lines.length - 1;
    index >= 0 && add(index, tailBudget);
    index--
  );
  const errorOffsets = new Set(
    terminalErrorLines(output).map((line) => line.offset),
  );
  const errorIndices = [];
  let offset = 0;
  lines.forEach((line, index) => {
    if (errorOffsets.has(offset + line.indexOf(line.trim())))
      errorIndices.push(index);
    offset += line.length + 1;
  });
  // 앞뒤 오류를 번갈아 선택하고, 오류 주변의 원래 실행 문맥도 보존한다.
  const priority = [];
  for (
    let first = 0, last = errorIndices.length - 1;
    first <= last;
    first++, last--
  ) {
    priority.push(errorIndices[first]);
    if (first < last) priority.push(errorIndices[last]);
  }
  // 복구 및 재시도 결과도 오류 메시지와 함께 보존한다.
  const recoveryIndices = lines.flatMap((line, index) =>
    /\b(?:recover(?:ed|y)|retry|retried|resolved|success(?:ful(?:ly)?)?|handled|fallback|passed|completed|exit code)\b|복구|재시도|성공|해결/i.test(
      line,
    )
      ? [index]
      : [],
  );
  for (const index of priority) add(index, Math.floor(limit * 0.75));
  for (const index of recoveryIndices) add(index, Math.floor(limit * 0.9));
  for (const index of priority) add(index);
  for (const distance of [1, 2, 3]) {
    for (const index of priority) {
      add(index - distance);
      add(index + distance);
    }
  }
  // 오류가 없는 출력에도 시작·끝 문맥의 남은 공간을 이용한다.
  for (let index = 0; index < lines.length; index++) {
    if (!selected.has(index) && !add(index)) break;
  }
  const rendered = [];
  let previous = -1;
  for (const index of [...selected].sort((first, second) => first - second)) {
    if (index > previous + 1) rendered.push(OMITTED_OUTPUT);
    rendered.push(lines[index]);
    previous = index;
  }
  if (previous < lines.length - 1) rendered.push(OMITTED_OUTPUT);
  const compacted = rendered.join("\n");
  return {
    output: compacted.length <= limit ? compacted : OMITTED_OUTPUT,
    truncated: true,
  };
}

// 같은 실행에서만 제한된 오류 중심 출력을 유지하고 미완성 줄은 별도로 처리한다.
function createTerminalOutputCapture(limit = 24000) {
  let completeOutput = "",
    pendingLine = "",
    oversizedLine = false,
    truncated = false;
  return {
    append(value) {
      let chunk = String(value ?? "");
      if (oversizedLine) {
        const newline = chunk.indexOf("\n");
        if (newline === -1) return;
        oversizedLine = false;
        chunk = chunk.slice(newline + 1);
      }
      const combined = pendingLine + chunk;
      const newline = combined.lastIndexOf("\n");
      if (newline >= 0) {
        const compacted = compactTerminalOutput(
          completeOutput + combined.slice(0, newline + 1),
          limit,
        );
        completeOutput = compacted.output;
        if (!completeOutput.endsWith("\n")) completeOutput += "\n";
        truncated ||= compacted.truncated;
      }
      pendingLine = combined.slice(newline + 1);
      if (pendingLine.length > limit) {
        pendingLine = "";
        oversizedLine = truncated = true;
        const compacted = compactTerminalOutput(
          completeOutput + OMITTED_OUTPUT + "\n",
          limit,
        );
        completeOutput = compacted.output;
        if (!completeOutput.endsWith("\n")) completeOutput += "\n";
      }
    },
    snapshot() {
      const compacted = compactTerminalOutput(
        completeOutput + pendingLine,
        limit,
      );
      return {
        output: compacted.output,
        truncated: truncated || compacted.truncated,
      };
    },
  };
}

module.exports = {
  terminalErrorLines,
  compactTerminalOutput,
  createTerminalOutputCapture,
  OMITTED_OUTPUT,
};
