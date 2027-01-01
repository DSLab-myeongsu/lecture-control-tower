import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createSeatLayoutStore } from "../../src/repositories/seatLayout.js";
import {
  parseOnlineCode,
  seatNumberText,
} from "../../../shared/seat-number.mjs";
import { createSessionActions } from "../../src/services/sessionActions.js";

test("default layout shares coordinates, leaves one aisle, and uses independent numbering", () => {
  const store = createSeatLayoutStore();
  const layout = store.snapshot();
  assert.equal(layout.seatPositions.length, 72);
  assert.equal(layout.gridRows, 7);
  assert.equal(layout.gridColumns, 14);
  assert.equal(
    layout.seatPositions.filter((seat) => seat.id.startsWith("seat-")).length,
    60,
  );
  assert.deepEqual(
    layout.seatPositions
      .filter((seat) => seat.id.startsWith("online-"))
      .map(({ row, column }) => [row, column]),
    [
      [0, 11],
      [0, 12],
      [1, 11],
      [1, 12],
      [2, 11],
      [2, 12],
      [3, 11],
      [3, 12],
      [4, 11],
      [4, 12],
      [5, 11],
      [5, 12],
    ],
  );
  assert.ok(layout.seatPositions.every((seat) => seat.column !== 10));
  assert.equal(store.seatIdFor(60), "seat-60");
  assert.equal(store.seatIdFor(12, "online"), undefined);
});

test("unified revision, aisle validation, collision validation and connection protection", () => {
  const store = createSeatLayoutStore();
  assert.equal(
    store.claimOnlineSeat(1, () => false),
    "online-1",
  );
  const original = store.snapshot();
  const connected = new Set(["seat-1", "online-1"]);
  assert.equal(
    store.update(
      {
        ...original,
        seatPositions: original.seatPositions.filter(
          (seat) => seat.id !== "online-1",
        ),
      },
      connected,
    ).status,
    409,
  );
  assert.equal(
    store.update(
      {
        ...original,
        seatPositions: original.seatPositions.filter(
          (seat) => seat.id !== "seat-1",
        ),
      },
      connected,
    ).status,
    409,
  );
  const collision = original.seatPositions.map((seat) =>
    seat.id === "online-1" ? { ...seat, row: 0, column: 0 } : seat,
  );
  assert.equal(
    store.update({ ...original, seatPositions: collision }, connected).status,
    400,
  );
  const swapped = original.seatPositions.map((seat) =>
    seat.id === "online-1"
      ? { ...seat, row: 0, column: 0 }
      : seat.id === "seat-1"
        ? { ...seat, row: 0, column: 11 }
        : seat,
  );
  assert.equal(
    store.update({ ...original, seatPositions: swapped }, connected).status,
    400,
  );
  const protectedSwap = original.seatPositions.map((seat) =>
    seat.id === "seat-1"
      ? { ...seat, column: 1 }
      : seat.id === "seat-2"
        ? { ...seat, column: 0 }
        : seat,
  );
  assert.equal(
    store.update({ ...original, seatPositions: protectedSwap }, connected)
      .status,
    409,
  );
  assert.deepEqual(store.snapshot(), original);
  const validSwap = original.seatPositions.map((seat) =>
    seat.id === "seat-2"
      ? { ...seat, column: 2 }
      : seat.id === "seat-3"
        ? { ...seat, column: 1 }
        : seat,
  );
  assert.equal(
    store.update({ ...original, seatPositions: validSwap }, connected).status,
    200,
  );
  assert.equal(store.numberFor("online-1"), 1);
  assert.equal(store.numberFor("seat-1"), 1);
  assert.equal(store.seatIdFor(1), "seat-1");
  assert.equal(store.numberFor("seat-2"), 3);
  assert.equal(store.numberFor("seat-3"), 2);
  assert.equal(store.seatIdFor(2), "seat-3");
  assert.equal(store.seatIdFor(3), "seat-2");
  assert.equal(store.seatIdFor(1, "online"), "online-1");
  assert.equal(store.update(original).status, 409);
  const current = store.snapshot();
  assert.equal(
    store.update(
      {
        ...current,
        nextSeatId: 62,
        gridRows: 8,
        seatPositions: [
          ...current.seatPositions,
          { id: "online-61", row: 6, column: 11 },
        ],
      },
      connected,
    ).status,
    200,
  );
  // 온라인 좌석을 추가해도 입력된 번호는 유지하고 나머지만 빈 좌석 번호로 채운다.
  assert.equal(store.seatIdFor(1, "online"), "online-1");
  assert.equal(store.seatIdFor(10012, "online"), "online-61");
});

