import { test } from "node:test";
import assert from "node:assert/strict";
import {
  numberSeats,
  numberSavedSeats,
  maintainOnlineAisle,
  planSeatMove,
  removeSeatLine,
  planLineInsertion,
  getOnlineSeatPositions,
} from "../../src/features/seating/utils/seatLayout.ts";

const positions = Array.from({ length: 10 }, (_, index) => ({
  id: `online-${index + 1}`,
  row: Math.floor(index / 2),
  column: index % 2,
}));

test("online numbering follows local coordinates and preserves stable IDs", () => {
  const move = planSeatMove(
    positions,
    "online-1",
    ["online-1"],
    { row: 0, column: 1 },
    6,
    3,
  );
  const numbered = numberSeats(move.updatedSeats);
  assert.equal(numbered[0].id, "online-2");
  assert.equal(numbered[0].label, "온라인 빈 좌석 1");
  assert.equal(numbered[1].id, "online-1");
  assert.equal(numbered[1].label, "온라인 빈 좌석 2");
});

test("online rows and columns use the same editor operations as onsite seats", () => {
  const inserted = planLineInsertion(positions, "row", 1, 6, 3);
  assert.equal(inserted.gridRows, 7);
  assert.deepEqual(inserted.addedPositions, [
    { row: 1, column: 0 },
    { row: 1, column: 1 },
  ]);
  const removed = removeSeatLine(positions, "column", 0, 6, 3);
  assert.equal(removed.gridColumns, 2);
  assert.deepEqual(
    numberSeats(removed.seatPositions).map((seat) => seat.label),
    Array.from({ length: 5 }, (_, index) => `온라인 빈 좌석 ${index + 1}`),
  );
  assert.equal(positions.length, 10);
});

test("online labels are contiguous even after deletion and ID counter exceeds 100", () => {
  const seats = numberSeats([
    { id: "online-105", row: 1, column: 0 },
    { id: "online-4", row: 0, column: 0 },
  ]);
  assert.deepEqual(
    seats.map(({ id, label }) => [id, label]),
    [
      ["online-4", "온라인 빈 좌석 1"],
      ["online-105", "온라인 빈 좌석 2"],
    ],
  );
  assert.deepEqual(numberSeats([]), []);
});

test("mixed seat types use independent numbering and share move coordinates", () => {
  const seats = [
    { id: "seat-1", row: 0, column: 0 },
    { id: "online-1", row: 0, column: 2 },
    { id: "seat-2", row: 1, column: 0 },
    { id: "online-2", row: 1, column: 2 },
  ];
  assert.deepEqual(
    numberSeats(seats).map((seat) => seat.label),
    ["01번", "온라인 빈 좌석 1", "02번", "온라인 빈 좌석 2"],
  );
  const moved = planSeatMove(
    seats,
    "online-2",
    ["online-2"],
    { row: 0, column: 0 },
    3,
    4,
  );
  assert.equal(moved.isSwap, true);
  assert.deepEqual(
    numberSeats(moved.updatedSeats).map((seat) => [seat.id, seat.label]),
    [
      ["online-2", "온라인 빈 좌석 1"],
      ["online-1", "온라인 빈 좌석 2"],
      ["seat-2", "01번"],
      ["seat-1", "02번"],
    ],
  );
});

test("seat lookup lists onsite seats before online seats without changing map order", async () => {
  const { groupSeatsForLookup } =
    await import("../../src/features/seating/utils/seatLayout.ts");
  const numbered = numberSeats([
    { id: "online-9", row: 0, column: 0 },
    { id: "seat-8", row: 0, column: 1 },
    { id: "online-2", row: 1, column: 0 },
    { id: "seat-3", row: 1, column: 1 },
  ]);
  const groups = groupSeatsForLookup(numbered);
  assert.deepEqual(
    groups.onsite.map((seat) => seat.label),
    ["01번", "02번"],
  );
  assert.deepEqual(
    groups.online.map((seat) => seat.label),
    ["온라인 빈 좌석 1", "온라인 빈 좌석 2"],
  );
  assert.deepEqual(
    numbered.map((seat) => seat.id),
    ["online-9", "seat-8", "online-2", "seat-3"],
  );
});

