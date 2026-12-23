import type {
  NotebookSnapshot,
  WorkSnapshot,
} from "../../../shared/types/dashboard";
import {
  dashboardReadSignal,
  LIVE_SOURCE_TIMEOUT_MS,
} from "../../../shared/dashboardReadTimeout.ts";
import { parseSavedNotebook } from "./savedNotebook.ts";
import type { WorkFileEntry } from "./workFileCache";

export class SourceReadError extends Error {
  readonly permanent: boolean;
  constructor(status: number) {
    super("파일을 조회할 수 없습니다.");
    this.permanent = status === 400 || status === 422;
  }
}

// 전체 줄 배열을 추가로 생성하지 않고 줄 수를 계산한다.
function countLines(content: string) {
  let lines = 1;
  for (let index = 0; index < content.length; index++)
    if (content.charCodeAt(index) === 10) lines++;
  return lines;
}

interface SourceChunk {
  file: string;
  format: "text" | "notebook";
  version: string;
  contentVersion: string;
  offset: number;
  content: string;
  nextOffset: number | null;
}

export async function fetchFullSource(
  scope: { seatId: string; sessionId: string },
  entry: WorkFileEntry,
  signal: AbortSignal,
): Promise<{
  source?: WorkSnapshot["sources"][number];
  notebook?: NotebookSnapshot;
}> {
  const chunks: string[] = [];
  let offset = 0;
  let version: string | undefined;
  let contentVersion: string | undefined;
  let format: SourceChunk["format"] | undefined;
  while (true) {
    signal.throwIfAborted();
    const query = new URLSearchParams({
      ...scope,
      snapshotId: entry.snapshotId,
      file: entry.file,
      offset: String(offset),
    });
    if (version) query.set("version", version);
    const response = await fetch(`/api/dashboard/live-source?${query}`, {
      cache: "no-store",
      signal: dashboardReadSignal(signal, LIVE_SOURCE_TIMEOUT_MS),
    });
    if (!response.ok) throw new SourceReadError(response.status);
    const chunk: SourceChunk = await response.json();
    if (
      chunk.file !== entry.file ||
      chunk.offset !== offset ||
      !/^[a-f0-9]{64}$/.test(chunk.version) ||
      !/^[a-f0-9]{64}$/.test(chunk.contentVersion) ||
      (version && version !== chunk.version) ||
      (contentVersion && contentVersion !== chunk.contentVersion) ||
      (format && format !== chunk.format) ||
      !["text", "notebook"].includes(chunk.format) ||
      typeof chunk.content !== "string" ||
      (chunk.nextOffset !== null &&
        (chunk.nextOffset <= offset ||
          chunk.nextOffset !== offset + chunk.content.length))
    )
      throw Error("파일 조회 중 내용이 변경되었습니다.");
    version = chunk.version;
    contentVersion = chunk.contentVersion;
    format = chunk.format;
    chunks.push(chunk.content);
    if (chunk.nextOffset === null) break;
    offset = chunk.nextOffset;
  }
  const content = chunks.join("");
  if (format === "notebook") {
    const notebook: NotebookSnapshot = JSON.parse(content);
    if (notebook.file !== entry.file || !Array.isArray(notebook.cells))
      throw Error("Invalid notebook");
    return { notebook: { ...notebook, contentVersion }, source: undefined };
  }
  const notebook = parseSavedNotebook(entry.file, content, true);
  // 파싱 실패를 정상 텍스트 조회로 처리하면 기존 Notebook이 사라진다.
  if (/\.ipynb$/i.test(entry.file) && !notebook)
    throw Error("Notebook 내용을 조회할 수 없습니다.");
  return {
    notebook: notebook ? { ...notebook, contentVersion } : undefined,
    source: notebook
      ? undefined
      : {
          file: entry.file,
          content,
          startLine: 1,
          totalLines: countLines(content),
          truncated: false,
          contentVersion,
        },
  };
}