test("online seat count limit still applies across the unified grid", () => {
  const store = createSeatLayoutStore();
  const original = store.snapshot();
  const positions = Array.from({ length: 101 }, (_, index) => ({
    id: `online-${index + 1}`,
    row: Math.floor(index / 10),
    column: index % 10,
  }));
  assert.equal(
    store.update({
      ...original,
      gridRows: 12,
      gridColumns: 11,
      nextSeatId: 102,
      seatPositions: positions,
    }).status,
    400,
  );
});

test("connected high numbers survive deletion and reserve their numbers", () => {
  const store = createSeatLayoutStore();
  const inUse = new Set(
    Array.from({ length: 9 }, (_, index) => `online-${index + 1}`),
  );
  assert.equal(
    store.claimOnlineSeat(1234, (id) => inUse.has(id)),
    "online-10",
  );
  const original = store.snapshot();
  const connected = new Set(["seat-60", "online-10"]);
  const remaining = original.seatPositions.filter(
    (seat) =>
      connected.has(seat.id) ||
      seat.id === "seat-2" ||
      seat.id === "online-1" ||
      seat.id === "online-2",
  );
  const result = store.update(
    {
      ...original,
      seatPositions: remaining.map((seat) => ({ ...seat, seatNumber: 1 })),
    },
    connected,
  );
  assert.equal(result.status, 200);
  assert.equal(store.seatIdFor(60), "seat-60");
  assert.equal(store.seatIdFor(1234, "online"), "online-10");
  assert.equal(store.seatIdFor(1), "seat-2");
  assert.equal(store.seatIdFor(10002, "online"), "online-2");
  assert.equal(store.seatIdFor(2), undefined);
  assert.equal(store.numberFor("seat-60"), 60);
  assert.equal(store.update(store.snapshot(), connected).status, 200);
  assert.equal(store.numberFor("seat-60"), 60);
});

test("deleted seat IDs cannot be reused and explicit reset restores defaults", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "lct-seat-reset-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "layout.json");
  const store = createSeatLayoutStore(file);
  const original = store.snapshot();
  const deleted = store.update({
    ...original,
    seatPositions: original.seatPositions.filter(
      (seat) => seat.id !== "seat-1",
    ),
  });
  assert.equal(deleted.status, 200);
  assert.equal(
    store.update({ ...deleted.layout, seatPositions: original.seatPositions })
      .status,
    400,
  );
  assert.deepEqual(createSeatLayoutStore(file).snapshot(), deleted.layout);
  const reset = createSeatLayoutStore(file, { reset: true }).snapshot();
  assert.notEqual(reset.generation, original.generation);
  assert.deepEqual({ ...reset, generation: original.generation }, original);
});

test("adding seats renumbers both areas left to right without relocating IDs", () => {
  const store = createSeatLayoutStore();
  const original = store.snapshot();
  const candidate = {
    ...original,
    nextSeatId: 63,
    seatPositions: [
      ...original.seatPositions.filter(
        (seat) => !["seat-1", "online-1"].includes(seat.id),
      ),
      { id: "seat-61", row: 0, column: 0, seatNumber: 99 },
      { id: "online-62", row: 0, column: 11, seatNumber: 99 },
    ],
  };
  assert.equal(store.update(candidate).status, 200);
  assert.equal(store.seatIdFor(1), "seat-61");
  assert.equal(store.seatIdFor(10001, "online"), "online-62");
  assert.deepEqual(
    store.snapshot().seatPositions.find((seat) => seat.id === "seat-61"),
    { id: "seat-61", row: 0, column: 0, seatNumber: 1 },
  );
});

