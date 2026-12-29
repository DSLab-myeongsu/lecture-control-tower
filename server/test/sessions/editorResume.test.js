import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ticketFor,
  pair,
  resumeEditor,
  detachEditor,
  editorBound,
  editorExpired,
  editorReconnectPending,
  editorMatches,
} from "../../src/services/editorSession.js";

test("expired editor can resume while Chrome seat remains registered", () => {
  const student = { floating: true, floatingShare: true };
  const token = pair(student, ticketFor(student).value, "old-host");
  detachEditor(student, { preserveSession: true });
  assert.equal(editorBound(student), false);
  assert.equal(editorMatches(student, token, "old-host"), false);
  assert.equal(resumeEditor(student, "invalid", "new-host"), false);
  assert.equal(resumeEditor(student, token, "new-host"), true);
  assert.equal(editorMatches(student, token, "new-host"), true);
  detachEditor(student);
  assert.equal(resumeEditor(student, token, "another-host"), false);
});

test("new pairing revokes the previous resume token", () => {
  const student = { floating: true, floatingShare: true };
  const token = pair(student, ticketFor(student).value, "old-host");
  detachEditor(student, { preserveSession: true });
  const newToken = pair(student, ticketFor(student).value, "new-host");
  assert.notEqual(token, newToken);
  assert.equal(resumeEditor(student, token, "old-host"), false);
});

test("editor heartbeat expiry preserves the resume token indefinitely only while Chrome consent remains", (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const student = { floating: true, floatingShare: true, chromeOwner: true };
  const token = pair(student, ticketFor(student).value, "old-host");
  now += 31_000;
  assert.equal(editorExpired(student), true);
  detachEditor(student, { preserveSession: true });
  now += 60 * 60 * 1000;
  detachEditor(student, { preserveSession: true });
  assert.equal(editorReconnectPending(student), true);
  assert.equal(resumeEditor(student, token, "new-host"), true);
  detachEditor(student, { preserveSession: true });
  student.floatingShare = false;
  assert.equal(editorReconnectPending(student), false);
  assert.equal(resumeEditor(student, token, "other-host"), false);
});
