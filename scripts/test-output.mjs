export function summarizeTestOutput(output, succeeded) {
  const lines = output.split(/\r?\n/);
  const summary = lines.filter((line) =>
    /^ℹ (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/.test(
      line,
    ),
  );
  if (!summary.length) return output.trim();
  if (succeeded) return summary.join("\n");
  const failureStart = lines.findIndex((line) =>
    line.startsWith("✖ failing tests:"),
  );
  // 테스트 실행기 자체 오류 등 요약할 수 없는 실패는 전체 진단을 보존한다.
  if (failureStart < 0) return output.trim();
  const failures = lines.slice(failureStart);
  // 파일 로딩 실패의 실제 예외는 spec reporter의 요약 앞에 출력된다.
  const fileFailure = failures.some((line) => line.trim() === "'test failed'");
  const summaryStart = lines.findIndex((line) => /^ℹ tests\b/.test(line));
  const diagnostics =
    fileFailure && summaryStart >= 0
      ? lines
          .slice(0, summaryStart)
          .filter((line) => !/^\s*[✔✖ℹ▶]\s|^>/.test(line))
          .join("\n")
          .trim()
      : "";
  return [
    ...summary,
    "",
    ...(diagnostics ? [diagnostics, ""] : []),
    ...failures,
  ]
    .join("\n")
    .trim();
}