test("adding before a protected number succeeds using an unused number", () => {
  const store = createSeatLayoutStore();
  const initial = store.snapshot();
  const candidate = {
    ...initial,
    nextSeatId: 62,
    seatPositions: initial.seatPositions.map((seat) =>
      seat.id === "seat-1" ? { ...seat, row: 6, column: 0 } : seat,
    ),
    gridRows: 8,
  };
  const layout = store.update(candidate).layout;
  assert.equal(store.numberFor("seat-2"), 1);
  const added = {
    ...layout,
    nextSeatId: 63,
    seatPositions: [
      ...layout.seatPositions,
      { id: "seat-62", row: 0, column: 0 },
    ],
  };
  const result = store.update(added, new Set(["seat-2"]));
  assert.equal(result.status, 200);
  assert.equal(store.numberFor("seat-2"), 1);
  assert.equal(store.numberFor("seat-62"), 2);
  assert.deepEqual(
    result.layout.seatPositions.find((seat) => seat.id === "seat-2"),
    layout.seatPositions.find((seat) => seat.id === "seat-2"),
  );
  const numbers = result.layout.seatPositions
    .filter((seat) => seat.id.startsWith("seat-"))
    .map((seat) => seat.seatNumber);
  assert.equal(numbers.length, new Set(numbers).size);
});

test("dashboard action independently blocks active and recovering seat movement", async () => {
  const store = createSeatLayoutStore();
  const original = store.snapshot();
  const action = createSessionActions({
    students: new Map([["seat-1", {}]]),
    recoverableStudents: new Map([
      ["online-1", { expiresAt: Date.now() + 60000 }],
    ]),
    activityLogs: { run: { id: "test-run" } },
    seatLayout: store,
    notify() {},
    broadcastStudents() {},
    log() {},
  });
  const submit = (seatPositions) =>
    action({
      role: "dashboard",
      action: "seat-layout",
      body: { ...original, runId: "test-run", seatPositions },
    });
  for (const [first, second] of [
    ["seat-1", "seat-2"],
    ["online-1", "online-2"],
  ]) {
    const candidate = original.seatPositions.map((seat) =>
      seat.id === first
        ? { ...seat, column: seat.column + 1 }
        : seat.id === second
          ? { ...seat, column: seat.column - 1 }
          : seat,
    );
    assert.equal((await submit(candidate)).status, 409);
    assert.deepEqual(store.snapshot(), original);
  }
  assert.equal((await submit(original.seatPositions)).status, 200);
});

test("online and onsite column expansions preserve protected coordinates and numbers when feasible", () => {
  const store = createSeatLayoutStore();
  const original = store.snapshot();
  const protectedSeatIds = new Set(["seat-11", "seat-60"]);
  const additions = Array.from({ length: 6 }, (_, row) => ({
    id: `seat-${61 + row}`,
    row,
    column: 10,
  }));
  const candidate = {
    ...original,
    gridColumns: 15,
    nextSeatId: 67,
    seatPositions: [
      ...original.seatPositions.map((seat) =>
        seat.id.startsWith("online-")
          ? { ...seat, column: seat.column + 1 }
          : seat,
      ),
      ...additions,
    ],
  };
  const expanded = store.update(candidate, protectedSeatIds);
  assert.equal(expanded.status, 200);
  for (const id of protectedSeatIds) {
    assert.deepEqual(
      expanded.layout.seatPositions.find((seat) => seat.id === id),
      original.seatPositions.find((seat) => seat.id === id),
    );
  }
  const inUse = new Set(["online-1", "online-2"]);
  assert.equal(
    store.claimOnlineSeat(3, (id) => inUse.has(id)),
    "online-3",
  );
  const beforeOnline = store.snapshot();
  const protectedOnline = new Set(["online-3"]);
  const onlineAdditions = Array.from({ length: 6 }, (_, row) => ({
    id: `online-${67 + row}`,
    row,
    column: 14,
  }));
  const onlineExpanded = store.update(
    {
      ...beforeOnline,
      gridColumns: 16,
      nextSeatId: 73,
      seatPositions: [...beforeOnline.seatPositions, ...onlineAdditions],
    },
    protectedOnline,
  );
  assert.equal(onlineExpanded.status, 200);
  assert.deepEqual(
    onlineExpanded.layout.seatPositions.find((seat) => seat.id === "online-3"),
    beforeOnline.seatPositions.find((seat) => seat.id === "online-3"),
  );
});

