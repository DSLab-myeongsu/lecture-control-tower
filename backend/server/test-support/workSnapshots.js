import assert from "node:assert/strict";
import { fetch } from "./studentAuth.js";

export async function readWorkDetails(url, list = null) {
  const parsedUrl = new URL(url);
  parsedUrl.searchParams.set("view", "list");
  if (!list) {
    const response = await fetch(parsedUrl);
    assert.equal(response.status, 200);
    list = await response.json();
  }
  const items = [];
  for (const item of list.items) {
    const detailUrl = new URL(parsedUrl);
    detailUrl.searchParams.set("view", "detail");
    detailUrl.searchParams.set("sessionId", list.sessionId);
    detailUrl.searchParams.set("snapshotId", item.id);
    const response = await fetch(detailUrl);
    assert.equal(response.status, 200);
    items.push(await response.json());
  }
  return { ...list, items };
}