test("initial online seat positions retain the aisle and column wrapping", () => {
  assert.deepEqual(getOnlineSeatPositions(6, 10, 10), [
    { row: 0, column: 11 },
    { row: 0, column: 12 },
    { row: 1, column: 11 },
    { row: 1, column: 12 },
    { row: 2, column: 11 },
    { row: 2, column: 12 },
    { row: 3, column: 11 },
    { row: 3, column: 12 },
    { row: 4, column: 11 },
    { row: 5, column: 11 },
  ]);
  assert.deepEqual(getOnlineSeatPositions(3, 4, 0), []);
  const expanded = getOnlineSeatPositions(3, 4, 7);
  assert.equal(expanded.length, 7);
  assert.equal(Math.max(...expanded.map((seat) => seat.row)), 2);
  assert.equal(Math.max(...expanded.map((seat) => seat.column)), 7);
});

test("default online layout is six rows by two columns", () => {
  assert.deepEqual(
    getOnlineSeatPositions(6, 10, 12),
    Array.from({ length: 12 }, (_, index) => ({
      row: Math.floor(index / 2),
      column: 11 + (index % 2),
    })),
  );
});

test("connected numbers remain reserved in each area even after moving or deleting other seats", () => {
  const reserved = new Map([
    ["seat-60", 60],
    ["online-10", 10],
    ["seat-2", 2],
  ]);
  const seats = numberSeats(
    [
      { id: "seat-60", row: 0, column: 0 },
      { id: "seat-2", row: 0, column: 1 },
      { id: "seat-3", row: 0, column: 2 },
      { id: "online-10", row: 0, column: 4 },
      { id: "online-2", row: 0, column: 5 },
    ],
    reserved,
  );
  assert.deepEqual(
    seats.map((seat) => seat.label),
    ["60번", "02번", "01번", "온라인 0010", "온라인 빈 좌석 1"],
  );
  assert.deepEqual(numberSavedSeats(seats), seats);
});

test("adding onsite seats shifts the entire online block only as far as needed", () => {
  const seats = [
    { id: "seat-1", row: 0, column: 9 },
    { id: "seat-61", row: 1, column: 10 },
    { id: "online-1", row: 0, column: 11, seatNumber: 1 },
    { id: "online-2", row: 0, column: 12 },
  ];
  const shifted = maintainOnlineAisle(seats, 7, 14);
  assert.equal(shifted.gridColumns, 15);
  assert.deepEqual(
    shifted.seatPositions.map((seat) => seat.column),
    [9, 10, 12, 13],
  );
  assert.equal(shifted.seatPositions[2].seatNumber, 1);
  assert.deepEqual(maintainOnlineAisle(shifted.seatPositions, 7, 15), shifted);
  assert.equal(seats[2].column, 11);
  assert.deepEqual(maintainOnlineAisle([seats[2]], 7, 14).seatPositions, [
    seats[2],
  ]);
});

test("inserting a column at the aisle leaves a new gap after filling the old one", () => {
  const seats = [
    { id: "seat-1", row: 0, column: 9 },
    { id: "online-1", row: 0, column: 11 },
  ];
  const plan = planLineInsertion(seats, "column", 10, 7, 14);
  const result = maintainOnlineAisle(
    [...plan.seatPositions, { id: "seat-61", row: 0, column: 10 }],
    plan.gridRows,
    plan.gridColumns,
  );
  assert.equal(
    result.seatPositions.find((seat) => seat.id === "online-1").column,
    12,
  );
  assert.equal(result.gridColumns, 15);
});

const defaultSeats = [
  ...Array.from({ length: 60 }, (_, index) => ({
    id: `seat-${index + 1}`,
    row: Math.floor(index / 10),
    column: index % 10,
  })),
  ...getOnlineSeatPositions(6, 10, 12).map((position, index) => ({
    id: `online-${index + 1}`,
    ...position,
  })),
];

async function expand(seats, area, axis, gridRows = 7, gridColumns = 14) {
  const { getAreaExpansionPositions } =
    await import("../../src/features/seating/utils/seatLayout.ts");
  const added = getAreaExpansionPositions(seats, area, axis).map(
    (position, index) => ({
      id: `${area === "online" ? "online" : "seat"}-${1000 + seats.length + index}`,
      ...position,
    }),
  );
  return {
    added,
    ...maintainOnlineAisle([...seats, ...added], gridRows, gridColumns),
  };
}