test("wider aisle is accepted without displacing a protected online seat and survives reload", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-aisle-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "layout.json");
  const store = createSeatLayoutStore(file);
  const original = store.snapshot();
  const remaining = original.seatPositions.filter(
    (seat) => seat.id.startsWith("online-") || seat.column < 9,
  );
  const result = store.update(
    { ...original, seatPositions: remaining },
    new Set(["online-1"]),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(
    result.layout.seatPositions.find((seat) => seat.id === "online-1"),
    original.seatPositions.find((seat) => seat.id === "online-1"),
  );
  assert.deepEqual(createSeatLayoutStore(file).snapshot(), result.layout);
  const invalid = {
    ...result.layout,
    seatPositions: [...remaining, { id: "seat-61", row: 0, column: 10 }],
    nextSeatId: 62,
  };
  assert.equal(store.update(invalid, new Set(["online-1"])).status, 400);
});

test("onsite column 11 shifts the online block while preserving active and recovering sessions", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-online-shift-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "layout.json");
  const store = createSeatLayoutStore(file);
  const original = store.snapshot();
  const action = createSessionActions({
    students: new Map([
      ["online-1", {}],
      ["seat-11", {}],
    ]),
    recoverableStudents: new Map([
      ["online-4", { expiresAt: Date.now() + 60000 }],
    ]),
    activityLogs: { run: { id: "test-run" } },
    seatLayout: store,
    notify() {},
    broadcastStudents() {},
    log() {},
  });
  const additions = Array.from({ length: 6 }, (_, row) => ({
    id: `seat-${61 + row}`,
    row,
    column: 10,
  }));
  const candidate = {
    ...original,
    gridColumns: 15,
    nextSeatId: 67,
    seatPositions: [
      ...original.seatPositions.map((seat) =>
        seat.id.startsWith("online-")
          ? { ...seat, column: seat.column + 1 }
          : seat,
      ),
      ...additions,
    ],
  };
  const submit = (body) =>
    action({
      role: "dashboard",
      action: "seat-layout",
      body: { ...body, runId: "test-run" },
    });
  for (const seatPositions of [
    candidate.seatPositions.filter((seat) => seat.id !== "online-1"),
    candidate.seatPositions.map((seat) =>
      seat.id === "online-1" ? { ...seat, row: 6 } : seat,
    ),
    candidate.seatPositions.map((seat) =>
      seat.id === "online-4" ? { ...seat, column: 14 } : seat,
    ),
  ]) {
    assert.equal(
      (
        await submit({
          ...candidate,
          gridRows: 8,
          gridColumns: 16,
          seatPositions,
        })
      ).status,
      409,
    );
  }
  assert.equal((await submit(candidate)).status, 200);
  const saved = store.snapshot();
  for (const originalSeat of original.seatPositions.filter((seat) =>
    seat.id.startsWith("online-"),
  )) {
    assert.deepEqual(
      saved.seatPositions.find((seat) => seat.id === originalSeat.id),
      { ...originalSeat, column: originalSeat.column + 1 },
    );
  }
  assert.equal(store.numberFor("seat-11"), 11);
  assert.deepEqual(createSeatLayoutStore(file).snapshot(), saved);
  assert.equal(
    (
      await submit({
        ...saved,
        gridColumns: 16,
        seatPositions: saved.seatPositions.map((seat) =>
          seat.id === "online-1" ? { ...seat, column: 14 } : seat,
        ),
      })
    ).status,
    409,
  );
});

