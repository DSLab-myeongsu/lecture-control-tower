import { randomUUID } from "node:crypto";
import { copyFileSync, readFileSync } from "node:fs";
import { writeAtomicJson } from "../storage/atomicFile.js";

const MAX_ONLINE_SEATS = 100;
const DEFAULT_ROWS = 6;
const DEFAULT_ONSITE_COLUMNS = 10;
const DEFAULT_ONLINE_COUNT = 12;
const DEFAULT_ONLINE_ROWS = DEFAULT_ROWS;
const defaultOnlinePositions = Array.from(
  { length: DEFAULT_ONLINE_COUNT },
  (_, index) => ({
    row: index % DEFAULT_ONLINE_ROWS,
    column:
      DEFAULT_ONSITE_COLUMNS + 1 + Math.floor(index / DEFAULT_ONLINE_ROWS),
  }),
).sort(
  (first, second) => first.row - second.row || first.column - second.column,
);
const DEFAULT_LAYOUT = {
  revision: 0,
  gridRows: DEFAULT_ROWS + 1,
  gridColumns:
    DEFAULT_ONSITE_COLUMNS +
    1 +
    Math.ceil(DEFAULT_ONLINE_COUNT / DEFAULT_ONLINE_ROWS) +
    1,
  nextSeatId: DEFAULT_ROWS * DEFAULT_ONSITE_COLUMNS + 1,
  seatPositions: [
    ...Array.from(
      { length: DEFAULT_ROWS * DEFAULT_ONSITE_COLUMNS },
      (_, index) => ({
        id: `seat-${index + 1}`,
        row: Math.floor(index / DEFAULT_ONSITE_COLUMNS),
        column: index % DEFAULT_ONSITE_COLUMNS,
      }),
    ),
    ...defaultOnlinePositions.map((position, index) => ({
      id: `online-${index + 1}`,
      ...position,
    })),
  ],
};

/** 가능한 경우 행 우선 번호순을 유지하고, 충돌하는 유형만 예약 번호를 건너뛰어 배정한다. */
function assignSeatNumbers(seats, protectedNumbers = new Map()) {
  const assignedNumbers = new Map();
  for (const prefix of ["seat-", "online-"]) {
    const orderedSeats = seats
      .filter((seat) => seat.id.startsWith(prefix))
      .sort(
        (first, second) =>
          first.row - second.row || first.column - second.column,
      );
    const maxNumber = prefix === "online-" ? MAX_ONLINE_SEATS : 10000;
    let nextNumber = 1;
    let ascendingPossible = true;
    for (const seat of orderedSeats) {
      const seatNumber = protectedNumbers.get(seat.id) ?? nextNumber;
      if (seatNumber < nextNumber || seatNumber > maxNumber) {
        ascendingPossible = false;
        break;
      }
      assignedNumbers.set(seat.id, seatNumber);
      nextNumber = seatNumber + 1;
    }
    if (!ascendingPossible) {
      // 접속 좌석의 번호와 ID는 보존하고 나머지 좌석에 빈 번호를 순서대로 할당한다.
      const reservedNumbers = new Set(
        orderedSeats.flatMap((seat) => {
          const number = protectedNumbers.get(seat.id);
          return number === undefined ? [] : [number];
        }),
      );
      nextNumber = 1;
      for (const seat of orderedSeats) {
        const reservedNumber = protectedNumbers.get(seat.id);
        if (reservedNumber !== undefined)
          assignedNumbers.set(seat.id, reservedNumber);
        else {
          while (reservedNumbers.has(nextNumber)) nextNumber++;
          assignedNumbers.set(seat.id, nextNumber++);
        }
      }
    }
  }
  return seats.map(({ id, row, column }) => ({
    id,
    row,
    column,
    seatNumber: assignedNumbers.get(id),
  }));
}

