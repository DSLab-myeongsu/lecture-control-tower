import { test } from "node:test";
import assert from "node:assert/strict";
import { canStartSelection } from "../../src/features/seating/utils/seatSelectionGeometry.ts";

const viewportBounds = { left: 10, top: 40, right: 510, bottom: 440 };
const visibleBounds = { left: 25, top: 40, right: 495, bottom: 425 };

test("selection can start in the screen area, outer margins and visible canvas", () => {
  for (const point of [
    { x: 250, y: 20 },
    { x: 5, y: 100 },
    { x: 515, y: 100 },
    { x: 250, y: 445 },
    { x: 250, y: 100 },
  ]) {
    assert.equal(canStartSelection(point, viewportBounds, visibleBounds), true);
  }
});

test("native scrollbars and reserved scrollbar gutters do not start a selection", () => {
  for (const point of [
    { x: 15, y: 100 },
    { x: 500, y: 100 },
    { x: 250, y: 430 },
  ]) {
    assert.equal(
      canStartSelection(point, viewportBounds, visibleBounds),
      false,
    );
  }
});
