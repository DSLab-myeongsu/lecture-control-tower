import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compactVacatedSeatLines,
  getAreaExpansionPositions,
  maintainOnlineAisle,
  getAddedLinePositions,
  getExpandedGridSize,
  getSeatGridView,
  numberSeats,
  removeSeatLine,
  planSeatMove,
  planLineToggle,
} from "../../src/features/seating/utils/seatLayout.ts";

const seats = [
  { id: "seat-1", row: 0, column: 0 },
  { id: "seat-2", row: 0, column: 2 },
  { id: "seat-3", row: 1, column: 1 },
  { id: "seat-4", row: 2, column: 0 },
  { id: "seat-5", row: 2, column: 2 },
];

test("deleting a middle row shifts remaining seats and preserves IDs", () => {
  const plan = removeSeatLine(seats, "row", 1, 4, 4);
  assert.deepEqual(plan.removedIds, ["seat-3"]);
  assert.equal(plan.gridRows, 3);
  assert.equal(plan.gridColumns, 4);
  assert.deepEqual(
    plan.seatPositions.map(({ id, row, column }) => [id, row, column]),
    [
      ["seat-1", 0, 0],
      ["seat-2", 0, 2],
      ["seat-4", 1, 0],
      ["seat-5", 1, 2],
    ],
  );
  assert.deepEqual(
    numberSeats(plan.seatPositions).map((seat) => seat.label),
    ["01번", "02번", "03번", "04번"],
  );
  assert.equal(seats[3].row, 2);
});

test("deleting a column retains the expansion cell and allows adding it back", () => {
  const plan = removeSeatLine(seats, "column", 0, 4, 4);
  assert.deepEqual(plan.removedIds, ["seat-1", "seat-4"]);
  assert.equal(plan.gridColumns, 3);
  assert.deepEqual(
    plan.seatPositions.map((seat) => seat.column),
    [1, 0, 1],
  );
  const newPositions = getAddedLinePositions(
    "column",
    plan.gridRows,
    plan.gridColumns,
  );
  assert.ok(newPositions.every((seat) => seat.column === 2));
  assert.deepEqual(
    getExpandedGridSize(newPositions, plan.gridRows, plan.gridColumns),
    { gridRows: 4, gridColumns: 4 },
  );
});

test("empty lines can be deleted but the final actual line and expansion line cannot", () => {
  const plan = removeSeatLine([], "row", 1, 4, 4);
  assert.deepEqual(plan, {
    gridRows: 3,
    gridColumns: 4,
    removedIds: [],
    seatPositions: [],
  });
  assert.equal(removeSeatLine([], "row", 0, 2, 4), null);
  assert.equal(removeSeatLine([], "column", 0, 4, 2), null);
  assert.equal(removeSeatLine(seats, "row", 3, 4, 4), null);
  assert.equal(removeSeatLine(seats, "column", -1, 4, 4), null);
});

test("editing grid coordinates are independent of occupied seats", () => {
  const fullGrid = { firstColumn: 0, columnCount: 11, rowCount: 7 };
  for (const positions of [[], [{ id: "seat-61", row: 2, column: 8 }], seats]) {
    assert.deepEqual(getSeatGridView(positions, 7, 11, true), fullGrid);
  }
  assert.deepEqual(
    getSeatGridView([{ id: "seat-61", row: 2, column: 8 }], 7, 11, false),
    { firstColumn: 8, columnCount: 1, rowCount: 3 },
  );
});

test("adding at the expansion corner retains existing coordinates", () => {
  const position = { id: "seat-61", row: 6, column: 10 };
  const size = getExpandedGridSize([position], 7, 11);
  assert.deepEqual(size, { gridRows: 8, gridColumns: 12 });
  assert.deepEqual(
    getSeatGridView([position], size.gridRows, size.gridColumns, true),
    { firstColumn: 0, columnCount: 12, rowCount: 8 },
  );
  assert.equal(numberSeats([position])[0].label, "01번");
});

test("moving a seat into an occupied cell swaps IDs without duplicates", () => {
  const plan = planSeatMove(
    seats,
    "seat-1",
    ["seat-1"],
    { row: 0, column: 2 },
    4,
    4,
  );
  assert.equal(plan.isSwap, true);
  assert.equal(plan.error, null);
  assert.equal(
    plan.updatedSeats.find((seat) => seat.id === "seat-1").column,
    2,
  );
  assert.equal(
    plan.updatedSeats.find((seat) => seat.id === "seat-2").column,
    0,
  );
  assert.equal(
    new Set(plan.updatedSeats.map((seat) => `${seat.row}:${seat.column}`)).size,
    seats.length,
  );
});

