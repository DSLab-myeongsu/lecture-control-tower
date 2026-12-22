import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sortHelpRequests,
  canStartHelp,
  isCurrentHelpRequest,
} from "../../src/features/helpRequests/utils/helpQueue.ts";

test("pending requests are ordered oldest first without modifying the original list", () => {
  const recent = {
    id: "recent",
    status: "pending",
    requestedAt: "2026-12-19T02:00:00Z",
  };
  const earlier = {
    id: "earlier",
    status: "pending",
    requestedAt: "2026-12-19T01:00:00Z",
  };
  const completed = {
    id: "done",
    status: "completed",
    requestedAt: "2026-12-19T03:00:00Z",
  };
  const requests = [recent, completed, earlier];
  assert.deepEqual(
    sortHelpRequests(requests).map((request) => request.id),
    ["earlier", "recent", "done"],
  );
  assert.deepEqual(
    requests.map((request) => request.id),
    ["recent", "done", "earlier"],
  );
});

test("a recovering call stays visible but is unavailable to start; stale calls remain hidden", () => {
  const call = { id: "call" };
  const recovering = {
    isConnected: false,
    isRecovering: true,
    activeHelpRequestId: "call",
  };
  assert.equal(isCurrentHelpRequest(call, recovering), true);
  assert.equal(canStartHelp(call, recovering), false);
  assert.equal(
    canStartHelp(call, {
      ...recovering,
      isConnected: true,
      isRecovering: false,
    }),
    true,
  );
  assert.equal(
    isCurrentHelpRequest(call, { ...recovering, activeHelpRequestId: "other" }),
    false,
  );
});
