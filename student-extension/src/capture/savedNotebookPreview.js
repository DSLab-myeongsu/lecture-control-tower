const { redactContent } = require("./evidence");

const text = (value) =>
  typeof value === "string"
    ? value
    : Array.isArray(value)
      ? value.filter((item) => typeof item === "string").join("")
      : "";
const boundedText = (value) => redactContent(text(value)).slice(0, 8000);

// 닫힌 Notebook은 편집기를 열지 않고 저장된 셀 중 오류 셀을 우선 수집한다.
function savedNotebookPreview(file, content, contentVersion, errorCells = []) {
  let notebook;
  try {
    notebook = JSON.parse(content);
  } catch {
    return null;
  }
  if (!Array.isArray(notebook?.cells)) return null;
  const language =
    text(
      notebook.metadata?.language_info?.name ||
        notebook.metadata?.kernelspec?.language,
    ) || "python";
  const errorIndices = notebook.cells.flatMap((cell, index) =>
    Array.isArray(cell?.outputs) &&
    cell.outputs.some((output) => output?.output_type === "error")
      ? [index]
      : [],
  );
  const indices = [
    ...new Set([
      ...errorCells,
      ...errorIndices,
      ...Array.from(
        { length: Math.min(64, notebook.cells.length) },
        (_, index) => index,
      ),
    ]),
  ]
    .filter(
      (index) =>
        Number.isInteger(index) && index >= 0 && index < notebook.cells.length,
    )
    .slice(0, 64)
    .sort((a, b) => a - b);
  const cells = indices.map((index) => {
    const cell = notebook.cells[index];
    const rawSource = text(cell?.source);
    const rawOutputs = Array.isArray(cell?.outputs) ? cell.outputs : [];
    let remainingText = 8000;
    let imageIncluded = false;
    let outputsLimited = rawOutputs.length > 4;
    // 열린 Notebook과 동일하게 오류 출력 우선, 셀 단위 텍스트·이미지 예산 적용.
    const outputs = [...rawOutputs]
      .sort(
        (first, second) =>
          Number(second?.output_type === "error") -
          Number(first?.output_type === "error"),
      )
      .slice(0, 4)
      .flatMap((output) => {
        const items = [];
        const addText = (mime, value) => {
          const raw = redactContent(text(value));
          if (!raw) return;
          const data = raw.slice(0, remainingText);
          const truncated = data.length < raw.length;
          remainingText -= data.length;
          outputsLimited ||= truncated;
          if (data)
            items.push({
              mime,
              encoding: "utf8",
              data,
              ...(truncated ? { truncated: true } : {}),
            });
        };
        if (output?.output_type === "stream")
          addText("text/plain", output.text);
        else if (output?.output_type === "error")
          addText(
            "application/vnd.code.notebook.error",
            text(output.traceback) || text(output.evalue),
          );
        else {
          addText("text/plain", output?.data?.["text/plain"]);
          for (const mime of [
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
          ]) {
            const data = text(output?.data?.[mime]);
            if (!data) continue;
            if (
              !imageIncluded &&
              data.length <= 87384 &&
              /^[A-Za-z0-9+/]+={0,2}$/.test(data) &&
              Buffer.from(data, "base64").length <= 65536
            ) {
              items.push({ mime, encoding: "base64", data });
              imageIncluded = true;
            } else outputsLimited = true;
          }
          const supported = new Set([
            "text/plain",
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
          ]);
          if (
            Object.keys(output?.data ?? {}).some((mime) => !supported.has(mime))
          )
            outputsLimited = true;
        }
        return items.length ? [{ items }] : [];
      });
    return {
      index,
      kind: cell?.cell_type === "markdown" ? 1 : 2,
      document: {
        languageId: cell?.cell_type === "markdown" ? "markdown" : language,
        source: boundedText(cell?.source),
      },
      ...(rawSource.length > 8000 ? { sourceTruncated: true } : {}),
      executionSummary: {
        success: errorIndices.includes(index) ? false : null,
        executionOrder: Number.isInteger(cell?.execution_count)
          ? cell.execution_count
          : null,
      },
      outputs,
      ...(outputsLimited ? { outputsLimited: true } : {}),
    };
  });
  return { file, totalCells: notebook.cells.length, cells, contentVersion };
}
module.exports = { savedNotebookPreview };
