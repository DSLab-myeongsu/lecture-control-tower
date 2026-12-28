import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ticketFor,
  pair,
  resumeEditor,
  detachEditor,
  editorBound,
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
