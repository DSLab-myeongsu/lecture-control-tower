import { test } from "node:test";
import assert from "node:assert/strict";
import {
  highlightCodeLines,
  languageForFile,
} from "../../src/features/studentWork/utils/syntaxHighlighting.ts";

test("preserves original source and highlights language-specific multiline comments", () => {
  const source = '/* first\nsecond */\nconst x = "<script>&";';
  const lines = highlightCodeLines(source, languageForFile("src/example.ts"));
  assert.equal(
    lines.map((line) => line.map((token) => token.text).join("")).join("\n"),
    source,
  );
  assert.ok(
    lines[0].some((token) => token.className?.includes("hljs-comment")),
  );
  assert.ok(
    lines[1].some((token) => token.className?.includes("hljs-comment")),
  );
  assert.ok(
    lines[2].some((token) => token.className?.includes("hljs-keyword")),
  );
  assert.ok(lines[2].some((token) => token.className?.includes("hljs-string")));
});

test("unknown file extensions safely retain raw text", () => {
  const source = "<img src=x onerror=alert(1)>\n";
  const lines = highlightCodeLines(source, languageForFile("test.txt"));
  assert.deepEqual(lines, [
    [{ text: "<img src=x onerror=alert(1)>" }],
    [{ text: "" }],
  ]);
});
