export type MarkdownBlock =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "code"; language: string; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: string[] };

const listPattern = /^\s*(?:(\d+)[.)]|[-+*])\s+(.+)$/;
const fencePattern = /^\s*(`{3,}|~{3,})\s*([^\s`]*)\s*$/;
const headingPattern = /^\s*#{1,6}\s+(.+?)\s*#*$/;

export function parseMarkdown(text: string): MarkdownBlock[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let lineIndex = 0;
  while (lineIndex < lines.length) {
    const line = lines[lineIndex];
    if (!line.trim() || /^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) {
      lineIndex++;
      continue;
    }
    const fence = line.match(fencePattern);
    if (fence) {
      const codeLines: string[] = [];
      lineIndex++;
      while (lineIndex < lines.length) {
        const closingFence = lines[lineIndex].trim();
        if (
          closingFence.length >= fence[1].length &&
          [...closingFence].every((character) => character === fence[1][0])
        ) {
          lineIndex++;
          break;
        }
        codeLines.push(lines[lineIndex++]);
      }
      blocks.push({
        kind: "code",
        language: fence[2],
        text: codeLines.join("\n"),
      });
      continue;
    }

    const heading = line.match(headingPattern);
    if (heading) {
      blocks.push({ kind: "heading", text: heading[1] });
      lineIndex++;
      continue;
    }
    const listItem = line.match(listPattern);
    if (listItem) {
      const ordered = Boolean(listItem[1]);
      const items: string[] = [];
      while (lineIndex < lines.length) {
        const match = lines[lineIndex].match(listPattern);
        if (!match || Boolean(match[1]) !== ordered) break;
        items.push(match[2]);
        lineIndex++;
      }
      blocks.push({
        kind: "list",
        ordered,
        start: ordered ? Number(listItem[1]) : 1,
        items,
      });
      continue;
    }
    const paragraphLines = [line];
    lineIndex++;
    while (
      lineIndex < lines.length &&
      lines[lineIndex].trim() &&
      ![
        fencePattern,
        headingPattern,
        listPattern,
        /^\s*(?:-{3,}|\*{3,})\s*$/,
      ].some((pattern) => pattern.test(lines[lineIndex]))
    ) {
      paragraphLines.push(lines[lineIndex++]);
    }
    blocks.push({ kind: "paragraph", text: paragraphLines.join("\n") });
  }
  return blocks;
}
