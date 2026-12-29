import test from "node:test";
import assert from "node:assert/strict";
import { requestEditorLaunch } from "../../src/editorLaunch.js";

const now = 1000;
const launch = {
  uri: "vscode://lecture-control-local.lecture-control-tower/connect?identity=%7B%22ticket%22%3A%22test%22%7D",
  expiresAt: now + 5000,
};

function createDocument() {
  const clickedLinks = [];
  const appendedLinks = [];
  const document = {
    createElement(tagName) {
      assert.equal(tagName, "a");
      return {
        click() {
          clickedLinks.push({
            href: this.href,
            target: this.target,
            rel: this.rel,
          });
        },
        remove() {
          appendedLinks.splice(appendedLinks.indexOf(this), 1);
        },
      };
    },
    body: {
      append(link) {
        appendedLinks.push(link);
      },
    },
  };
  return { document, clickedLinks, appendedLinks };
}

test("VS Code launch targets the top-level context, not the floating iframe or a new tab", () => {
  const { document, clickedLinks, appendedLinks } = createDocument();

  assert.equal(requestEditorLaunch(document, launch, true, now), "requested");
  assert.deepEqual(clickedLinks, [
    { href: launch.uri, target: "_top", rel: "noreferrer" },
  ]);
  assert.deepEqual(appendedLinks, []);
});

test("expired user activation waits for a direct click with the same ticket", () => {
  const { document, clickedLinks } = createDocument();

  assert.equal(
    requestEditorLaunch(document, launch, false, now),
    "activation-required",
  );
  assert.equal(clickedLinks.length, 0);
  assert.equal(
    requestEditorLaunch(document, launch, true, now + 1000),
    "requested",
  );
  assert.equal(clickedLinks.length, 1);
});

test("expired or missing launch tickets never navigate the browser", () => {
  const { document, clickedLinks } = createDocument();

  for (const invalidLaunch of [
    undefined,
    { ...launch, expiresAt: now },
    { ...launch, expiresAt: undefined },
  ])
    assert.equal(
      requestEditorLaunch(document, invalidLaunch, true, now),
      "expired",
    );
  assert.deepEqual(clickedLinks, []);
});

test("unexpected protocol, extension, or command cannot be opened", () => {
  const { document, clickedLinks } = createDocument();

  for (const uri of [
    "https://lecture-control-local.lecture-control-tower/connect?identity=test",
    "vscode://unrelated.extension/connect?identity=test",
    "vscode://lecture-control-local.lecture-control-tower/other?identity=test",
    "vscode://lecture-control-local.lecture-control-tower/connect",
  ])
    assert.throws(() =>
      requestEditorLaunch(document, { ...launch, uri }, true, now),
    );
  assert.deepEqual(clickedLinks, []);
});
