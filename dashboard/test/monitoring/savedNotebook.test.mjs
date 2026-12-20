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
