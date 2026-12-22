import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSavedNotebook } from "../../src/features/studentWork/utils/savedNotebook.ts";
test("saved notebook renders unexecuted cells and markdown", () => {
  const notebook = parseSavedNotebook(
    "lab.ipynb",
    JSON.stringify({
      cells: [
        { cell_type: "markdown", source: ["# Lab"] },
        {
          cell_type: "code",
          source: ["print(1)"],
          execution_count: null,
          outputs: [],
        },
      ],
    }),
  );
  assert.equal(notebook.cells[0].kind, 1);
  assert.equal(notebook.cells[1].document.source, "print(1)");
  assert.equal(notebook.cells[1].executionSummary, undefined);
});
test("invalid notebook falls back to source view", () => {
  assert.equal(parseSavedNotebook("lab.ipynb", "{"), undefined);
});

test("saved notebook preserves UTF-8 error and stream output but never emits HTML or SVG", () => {
  const notebook = parseSavedNotebook(
    "lab.ipynb",
    JSON.stringify({
      metadata: { language_info: { name: "python" } },
      cells: [
        {
          cell_type: "code",
          source: ["print('실습')\n", "raise ValueError()"],
          execution_count: 3,
          outputs: [
            { output_type: "stream", text: ["실습\n"] },
            { output_type: "error", traceback: ["ValueError: 오류"] },
            {
              output_type: "display_data",
              data: {
                "text/plain": "safe",
                "text/html": "<script>alert(1)</script>",
                "image/svg+xml": "<svg/>",
                "image/png": "not valid base64!",
              },
            },
          ],
        },
      ],
    }),
  );
  const cell = notebook.cells[0];
  assert.equal(cell.executionSummary.executionOrder, 3);
  assert.equal(cell.document.source, "print('실습')\nraise ValueError()");
  assert.deepEqual(
    cell.outputs.flatMap(({ items }) => items),
    [
      { mime: "text/plain", encoding: "utf8", data: "실습\n" },
      {
        mime: "application/vnd.code.notebook.error",
        encoding: "utf8",
        data: "ValueError: 오류",
      },
      { mime: "text/plain", encoding: "utf8", data: "safe" },
    ],
  );
});

test("saved notebook reports total cells separately from the bounded preview", () => {
  const cells = Array.from({ length: 70 }, () => ({
    cell_type: "code",
    source: "x".repeat(9000),
  }));
  const notebook = parseSavedNotebook("lab.ipynb", JSON.stringify({ cells }));
  assert.equal(notebook.totalCells, 70);
  assert.equal(notebook.cells.length, 64);
  assert.equal(notebook.cells[63].document.source.length, 8000);
  assert.equal(
    parseSavedNotebook("lab.py", JSON.stringify({ cells })),
    undefined,
  );
});

test("explicit notebook lookup does not apply automatic preview bounds", () => {
  const cells = Array.from({ length: 75 }, () => ({
    cell_type: "code",
    source: "x".repeat(10000),
    outputs: Array.from({ length: 6 }, () => ({
      output_type: "stream",
      text: "a".repeat(9000),
    })),
  }));
  const notebook = parseSavedNotebook(
    "lab.ipynb",
    JSON.stringify({ cells }),
    true,
  );
  assert.equal(notebook.cells.length, 75);
  assert.equal(notebook.cells[74].document.source.length, 10000);
  assert.equal(notebook.cells[74].outputs.length, 6);
  assert.equal(notebook.cells[74].outputs[5].items[0].data.length, 9000);
});