for (const [area, axis, count, expectedRows, expectedColumns] of [
  ["onsite", "row", 10, 8, 14],
  ["onsite", "column", 6, 7, 15],
  ["online", "row", 2, 8, 14],
  ["online", "column", 6, 7, 15],
]) {
  test(`${area} ${axis} expansion adds only ${count} seats of the chosen type`, async () => {
    const result = await expand(defaultSeats, area, axis);
    assert.equal(result.added.length, count);
    assert.equal(result.gridRows, expectedRows);
    assert.equal(result.gridColumns, expectedColumns);
    const isOnline = (seat) => seat.id.startsWith("online-");
    const otherSeats = defaultSeats.filter(
      (seat) => isOnline(seat) !== (area === "online"),
    );
    const otherAfter = result.seatPositions.filter(
      (seat) => isOnline(seat) !== (area === "online"),
    );
    const shift = area === "onsite" && axis === "column" ? 1 : 0;
    assert.deepEqual(
      otherAfter,
      otherSeats.map((seat) => ({ ...seat, column: seat.column + shift })),
    );
    assert.equal(
      new Set(result.seatPositions.map((seat) => `${seat.row}:${seat.column}`))
        .size,
      72 + count,
    );
    const onsite = result.seatPositions.filter((seat) => !isOnline(seat));
    const online = result.seatPositions.filter(isOnline);
    assert.equal(
      Math.min(...online.map((seat) => seat.column)) -
        Math.max(...onsite.map((seat) => seat.column)),
      2,
    );
  });
}

test("repeated independent expansion uses the selected area's updated dimensions", async () => {
  const onsiteColumn = await expand(defaultSeats, "onsite", "column");
  const onlineRow = await expand(
    onsiteColumn.seatPositions,
    "online",
    "row",
    onsiteColumn.gridRows,
    onsiteColumn.gridColumns,
  );
  assert.deepEqual(
    onlineRow.added.map(({ row, column }) => ({ row, column })),
    [
      { row: 6, column: 12 },
      { row: 6, column: 13 },
    ],
  );
  const onsiteRow = await expand(
    onlineRow.seatPositions,
    "onsite",
    "row",
    onlineRow.gridRows,
    onlineRow.gridColumns,
  );
  assert.equal(onsiteRow.added.length, 11);
  const nextOnlineRow = await expand(
    onsiteRow.seatPositions,
    "online",
    "row",
    onsiteRow.gridRows,
    onsiteRow.gridColumns,
  );
  assert.equal(nextOnlineRow.added.length, 2);
  assert.ok(nextOnlineRow.added.every((seat) => seat.row === 7));
});

test("expansion can recreate a deleted area and respects its own offset", async () => {
  const { getAreaExpansionPositions } =
    await import("../../src/features/seating/utils/seatLayout.ts");
  const onsite = defaultSeats.filter((seat) => seat.id.startsWith("seat-"));
  assert.deepEqual(getAreaExpansionPositions(onsite, "online", "row"), [
    { row: 0, column: 11 },
    { row: 0, column: 12 },
  ]);
  assert.equal(getAreaExpansionPositions([], "onsite", "column").length, 6);
  assert.deepEqual(
    getAreaExpansionPositions(
      [{ id: "online-1", row: 3, column: 12 }],
      "online",
      "column",
    ),
    [{ row: 3, column: 13 }],
  );
});

// + 버튼으로 생성한 줄은 번호 클릭으로 삭제하고 다시 채울 수 있어야 한다.
for (const area of ["onsite", "online"]) {
  for (const axis of ["row", "column"]) {
    test(`${area} ${axis} expansion toggles off and on without affecting the other area`, async () => {
      const { planLineToggle } =
        await import("../../src/features/seating/utils/seatLayout.ts");
      const expanded = await expand(defaultSeats, area, axis);
      const index = expanded.added[0][axis];
      const clear = planLineToggle(
        expanded.seatPositions,
        area,
        axis,
        index,
        expanded.gridRows,
        expanded.gridColumns,
      );
      assert.equal(clear.action, "clear");
      assert.deepEqual(
        clear.seatIds,
        expanded.added.map((seat) => seat.id),
      );
      const remaining = expanded.seatPositions.filter(
        (seat) => !clear.seatIds.includes(seat.id),
      );
      const fill = planLineToggle(
        remaining,
        area,
        axis,
        index,
        expanded.gridRows,
        expanded.gridColumns,
      );
      assert.deepEqual(fill, {
        action: "fill",
        positions: expanded.added.map(({ row, column }) => ({ row, column })),
      });
      const restored = maintainOnlineAisle(
        [...remaining, ...expanded.added],
        expanded.gridRows,
        expanded.gridColumns,
      );
      assert.deepEqual(restored.seatPositions, expanded.seatPositions);
    });
  }
}

