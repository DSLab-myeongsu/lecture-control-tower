import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(
  new URL("../../src/editor.js", import.meta.url),
  "utf8",
);

test("editor page waits for a real user click and disables the URI on expiry", async () => {
  let now = 1000;
  let expiration;
  let onClick;
  const editorUri =
    "vscode://lecture-control-local.lecture-control-student/connect?ticket";
  const status = { textContent: "" };
  const link = {
    hidden: true,
    addEventListener(type, callback) {
      assert.equal(type, "click");
      onClick = callback;
    },
    click() {
      assert.fail("외부 URI 자동 실행 금지");
    },
    removeAttribute(name) {
      delete this[name];
    },
  };
  runInNewContext(source, {
    document: {
      getElementById: (id) => (id === "status" ? status : link),
    },
    location: { hash: "#request-id" },
    chrome: {
      runtime: {
        async sendMessage(message) {
          assert.equal(message.type, "editor-launch");
          assert.equal(message.id, "request-id");
          return { ok: true, result: { editorUri, expiresAt: 2000 } };
        },
      },
    },
    Date: { now: () => now },
    setTimeout(callback, delay) {
      assert.equal(delay, 1000);
      expiration = callback;
    },
  });
  await new Promise(setImmediate);
  assert.equal(link.hidden, false);
  assert.equal(link.href, editorUri);
  onClick({ preventDefault: () => assert.fail("유효한 사용자 클릭 유지") });
  assert.match(status.textContent, /VS Code 열기를 허용/);
  now = 2000;
  let prevented = false;
  onClick({
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  expiration();
  assert.equal(link.hidden, true);
  assert.equal(link.href, undefined);
  assert.match(status.textContent, /유효 시간이 종료/);
});
