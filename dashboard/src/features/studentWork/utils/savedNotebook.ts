import type {
  NotebookSnapshot,
  NotebookOutputItem,
} from "../../../shared/types/dashboard";

type SavedCell = {
  cell_type?: unknown;
  source?: unknown;
  execution_count?: number;
  outputs?: {
    output_type?: unknown;
    text?: unknown;
    traceback?: unknown;
    evalue?: unknown;
    data?: Record<string, unknown>;
  }[];
};
export function parseSavedNotebook(
  file: string,
  content: string,
  full = false,
): NotebookSnapshot | undefined {
  if (!/\.ipynb$/i.test(file)) return undefined;
  const asText = (value: unknown): string =>
    typeof value === "string"
      ? value
      : Array.isArray(value)
        ? value.filter((item) => typeof item === "string").join("")
        : "";
  try {
    const notebook = JSON.parse(content);
    if (!Array.isArray(notebook?.cells)) return undefined;
    const language =
      asText(
        notebook.metadata?.language_info?.name ||
          notebook.metadata?.kernelspec?.language,
      ) || "python";
    const limitText = (text: string) => (full ? text : text.slice(0, 8000));
    const cells: NotebookSnapshot["cells"] = notebook.cells
      .slice(0, full ? undefined : 64)
      .map((cell: SavedCell | null, index: number) => {
        const outputs: { items: NotebookOutputItem[] }[] = [];
        for (const output of Array.isArray(cell?.outputs)
          ? cell.outputs.slice(0, full ? undefined : 4)
          : []) {
          const items: NotebookOutputItem[] = [];
          if (output?.output_type === "stream")
            items.push({
              mime: "text/plain",
              encoding: "utf8",
              data: limitText(asText(output.text)),
            });
          else if (output?.output_type === "error")
            items.push({
              mime: "application/vnd.code.notebook.error",
              encoding: "utf8",
              data:
                limitText(asText(output.traceback)) || asText(output.evalue),
            });
          else if (output?.data) {
            // 노트북 HTML은 실행하지 않고 텍스트 및 안전한 래스터 이미지만 표시한다.
            for (const mime of [
              "text/plain",
              "image/png",
              "image/jpeg",
              "image/gif",
              "image/webp",
            ]) {
              const data = asText(output.data[mime]);
              if (data && mime === "text/plain")
                items.push({
                  mime,
                  encoding: "utf8",
                  data: limitText(data),
                });
              else if (data) {
                const normalized = data.replace(/\s+/g, "");
                if (
                  normalized &&
                  (full || normalized.length <= 87384) &&
                  /^[A-Za-z0-9+/=]+$/.test(normalized)
                )
                  items.push({ mime, encoding: "base64", data: normalized });
              }
            }
          }
          if (items.length) outputs.push({ items });
        }
        return {
          index,
          kind: cell?.cell_type === "markdown" ? 1 : 2,
          document: {
            languageId: cell?.cell_type === "markdown" ? "markdown" : language,
            source: limitText(asText(cell?.source)),
          },
          executionSummary:
            typeof cell?.execution_count === "number" &&
            Number.isInteger(cell.execution_count)
              ? { executionOrder: cell.execution_count }
              : undefined,
          outputs,
        };
      });
    return { file, cells, totalCells: notebook.cells.length };
  } catch {
    return undefined;
  }
}