test("shared row toggles only the selected type when area heights differ", async () => {
  const { planLineToggle } =
    await import("../../src/features/seating/utils/seatLayout.ts");
  const onsite = await expand(defaultSeats, "onsite", "row");
  const online = await expand(
    onsite.seatPositions,
    "online",
    "row",
    onsite.gridRows,
    onsite.gridColumns,
  );
  const clear = planLineToggle(
    online.seatPositions,
    "online",
    "row",
    6,
    online.gridRows,
    online.gridColumns,
  );
  assert.deepEqual(
    clear.seatIds,
    online.added.map((seat) => seat.id),
  );
  assert.ok(onsite.added.every((seat) => !clear.seatIds.includes(seat.id)));
});

test("adding an online seat on the left renumbers without shifting existing IDs", async () => {
  const { renumberSeatsForEdit } =
    await import("../../src/features/seating/utils/seatLayout.ts");
  const seats = [
    { id: "seat-1", row: 0, column: 0 },
    { id: "online-1", row: 0, column: 3, seatNumber: 10001 },
    { id: "online-2", row: 0, column: 4, seatNumber: 1234 },
    { id: "online-61", row: 0, column: 2 },
  ];
  const numbered = renumberSeatsForEdit(seats, new Map());
  assert.deepEqual(
    numberSavedSeats(numbered).map((seat) => [
      seat.id,
      seat.column,
      seat.seatNumber,
    ]),
    [
      ["seat-1", 0, 1],
      ["online-61", 2, 10001],
      ["online-1", 3, 10002],
      ["online-2", 4, 1234],
    ],
  );
  const protectedNumbered = renumberSeatsForEdit(
    seats,
    new Map([["online-1", 1]]),
  );
  assert.deepEqual(
    numberSavedSeats(protectedNumbered).map((seat) => [
      seat.id,
      seat.seatNumber,
    ]),
    [
      ["seat-1", 1],
      ["online-61", 10001],
      ["online-1", 1],
      ["online-2", 1234],
    ],
  );
});

test("online column addition succeeds even when a later online seat retains its number", async () => {
  const { renumberSeatsForEdit } =
    await import("../../src/features/seating/utils/seatLayout.ts");
  const expanded = await expand(defaultSeats, "online", "column");
  const protectedNumbers = new Map([
    ["online-3", 3],
    ["online-12", 12],
  ]);
  const numbered = renumberSeatsForEdit(
    expanded.seatPositions,
    protectedNumbers,
  );
  const onlineSeats = numbered.filter((seat) => seat.id.startsWith("online-"));
  assert.equal(onlineSeats.length, 18);
  assert.equal(new Set(onlineSeats.map((seat) => seat.seatNumber)).size, 18);
  assert.equal(
    onlineSeats.find((seat) => seat.id === "online-3").seatNumber,
    3,
  );
  assert.equal(
    onlineSeats.find((seat) => seat.id === "online-12").seatNumber,
    12,
  );
  assert.ok(
    onlineSeats.every(
      ({ id, seatNumber }) => protectedNumbers.has(id) || seatNumber > 10000,
    ),
  );
});

test("protected online area retains a wider aisle on deletion but shifts for onsite expansion", async () => {
  const { hasOnlineAisle } =
    await import("../../src/features/seating/utils/seatLayout.ts");
  const protectedSeatIds = new Set(["online-1"]);
  const remaining = defaultSeats.filter(
    (seat) => seat.id.startsWith("online-") || seat.column < 9,
  );
  const adjusted = maintainOnlineAisle(remaining, 7, 14, protectedSeatIds);
  assert.deepEqual(adjusted.seatPositions, remaining);
  assert.equal(hasOnlineAisle(adjusted.seatPositions), true);
  const tooClose = maintainOnlineAisle(
    [...defaultSeats, { id: "seat-61", row: 0, column: 10 }],
    7,
    14,
    protectedSeatIds,
  );
  assert.equal(
    tooClose.seatPositions.find((seat) => seat.id === "online-1").column,
    12,
  );
  assert.equal(hasOnlineAisle(tooClose.seatPositions), true);
});