test("middle insertion shifts existing seats without changing IDs", async () => {
  const { planLineInsertion } =
    await import("../../src/features/seating/utils/seatLayout.ts");
  const plan = planLineInsertion(seats, "column", 1, 4, 4);
  assert.equal(plan.gridColumns, 5);
  assert.equal(
    plan.seatPositions.find((seat) => seat.id === "seat-2").column,
    3,
  );
  assert.deepEqual(plan.addedPositions, [
    { row: 0, column: 1 },
    { row: 1, column: 1 },
    { row: 2, column: 1 },
  ]);
  assert.equal(planLineInsertion(seats, "row", 4, 4, 4), null);
});

test("group exchange preserves seat identities and relative offsets", () => {
  const group = [
    { id: "seat-1", row: 0, column: 0 },
    { id: "seat-2", row: 1, column: 0 },
    { id: "online-1", row: 0, column: 2 },
    { id: "online-2", row: 1, column: 2 },
  ];
  const plan = planSeatMove(
    group,
    "seat-1",
    ["seat-1", "seat-2"],
    { row: 0, column: 2 },
    4,
    4,
  );
  assert.equal(plan.isSwap, true);
  assert.equal(plan.error, null);
  assert.deepEqual(
    plan.updatedSeats.map(({ id, row, column }) => [id, row, column]),
    [
      ["seat-1", 0, 2],
      ["seat-2", 1, 2],
      ["online-1", 0, 0],
      ["online-2", 1, 0],
    ],
  );
  assert.equal(
    new Set(plan.updatedSeats.map((seat) => `${seat.row}:${seat.column}`)).size,
    group.length,
  );
});

test("overlapping group moves displace occupied cells without duplicate positions", () => {
  const group = [0, 1, 2].map((column) => ({
    id: `seat-${column + 1}`,
    row: 0,
    column,
  }));
  const plan = planSeatMove(
    group,
    "seat-1",
    ["seat-1", "seat-2"],
    { row: 0, column: 1 },
    2,
    4,
  );
  assert.deepEqual(
    plan.updatedSeats.map((seat) => seat.column),
    [1, 2, 0],
  );
  assert.equal(plan.isSwap, true);
  assert.ok(
    planSeatMove(
      group,
      "seat-1",
      ["seat-1", "seat-2"],
      { row: 0, column: 3 },
      2,
      4,
    ).error,
  );
});

// 번호 클릭은 좌석이 일부만 있어도 삭제하며, 빈 줄은 선택 유형의 범위만 채운다.
test("line toggle clears occupied rows and restores empty rows without shifting other seats", () => {
  const mixed = [...seats, { id: "online-6", row: 0, column: 4 }];
  assert.deepEqual(planLineToggle(mixed, "onsite", "row", 0, 4, 6), {
    action: "clear",
    seatIds: ["seat-1", "seat-2"],
  });
  assert.deepEqual(planLineToggle(mixed, "online", "row", 0, 4, 6), {
    action: "clear",
    seatIds: ["online-6"],
  });
  assert.deepEqual(
    planLineToggle(
      mixed.filter((seat) => seat.row !== 0 || seat.id.startsWith("online-")),
      "onsite",
      "row",
      0,
      4,
      6,
    ),
    {
      action: "fill",
      positions: [0, 1, 2].map((column) => ({ row: 0, column })),
    },
  );
});

