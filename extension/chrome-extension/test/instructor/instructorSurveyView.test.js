import assert from "node:assert/strict";
import { test } from "node:test";
import { renderSurveyResults } from "../../src/instructorSurveyView.js";

test("survey results render response counts, donuts and comments as text", () => {
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attributes = {};
    }
    append(...children) {
      this.children.push(...children);
    }
    replaceChildren(...children) {
      this.children = children;
    }
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
  }
  const document = {
    createElement: (tag) => new Element(tag),
    createElementNS: (_namespace, tag) => new Element(tag),
  };
  const container = new Element("div");
  const model = {
    count: 2,
    participation: { total: 4, participated: 2, rate: 50, unmatched: 0 },
    questions: [
      {
        key: "satisfaction",
        title: "만족도",
        average: 4.5,
        answered: 2,
        options: [
          { label: "만족", count: 1, percent: 50 },
          { label: "매우 만족", count: 1, percent: 50 },
        ],
      },
    ],
    comments: [
      { key: "helpful", title: "의견", values: ["<img onerror=alert(1)>"] },
    ],
  };
  renderSurveyResults(document, container, model);
  const nodes = (root) => [root, ...root.children.flatMap(nodes)];
  const allNodes = nodes(container);
  assert.equal(allNodes.filter((node) => node.tag === "progress").length, 0);
  assert.equal(allNodes.filter((node) => node.tag === "circle").length, 3);
  assert.deepEqual(
    allNodes
      .filter((node) => node.attributes["stroke-dasharray"])
      .map((node) => node.attributes["stroke-dasharray"]),
    ["50 50", "50 50"],
  );
  assert.ok(allNodes.some((node) => node.textContent === "4.50"));
  assert.ok(allNodes.some((node) => node.textContent === "설문 참여율"));
  assert.ok(
    allNodes.some((node) => node.textContent === "참여 2 / 전체 4좌석"),
  );
  assert.ok(allNodes.some((node) => node.textContent === "1건 · 50%"));
  assert.ok(
    allNodes.some((node) => node.textContent === "<img onerror=alert(1)>"),
  );
  assert.equal(
    allNodes.some((node) => node.tag === "img"),
    false,
  );
  renderSurveyResults(document, container, {
    ...model,
    count: 0,
    questions: [],
    comments: [],
  });
  assert.ok(
    nodes(container).some((node) =>
      /제출된 응답이 없습니다/.test(node.textContent),
    ),
  );
});