const notInUse = () => false;

test("online learners receive a seat numbered with the four digits they typed", () => {
  const store = createSeatLayoutStore();
  const revision = store.snapshot().revision;
  assert.equal(store.claimOnlineSeat(12, notInUse), "online-1");
  assert.equal(store.claimOnlineSeat(10000, notInUse), "online-2");
  // 같은 번호의 현장 좌석과 구분하며 다시 접속하면 같은 좌석을 사용한다.
  assert.equal(store.seatIdFor(12), "seat-12");
  assert.equal(store.claimOnlineSeat(12, notInUse), "online-1");
  assert.equal(store.numberFor("online-2"), 10000);
  assert.equal(store.snapshot().revision, revision);
});

test("online seats are added automatically and then reused from disconnected learners", () => {
  const store = createSeatLayoutStore();
  const inUse = new Set();
  for (let number = 1; number <= 100; number++)
    inUse.add(store.claimOnlineSeat(number, (id) => inUse.has(id)));
  const { seatPositions, gridRows, gridColumns } = store.snapshot();
  const online = seatPositions.filter((seat) => seat.id.startsWith("online-"));
  assert.equal(inUse.size, 100);
  assert.equal(online.length, 100);
  assert.equal(
    new Set(seatPositions.map((seat) => `${seat.row}:${seat.column}`)).size,
    seatPositions.length,
  );
  assert.ok(
    seatPositions.every(
      (seat) => seat.row < gridRows - 1 && seat.column < gridColumns - 1,
    ),
  );
  assert.equal(store.update(store.snapshot(), inUse).status, 200);
  assert.equal(
    store.claimOnlineSeat(5678, (id) => inUse.has(id)),
    null,
  );
  const released = store.seatIdFor(50, "online");
  inUse.delete(released);
  assert.equal(
    store.claimOnlineSeat(5678, (id) => inUse.has(id)),
    released,
  );
  assert.equal(store.seatIdFor(50, "online"), undefined);
});

test("typed numbers survive a TA edit and are cleared when the server restarts", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "lct-online-code-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "layout.json");
  const store = createSeatLayoutStore(file);
  const draft = store.snapshot();
  store.claimOnlineSeat(1234, notInUse);
  // 편집 중에 수강생이 접속해도 저장할 수 있고 입력한 번호를 유지한다.
  assert.equal(store.update(draft, new Set(["online-1"])).status, 200);
  assert.equal(store.seatIdFor(1234, "online"), "online-1");
  const restarted = createSeatLayoutStore(file);
  assert.equal(restarted.seatIdFor(1234, "online"), undefined);
  assert.equal(restarted.numberFor("online-1"), 10001);
});

test("learners with the same digits keep their own ordered numbers", () => {
  const store = createSeatLayoutStore();
  assert.equal(store.claimOnlineSeat(1234, notInUse, "first"), "online-1");
  assert.equal(store.claimOnlineSeat(1234, notInUse, "second"), "online-2");
  assert.equal(store.claimOnlineSeat(1234, notInUse, "third"), "online-3");
  assert.equal(
    seatNumberText("online-2", store.numberFor("online-2")),
    "1234-2",
  );
  // 접속을 해제한 뒤 다시 들어와도 기기마다 처음 배정된 좌석을 사용한다.
  assert.equal(store.claimOnlineSeat(1234, notInUse, "second"), "online-2");
  assert.equal(store.onlineSeatFor(1234, "first"), "online-1");
  assert.equal(store.onlineSeatFor(1234, "other"), null);
  assert.equal(store.update(store.snapshot()).status, 200);
  assert.equal(store.numberFor("online-3"), 301234);
});

test("online numbers are read and displayed in the same form", () => {
  for (const text of ["0012", "0000", "1234-2", "0000-100"])
    assert.equal(seatNumberText("online-1", parseOnlineCode(text)), text);
  for (const text of ["12", "12345", "1234-1", "1234-0", "1234-101", "1234-"])
    assert.equal(parseOnlineCode(text), null);
});
