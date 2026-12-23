import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateSeatFitZoom } from "../../src/features/seating/utils/seatZoom.ts";

test("narrower viewport reduces the rendered canvas height instead of leaving a fixed background", () => {
  const canvasWidth = 1200,
    canvasHeight = 600,
    padding = 10,
    heightLimit = 700;
  const wideZoom = calculateSeatFitZoom(
    1220,
    heightLimit,
    canvasWidth,
    canvasHeight,
    padding,
  );
  const narrowZoom = calculateSeatFitZoom(
    620,
    heightLimit,
    canvasWidth,
    canvasHeight,
    padding,
  );
  assert.equal(wideZoom, 100);
  assert.equal(narrowZoom, 50);
  assert.ok(
    (canvasHeight * narrowZoom) / 100 + padding * 2 <
      (canvasHeight * wideZoom) / 100 + padding * 2,
  );
});

test("auto fit accounts for editor headers, expansion cells and the independent height cap", () => {
  assert.equal(calculateSeatFitZoom(2000, 320, 1000, 600, 10), 50);
  assert.equal(calculateSeatFitZoom(2000, 1000, 1000, 600, 10), 100);
  assert.ok(calculateSeatFitZoom(100, 100, 1000, 600, 10) > 0);
});