test("line toggle clears partial columns, allows aisle expansion, and excludes expansion headers", () => {
  const mixed = [...seats, { id: "online-1", row: 0, column: 4 }];
  assert.deepEqual(planLineToggle(mixed, "onsite", "column", 0, 4, 6), {
    action: "clear",
    seatIds: ["seat-1", "seat-4"],
  });
  assert.deepEqual(
    planLineToggle(
      mixed.filter((seat) => seat.column !== 0),
      "onsite",
      "column",
      0,
      4,
      6,
    ),
    {
      action: "fill",
      positions: [
        { row: 0, column: 0 },
        { row: 1, column: 0 },
        { row: 2, column: 0 },
      ],
    },
  );
  assert.deepEqual(planLineToggle(mixed, "onsite", "column", 3, 4, 6), {
    action: "fill",
    positions: [0, 1, 2].map((row) => ({ row, column: 3 })),
  });
  assert.equal(planLineToggle(mixed, "onsite", "column", 4, 4, 6), null);
  assert.deepEqual(planLineToggle(mixed, "online", "column", 3, 4, 6), {
    action: "fill",
    positions: [{ row: 0, column: 3 }],
  });
  assert.equal(planLineToggle(mixed, "onsite", "row", -1, 4, 6), null);
  assert.equal(planLineToggle(mixed, "onsite", "row", 3, 4, 6), null);
  assert.equal(planLineToggle(mixed, "onsite", "column", 5, 4, 6), null);
});

const defaultMixedSeats = Array.from({ length: 6 }, (_, row) => [
  ...Array.from({ length: 10 }, (_, column) => ({
    id: `seat-${row * 10 + column + 1}`,
    row,
    column,
  })),
  ...Array.from({ length: 2 }, (_, offset) => ({
    id: `online-${row * 2 + offset + 1}`,
    row,
    column: 11 + offset,
  })),
]).flat();

for (const area of ["onsite", "online"]) {
  for (const axis of ["row", "column"]) {
    test(`adding and clearing a ${area} ${axis} restores the grid and aisle`, () => {
      const additions = getAreaExpansionPositions(
        defaultMixedSeats,
        area,
        axis,
      ).map((position, index) => ({
        ...position,
        id: `${area === "online" ? "online" : "seat"}-${100 + index}`,
      }));
      const expanded = maintainOnlineAisle(
        [...defaultMixedSeats, ...additions],
        7,
        14,
      );
      const addedIds = new Set(additions.map((seat) => seat.id));
      const expandedIndex = expanded.seatPositions.find((seat) =>
        addedIds.has(seat.id),
      )[axis];
      const toggle = planLineToggle(
        expanded.seatPositions,
        area,
        axis,
        expandedIndex,
        expanded.gridRows,
        expanded.gridColumns,
      );
      assert.equal(toggle.action, "clear");
      assert.deepEqual(new Set(toggle.seatIds), addedIds);
      const remaining = expanded.seatPositions.filter(
        (seat) => !addedIds.has(seat.id),
      );
      assert.deepEqual(
        compactVacatedSeatLines(
          expanded.seatPositions,
          remaining,
          expanded.gridRows,
          expanded.gridColumns,
        ),
        {
          gridRows: 7,
          gridColumns: 14,
          seatPositions: defaultMixedSeats,
        },
      );
    });
  }
}

test("a row remains if another seat type or a protected seat is still present", () => {
  const remaining = defaultMixedSeats.filter(
    (seat) =>
      seat.row !== 5 || seat.id.startsWith("online-") || seat.id === "seat-51",
  );
  const compacted = compactVacatedSeatLines(
    defaultMixedSeats,
    remaining,
    7,
    14,
  );
  assert.deepEqual(compacted, {
    gridRows: 7,
    gridColumns: 14,
    seatPositions: remaining,
  });
  assert.equal(
    numberSeats(compacted.seatPositions, new Map([["seat-51", 51]])).find(
      (seat) => seat.id === "seat-51",
    ).seatNumber,
    51,
  );
});

test("deleting individual seats only removes a line when its last seat disappears", () => {
  const original = [
    ...defaultMixedSeats,
    { id: "seat-100", row: 6, column: 0 },
    { id: "seat-101", row: 6, column: 1 },
  ];
  const partial = compactVacatedSeatLines(
    original,
    original.filter((seat) => seat.id !== "seat-100"),
    8,
    14,
  );
  assert.equal(partial.gridRows, 8);
  const cleared = compactVacatedSeatLines(
    partial.seatPositions,
    defaultMixedSeats,
    partial.gridRows,
    partial.gridColumns,
  );
  assert.deepEqual(cleared, {
    gridRows: 7,
    gridColumns: 14,
    seatPositions: defaultMixedSeats,
  });
});

