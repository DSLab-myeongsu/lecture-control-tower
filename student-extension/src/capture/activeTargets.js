const { fileName } = require("./officialEvidence");

// 현재 관찰 가능한 오류 대상만 모아 선택 로직에 전달한다.
function collectActiveTargets({
  notebookFailures,
  closedNotebookFailures,
  diagnosticTargets,
  evidence,
}) {
  const notebookTargets = [...notebookFailures].map(([cell, failure]) => ({
    id: failure.id,
    kind: "notebook_error",
    file: fileName(failure.notebook.uri),
    cellIndex: cell.index,
  }));
  const closedTargets = [...closedNotebookFailures.values()].flatMap(
    (failures) => [...failures.values()],
  );
  return [
    ...diagnosticTargets.values(),
    ...notebookTargets,
    ...closedTargets,
    ...evidence.activeRuntimeTargets(),
  ].filter((target) => target.id);
}

module.exports = { collectActiveTargets };
