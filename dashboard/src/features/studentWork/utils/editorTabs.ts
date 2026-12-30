// 닫기 동작은 대시보드의 탭 상태만 변경하고 수강생의 편집기에는 전송하지 않는다.
export function closeEditorTabs(
  visibleTabs: string[],
  currentFile: string | undefined,
  selectionRevision: number,
  fileToClose?: string,
) {
  const remainingTabs =
    fileToClose === undefined
      ? []
      : visibleTabs.filter((file) => file !== fileToClose);
  const changesSelection =
    fileToClose === undefined || fileToClose === currentFile;
  return {
    remainingTabs,
    ...(changesSelection
      ? {
          closedAll: remainingTabs.length === 0,
          manualSelection: {
            file: remainingTabs.at(-1) ?? "",
            revision: selectionRevision,
          },
        }
      : {}),
  };
}