test("multiple vacated interior lines collapse without removing pre-existing gaps or changing IDs", () => {
  const original = [
    { id: "seat-1", row: 0, column: 0 },
    { id: "seat-2", row: 1, column: 1 },
    { id: "seat-3", row: 3, column: 3 },
    { id: "online-1", row: 4, column: 5, seatNumber: 7 },
  ];
  assert.deepEqual(
    compactVacatedSeatLines(original, [original[0], original[3]], 6, 7),
    {
      gridRows: 4,
      gridColumns: 5,
      seatPositions: [original[0], { ...original[3], row: 2, column: 3 }],
    },
  );
});

test("deleting all seats preserves the minimum grid and expansion controls", () => {
  assert.deepEqual(compactVacatedSeatLines(defaultMixedSeats, [], 7, 14), {
    gridRows: 2,
    gridColumns: 2,
    seatPositions: [],
  });
});

function assertSingleAisle(seatPositions) {
  const onsite = seatPositions.filter((seat) => seat.id.startsWith("seat-"));
  const online = seatPositions.filter((seat) => seat.id.startsWith("online-"));
  assert.equal(
    Math.min(...online.map((seat) => seat.column)) -
      Math.max(...onsite.map((seat) => seat.column)),
    2,
  );
  assert.equal(
    new Set(seatPositions.map((seat) => `${seat.row}:${seat.column}`)).size,
    seatPositions.length,
  );
}

for (const area of ["onsite", "online"]) {
  test(`initial column 11 adds a ${area} column and preserves a single aisle`, () => {
    const plan = planLineToggle(defaultMixedSeats, area, "column", 10, 7, 14);
    assert.equal(plan.action, "fill");
    assert.deepEqual(
      plan.positions,
      Array.from({ length: 6 }, (_, row) => ({ row, column: 10 })),
    );
    const added = plan.positions.map((position, index) => ({
      id: `${area === "online" ? "online" : "seat"}-${100 + index}`,
      ...position,
    }));
    const expanded = maintainOnlineAisle(
      [...defaultMixedSeats, ...added],
      7,
      14,
    );
    assertSingleAisle(expanded.seatPositions);
    assert.equal(expanded.gridColumns, 15);
    const addedIds = new Set(added.map((seat) => seat.id));
    const cleared = compactVacatedSeatLines(
      expanded.seatPositions,
      expanded.seatPositions.filter((seat) => !addedIds.has(seat.id)),
      expanded.gridRows,
      expanded.gridColumns,
    );
    assert.deepEqual(
      maintainOnlineAisle(
        cleared.seatPositions,
        cleared.gridRows,
        cleared.gridColumns,
      ),
      {
        gridRows: 7,
        gridColumns: 14,
        seatPositions: defaultMixedSeats,
      },
    );
  });
}

test("deleting the aisle itself restores it without changing seat positions", () => {
  const removed = removeSeatLine(defaultMixedSeats, "column", 10, 7, 14);
  assert.deepEqual(
    maintainOnlineAisle(
      removed.seatPositions,
      removed.gridRows,
      removed.gridColumns,
    ),
    {
      gridRows: 7,
      gridColumns: 14,
      seatPositions: defaultMixedSeats,
    },
  );
});

test("moving a seat into the aisle shifts online seats without changing their IDs", () => {
  const plan = planSeatMove(
    defaultMixedSeats,
    "seat-10",
    ["seat-10"],
    { row: 0, column: 10 },
    7,
    14,
  );
  const result = maintainOnlineAisle(plan.updatedSeats, 7, 14);
  assertSingleAisle(result.seatPositions);
  assert.equal(
    result.seatPositions.find((seat) => seat.id === "seat-10").column,
    10,
  );
  assert.equal(
    result.seatPositions.find((seat) => seat.id === "online-1").column,
    12,
  );
});

test("an oversized aisle is reduced to one column while online relative positions remain unchanged", () => {
  const separated = defaultMixedSeats.map((seat) =>
    seat.id.startsWith("online-") ? { ...seat, column: seat.column + 3 } : seat,
  );
  const normalized = maintainOnlineAisle(separated, 7, 17);
  assertSingleAisle(normalized.seatPositions);
  assert.deepEqual(normalized, {
    gridRows: 7,
    gridColumns: 14,
    seatPositions: defaultMixedSeats,
  });
});