function validateLayout(candidate, minimumNextSeatId = 1) {
  if (
    !candidate ||
    typeof candidate !== "object" ||
    candidate.area !== undefined
  )
    return "통합 좌석 배치를 사용하세요.";
  const { gridRows, gridColumns, nextSeatId, seatPositions } = candidate;
  if (
    ![gridRows, gridColumns, nextSeatId].every(Number.isSafeInteger) ||
    gridRows < 2 ||
    gridColumns < 2 ||
    gridRows * gridColumns > 10000 ||
    nextSeatId < minimumNextSeatId ||
    nextSeatId > 1000000000 ||
    !Array.isArray(seatPositions) ||
    seatPositions.length > 10000
  )
    return "좌석 배치 입력값을 확인하세요.";
  const ids = new Set(),
    positions = new Set();
  let onlineCount = 0,
    lastOnsiteColumn = -1,
    firstOnlineColumn = Infinity;
  for (const seat of seatPositions) {
    if (
      !seat ||
      typeof seat.id !== "string" ||
      !/^(seat|online)-[1-9]\d{0,8}$/.test(seat.id) ||
      !Number.isInteger(seat.row) ||
      !Number.isInteger(seat.column) ||
      seat.row < 0 ||
      seat.column < 0 ||
      seat.row >= gridRows - 1 ||
      seat.column >= gridColumns - 1 ||
      Number(seat.id.split("-")[1]) >= nextSeatId ||
      ids.has(seat.id) ||
      positions.has(`${seat.row}:${seat.column}`)
    )
      return "중복되거나 유효하지 않은 좌석이 있습니다.";
    ids.add(seat.id);
    positions.add(`${seat.row}:${seat.column}`);
    if (seat.id.startsWith("online-")) {
      onlineCount++;
      firstOnlineColumn = Math.min(firstOnlineColumn, seat.column);
    } else lastOnsiteColumn = Math.max(lastOnsiteColumn, seat.column);
  }
  if (onlineCount > MAX_ONLINE_SEATS)
    return "온라인 좌석은 최대 100석까지 배치할 수 있습니다.";
  if (
    lastOnsiteColumn >= 0 &&
    onlineCount &&
    firstOnlineColumn < lastOnsiteColumn + 2
  ) {
    return "일반 좌석과 온라인 좌석 사이에 최소 한 열의 빈 통로를 유지하세요.";
  }
  return null;
}

/** 일반 좌석 확장에 필요한 온라인 영역의 일괄 수평 이동만 예외로 허용한다. */
function changesProtectedSeatLayout(
  originalSeats,
  candidateSeats,
  protectedSeatIds,
) {
  const lastOnsiteColumn = candidateSeats.reduce(
    (last, seat) =>
      seat.id.startsWith("seat-") ? Math.max(last, seat.column) : last,
    -1,
  );
  const originalFirstOnlineColumn = originalSeats.reduce(
    (first, seat) =>
      seat.id.startsWith("online-") ? Math.min(first, seat.column) : first,
    Infinity,
  );
  const requiredOnlineOffset = Math.max(
    0,
    lastOnsiteColumn + 2 - originalFirstOnlineColumn,
  );
  const candidateById = new Map(candidateSeats.map((seat) => [seat.id, seat]));
  const onlineProtected = originalSeats.filter(
    (seat) => seat.id.startsWith("online-") && protectedSeatIds.has(seat.id),
  );
  // 보호 온라인 좌석이 이동했다면 모두 동일한 통로 확장 거리만큼 이동해야 한다.
  const onlineOffset = onlineProtected.some(
    (seat) => candidateById.get(seat.id)?.column !== seat.column,
  )
    ? requiredOnlineOffset
    : 0;
  return originalSeats.some((seat) => {
    if (!protectedSeatIds.has(seat.id)) return false;
    const candidate = candidateById.get(seat.id);
    const expectedColumn =
      seat.column + (seat.id.startsWith("online-") ? onlineOffset : 0);
    return (
      !candidate ||
      candidate.row !== seat.row ||
      candidate.column !== expectedColumn
    );
  });
}

function savedNumbers(layout) {
  const numbers = new Map();
  const used = { onsite: new Set(), online: new Set() };
  for (const seat of layout.seatPositions) {
    const area = seat.id.startsWith("online-") ? "online" : "onsite";
    if (
      !Number.isSafeInteger(seat.seatNumber) ||
      seat.seatNumber < 1 ||
      seat.seatNumber > (area === "online" ? MAX_ONLINE_SEATS : 10000) ||
      used[area].has(seat.seatNumber)
    )
      return null;
    numbers.set(seat.id, seat.seatNumber);
    used[area].add(seat.seatNumber);
  }
  return numbers;
}

