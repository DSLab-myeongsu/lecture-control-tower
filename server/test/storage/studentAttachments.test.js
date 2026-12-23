import test from "node:test";
import assert from "node:assert/strict";
import { createAttachments } from "../../src/repositories/studentAttachments.js";

test("attachment storage validates JPEG only and retains the first value for a duplicate ID", (t) => {
  const attachments = createAttachments();
  t.after(() => attachments.clear());
  const jpeg = "data:image/jpeg;base64,/9j/2Q==";
  const otherJpeg = "data:image/jpeg;base64,/9j/Af/Z";
  assert.equal(attachments.validate(jpeg), null);
  assert.equal(attachments.validate(otherJpeg), null);
  assert.ok(attachments.validate("data:image/png;base64,AAAA"));
  assert.ok(attachments.validate("data:image/jpeg;base64,/9j/AAAA"));
  assert.ok(
    attachments.validate(
      "data:image/jpeg;base64,/9j/" + "A".repeat(3 * 1024 * 1024),
    ),
  );
  attachments.save("question-1", jpeg);
  attachments.save("question-1", otherJpeg);
  assert.equal(attachments.get("question-1"), jpeg);
  attachments.remove("question-1");
  assert.equal(attachments.get("question-1"), undefined);
  attachments.save("question-2", jpeg);
  attachments.clear();
  assert.equal(attachments.get("question-2"), undefined);
});