test("onsite auto-numbering preserves moved positions, stable IDs and protected numbers", async () => {
  const { renumberSeatsForEdit, numberSavedSeats } =
    await import("../../src/features/seating/utils/seatLayout.ts");
  const initial = [
    { id: "seat-1", row: 0, column: 0, seatNumber: 1 },
    { id: "seat-2", row: 0, column: 2, seatNumber: 2 },
    { id: "seat-3", row: 1, column: 1, seatNumber: 5 },
  ];
  const protectedNumbers = new Map([["seat-3", 5]]);
  const moved = planSeatMove(
    initial,
    "seat-2",
    ["seat-2"],
    { row: 0, column: 0 },
    3,
    4,
    new Set(["seat-3"]),
  );
  const numbered = renumberSeatsForEdit(
    [...moved.updatedSeats, { id: "seat-61", row: 0, column: 1 }],
    protectedNumbers,
  );
  assert.deepEqual(
    numberSavedSeats(numbered).map(({ id, seatNumber }) => [id, seatNumber]),
    [
      ["seat-2", 1],
      ["seat-61", 2],
      ["seat-1", 3],
      ["seat-3", 5],
    ],
  );
  assert.deepEqual(
    numbered.find((seat) => seat.id === "seat-3"),
    initial[2],
  );
});

test("protected seats cannot be dragged or swapped; unprotected group members remain movable", () => {
  const protectedSeatIds = new Set(["seat-2"]);
  for (const [dragged, selected, target] of [
    ["seat-2", ["seat-2"], { row: 0, column: 1 }],
    ["seat-1", ["seat-1"], { row: 0, column: 2 }],
  ]) {
    assert.match(
      planSeatMove(seats, dragged, selected, target, 4, 4, protectedSeatIds)
        .error,
      /접속/,
    );
  }
  assert.equal(
    planSeatMove(
      seats,
      "seat-1",
      ["seat-1"],
      { row: 0, column: 1 },
      4,
      4,
      protectedSeatIds,
    ).error,
    null,
  );
  const groupMove = planSeatMove(
    seats,
    "seat-1",
    ["seat-1", "seat-2"],
    { row: 1, column: 0 },
    4,
    4,
    protectedSeatIds,
  );
  assert.equal(groupMove.error, null);
  assert.deepEqual(groupMove.movingSeatIds, ["seat-1"]);
  assert.deepEqual(
    groupMove.updatedSeats.find((seat) => seat.id === "seat-2"),
    seats.find((seat) => seat.id === "seat-2"),
  );
});

test("position guard detects line insertion, compaction, aisle shift and deletion", async () => {
  const { changesProtectedSeatPosition, planLineInsertion } =
    await import("../../src/features/seating/utils/seatLayout.ts");
  const original = [
    { id: "seat-1", row: 0, column: 0 },
    { id: "seat-2", row: 1, column: 1 },
    { id: "online-1", row: 1, column: 3 },
  ];
  const protectedSeatIds = new Set(["seat-2", "online-1"]);
  const check = (candidate) =>
    changesProtectedSeatPosition(original, candidate, protectedSeatIds);
  assert.equal(check(original), false);
  assert.equal(
    check(planLineInsertion(original, "row", 0, 3, 5).seatPositions),
    true,
  );
  assert.equal(
    check(
      compactVacatedSeatLines(original, original.slice(1), 3, 5).seatPositions,
    ),
    true,
  );
  assert.equal(
    check(
      maintainOnlineAisle(
        [...original, { id: "seat-61", row: 0, column: 2 }],
        3,
        5,
      ).seatPositions,
    ),
    true,
  );
  assert.equal(check(original.filter((seat) => seat.id !== "online-1")), true);
});

test("line toggle clears unprotected seats and can refill a row containing a protected seat", () => {
  const original = [
    { id: "seat-1", row: 0, column: 0 },
    { id: "seat-2", row: 0, column: 1 },
    { id: "seat-3", row: 1, column: 0 },
    { id: "seat-4", row: 1, column: 1 },
  ];
  const protectedSeatIds = new Set(["seat-1"]);
  const clear = planLineToggle(
    original,
    "onsite",
    "row",
    0,
    3,
    3,
    protectedSeatIds,
  );
  assert.deepEqual(clear, { action: "clear", seatIds: ["seat-2"] });
  const remaining = original.filter((seat) => seat.id !== "seat-2");
  assert.deepEqual(
    planLineToggle(remaining, "onsite", "row", 0, 3, 3, protectedSeatIds),
    { action: "fill", positions: [{ row: 0, column: 1 }] },
  );
});