export function createSeatLayoutStore(
  filePath,
  { reset = false, recoverMissing = false, onInvalid = () => {} } = {},
) {
  function persist(snapshot) {
    if (!filePath) return;
    writeAtomicJson(filePath, snapshot);
  }

  let layout = structuredClone(DEFAULT_LAYOUT);
  layout.seatPositions = assignSeatNumbers(layout.seatPositions);
  // 배치 초기화 또는 파일 유실은 이전 좌석 인증 범위와 구분한다.
  layout.generation = reset || recoverMissing ? randomUUID() : "initial";
  if (filePath && !reset) {
    try {
      const saved = JSON.parse(readFileSync(filePath, "utf8"));
      const error = validateLayout(saved, DEFAULT_LAYOUT.nextSeatId);
      if (
        error ||
        (saved.generation !== undefined &&
          (typeof saved.generation !== "string" ||
            !/^(?:initial|[a-f0-9-]{36})$/.test(saved.generation))) ||
        !Number.isSafeInteger(saved.revision) ||
        saved.revision < 0 ||
        !savedNumbers(saved)
      )
        throw new Error("Invalid saved layout");
      // 실행 ID는 새로 발급하되 배치, 고유 좌석 ID, 번호와 revision은 보존한다.
      layout = {
        generation: saved.generation ?? "initial",
        revision: saved.revision,
        gridRows: saved.gridRows,
        gridColumns: saved.gridColumns,
        nextSeatId: saved.nextSeatId,
        seatPositions: saved.seatPositions.map(
          ({ id, row, column, seatNumber }) => ({
            id,
            row,
            column,
            seatNumber,
          }),
        ),
      };
    } catch (error) {
      if (error.code !== "ENOENT") {
        // 손상된 배치를 덮어쓰기 전에 별도 백업으로 보존한다.
        copyFileSync(filePath, `${filePath}.invalid-${Date.now()}`);
        layout.generation = randomUUID();
        onInvalid(error);
      }
    }
  }
  persist(layout);

  function update(candidate, protectedSeatIds = new Set()) {
    if (candidate.revision !== layout.revision)
      return {
        status: 409,
        error:
          "다른 조교가 배치를 변경했습니다. 최신 배치에서 다시 편집하세요.",
      };
    const validationError = validateLayout(candidate, layout.nextSeatId);
    if (validationError) return { status: 400, error: validationError };
    const { gridRows, gridColumns, nextSeatId, seatPositions } = candidate;
    if (
      changesProtectedSeatLayout(
        layout.seatPositions,
        seatPositions,
        protectedSeatIds,
      )
    ) {
      return {
        status: 409,
        error:
          "접속 중이거나 재접속 대기 중인 좌석은 직접 이동하거나 삭제할 수 없습니다.",
      };
    }
    const originalById = new Map(
      layout.seatPositions.map((seat) => [seat.id, seat]),
    );
    const protectedNumbers = new Map();
    for (const seatId of protectedSeatIds) {
      const original = originalById.get(seatId);
      if (!original) {
        return {
          status: 409,
          error:
            "접속 중이거나 재접속 대기 중인 좌석은 이동하거나 삭제할 수 없습니다.",
        };
      }
      protectedNumbers.set(seatId, original.seatNumber);
    }
    if (
      seatPositions.some(
        (seat) =>
          !originalById.has(seat.id) &&
          Number(seat.id.split("-")[1]) < layout.nextSeatId,
      )
    ) {
      return { status: 400, error: "삭제된 좌석 ID를 재사용할 수 없습니다." };
    }
    // 클라이언트가 보내는 번호는 신뢰하지 않고 최신 보호 상태를 기준으로 다시 계산한다.
    const numberedSeats = assignSeatNumbers(seatPositions, protectedNumbers);
    const updated = {
      generation: layout.generation,
      revision: layout.revision + 1,
      gridRows,
      gridColumns,
      nextSeatId,
      seatPositions: numberedSeats,
    };
    persist(updated);
    layout = updated;
    rebuildSeatIndex();
    return { status: 200, layout };
  }

  let seatNumberById = new Map();
  let onsiteIdByNumber = new Map();
  let onlineIdByNumber = new Map();
  function rebuildSeatIndex() {
    seatNumberById = new Map();
    onsiteIdByNumber = new Map();
    onlineIdByNumber = new Map();
    for (const seat of layout.seatPositions) {
      seatNumberById.set(seat.id, seat.seatNumber);
      const index = seat.id.startsWith("online-")
        ? onlineIdByNumber
        : onsiteIdByNumber;
      index.set(seat.seatNumber, seat.id);
    }
  }
  rebuildSeatIndex();

  return {
    snapshot: () => layout,
    update,
    seatIdFor: (seatNumber, area = "onsite") =>
      (area === "online" ? onlineIdByNumber : onsiteIdByNumber).get(seatNumber),
    numberFor: (seatId) => seatNumberById.get(seatId) ?? null,
  };
}