test("deleting seats compacts only lines that do not shift protected seats", () => {
  const original = [
    { id: "seat-1", row: 0, column: 0 },
    { id: "seat-2", row: 1, column: 1 },
    { id: "seat-3", row: 2, column: 2 },
    { id: "seat-4", row: 3, column: 3 },
  ];
  const remaining = [original[1], original[3]];
  const compacted = compactVacatedSeatLines(
    original,
    remaining,
    5,
    5,
    new Set(["seat-2"]),
  );
  assert.deepEqual(compacted, {
    gridRows: 4,
    gridColumns: 4,
    seatPositions: [original[1], { ...original[3], row: 2, column: 2 }],
  });
});

test("column 11 expands with protected online seats and restores the draft on clearing", async () => {
  const { changesProtectedSeatLayout, renumberSeatsForEdit } =
    await import("../../src/features/seating/utils/seatLayout.ts");
  const protectedSeatIds = new Set(["online-1", "online-4", "seat-11"]);
  const protectedNumbers = new Map([
    ["online-1", 1],
    ["online-4", 4],
    ["seat-11", 11],
  ]);
  const toggle = planLineToggle(
    defaultMixedSeats,
    "onsite",
    "column",
    10,
    7,
    14,
    protectedSeatIds,
  );
  assert.equal(toggle.action, "fill");
  assert.deepEqual(
    toggle.positions,
    getAreaExpansionPositions(defaultMixedSeats, "onsite", "column"),
  );
  const addedSeats = toggle.positions.map((position, index) => ({
    id: `seat-${61 + index}`,
    ...position,
  }));
  const expanded = maintainOnlineAisle(
    [...defaultMixedSeats, ...addedSeats],
    7,
    14,
    protectedSeatIds,
    defaultMixedSeats,
  );
  assertSingleAisle(expanded.seatPositions);
  assert.equal(expanded.gridColumns, 15);
  assert.equal(
    changesProtectedSeatLayout(
      defaultMixedSeats,
      expanded.seatPositions,
      protectedSeatIds,
    ),
    false,
  );
  for (const original of defaultMixedSeats) {
    const proposed = expanded.seatPositions.find(
      (seat) => seat.id === original.id,
    );
    assert.deepEqual(proposed, {
      ...original,
      column: original.column + Number(original.id.startsWith("online-")),
    });
  }
  const numbered = renumberSeatsForEdit(
    expanded.seatPositions,
    protectedNumbers,
  );
  for (const [id, number] of protectedNumbers)
    assert.equal(numbered.find((seat) => seat.id === id).seatNumber, number);
  const remaining = expanded.seatPositions.filter(
    (seat) => !addedSeats.some((added) => added.id === seat.id),
  );
  const compacted = compactVacatedSeatLines(
    expanded.seatPositions,
    remaining,
    7,
    15,
    protectedSeatIds,
  );
  assert.deepEqual(
    maintainOnlineAisle(
      compacted.seatPositions,
      compacted.gridRows,
      compacted.gridColumns,
      protectedSeatIds,
      defaultMixedSeats,
    ),
    { gridRows: 7, gridColumns: 14, seatPositions: defaultMixedSeats },
  );
  assert.equal(
    changesProtectedSeatLayout(
      defaultMixedSeats,
      expanded.seatPositions.filter((seat) => seat.id !== "online-1"),
      protectedSeatIds,
    ),
    true,
  );
  assert.equal(
    changesProtectedSeatLayout(
      defaultMixedSeats,
      expanded.seatPositions.map((seat) =>
        seat.id === "online-1" ? { ...seat, row: 6 } : seat,
      ),
      protectedSeatIds,
    ),
    true,
  );
  assert.equal(
    changesProtectedSeatLayout(
      defaultMixedSeats,
      defaultMixedSeats.map((seat) =>
        seat.id === "online-1" ? { ...seat, column: 14 } : seat,
      ),
      protectedSeatIds,
    ),
    true,
  );
  assert.match(
    planSeatMove(
      expanded.seatPositions,
      "online-1",
      ["online-1"],
      { row: 6, column: 12 },
      7,
      15,
      protectedSeatIds,
    ).error,
    /접속/,
  );
});
