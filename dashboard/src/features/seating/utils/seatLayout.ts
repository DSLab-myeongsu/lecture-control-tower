import type {
  Seat,
  SeatArea,
  SeatPosition,
} from "../../../shared/types/dashboard";
import {
  ZERO_ONLINE_NUMBER,
  formatOnlineCode,
  isEmptyOnlineNumber,
} from "../../../../../shared/seat-number.mjs";

const byPosition = (first: SeatPosition, second: SeatPosition) =>
  first.row - second.row || first.column - second.column;

// 온라인 좌석은 수강생이 입력한 4자리로 표시하고, 접속 전에는 빈 좌석으로 표시한다.
const onlineLabel = (seatNumber: number) =>
  isEmptyOnlineNumber(seatNumber)
    ? `온라인 빈 좌석 ${seatNumber - ZERO_ONLINE_NUMBER}`
    : `온라인 ${formatOnlineCode(seatNumber)}`;

export function numberSeats(
  seatPositions: readonly SeatPosition[],
  reservedNumbers: ReadonlyMap<string, number> = new Map(),
): Seat[] {
  const ordered = [...seatPositions].sort(byPosition);
  const usedNumbers = { onsite: new Set<number>(), online: new Set<number>() };
  const nextNumbers = { onsite: 1, online: ZERO_ONLINE_NUMBER + 1 };
  const areaFor = (id: string) =>
    id.startsWith("online-") ? "online" : "onsite";
  for (const seat of ordered) {
    const reserved = reservedNumbers.get(seat.id);
    if (reserved !== undefined) usedNumbers[areaFor(seat.id)].add(reserved);
  }
  return ordered.map((seat) => {
    const area = areaFor(seat.id);
    let seatNumber = reservedNumbers.get(seat.id);
    if (seatNumber === undefined) {
      while (usedNumbers[area].has(nextNumbers[area])) nextNumbers[area]++;
      seatNumber = nextNumbers[area]++;
    }
    return {
      ...seat,
      seatNumber,
      label:
        area === "online"
          ? onlineLabel(seatNumber)
          : `${String(seatNumber).padStart(2, "0")}번`,
    };
  });
}

/**
 * 현장 좌석은 가능한 경우 행 우선 번호순을 유지하고, 충돌하면 예약 번호를 건너뛰어 배정한다.
 * 온라인 좌석은 수강생이 입력한 번호를 유지하고 나머지는 빈 좌석 번호로 채운다.
 */
export function renumberSeatsForEdit(
  seats: readonly SeatPosition[],
  protectedNumbers: ReadonlyMap<string, number>,
): SeatPosition[] {
  const assignedNumbers = new Map<string, number>();
  let emptyNumber = ZERO_ONLINE_NUMBER;
  for (const seat of seats
    .filter((seat) => seat.id.startsWith("online-"))
    .sort(byPosition)) {
    const code = protectedNumbers.get(seat.id) ?? seat.seatNumber;
    assignedNumbers.set(
      seat.id,
      code === undefined || isEmptyOnlineNumber(code) ? ++emptyNumber : code,
    );
  }
  const orderedSeats = seats
    .filter((seat) => seat.id.startsWith("seat-"))
    .sort(
      (first, second) => first.row - second.row || first.column - second.column,
    );
  const maxNumber = 10000;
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
  return seats.map(({ id, row, column }) => ({
    id,
    row,
    column,
    seatNumber: assignedNumbers.get(id),
  }));
}

/** 직접 이동 및 교환은 보호 좌석의 절대 좌표를 기준으로 검사한다. */
export function changesProtectedSeatPosition(
  originalSeats: readonly SeatPosition[],
  candidateSeats: readonly SeatPosition[],
  protectedSeatIds: ReadonlySet<string>,
): boolean {
  const candidateById = new Map(candidateSeats.map((seat) => [seat.id, seat]));
  return originalSeats.some((seat) => {
    if (!protectedSeatIds.has(seat.id)) return false;
    const candidate = candidateById.get(seat.id);
    return (
      !candidate ||
      candidate.row !== seat.row ||
      candidate.column !== seat.column
    );
  });
}

/** 일반 좌석 확장에 필요한 온라인 영역의 일괄 수평 이동만 예외로 허용한다. */
export function changesProtectedSeatLayout(
  originalSeats: readonly SeatPosition[],
  candidateSeats: readonly SeatPosition[],
  protectedSeatIds: ReadonlySet<string>,
): boolean {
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

export function numberSavedSeats(
  seatPositions: readonly SeatPosition[],
): Seat[] {
  const savedNumbers = new Map<string, number>();
  for (const seat of seatPositions) {
    if (seat.seatNumber !== undefined)
      savedNumbers.set(seat.id, seat.seatNumber);
  }
  return numberSeats(seatPositions, savedNumbers);
}

/** 일반 좌석 확장 시 온라인 영역 전체를 같은 거리만큼 밀어 통로를 확보한다. */
export function maintainOnlineAisle(
  seats: readonly SeatPosition[],
  gridRows: number,
  gridColumns: number,
  protectedSeatIds: ReadonlySet<string> = new Set(),
  originalSeats: readonly SeatPosition[] = seats,
) {
  let lastOnsiteColumn = -1;
  let firstOnlineColumn = Infinity;
  for (const seat of seats) {
    if (seat.id.startsWith("online-"))
      firstOnlineColumn = Math.min(firstOnlineColumn, seat.column);
    else lastOnsiteColumn = Math.max(lastOnsiteColumn, seat.column);
  }
  const originalById = new Map(originalSeats.map((seat) => [seat.id, seat]));
  const protectedOnlineSeats = seats.filter(
    (seat) => seat.id.startsWith("online-") && protectedSeatIds.has(seat.id),
  );
  // 기존의 넓은 통로는 유지하되 편집 중 확장을 취소하면 그만큼만 되돌릴 수 있다.
  const alreadyShifted = protectedOnlineSeats.reduce(
    (offset, seat) =>
      Math.min(
        offset,
        seat.column - (originalById.get(seat.id)?.column ?? seat.column),
      ),
    Infinity,
  );
  const aisleOffset =
    lastOnsiteColumn < 0 || !Number.isFinite(firstOnlineColumn)
      ? 0
      : lastOnsiteColumn + 2 - firstOnlineColumn;
  const offset =
    protectedOnlineSeats.length && aisleOffset < 0
      ? Math.max(aisleOffset, -Math.max(0, alreadyShifted))
      : aisleOffset;
  const seatPositions = seats.map((seat) =>
    offset !== 0 && seat.id.startsWith("online-")
      ? { ...seat, column: seat.column + offset }
      : seat,
  );
  const adjustedColumns = Math.max(2, gridColumns + Math.min(0, offset));
  return {
    ...getExpandedGridSize(seatPositions, gridRows, adjustedColumns),
    seatPositions,
  };
}

/** 두 유형이 존재할 때 최소 한 열의 빈 통로를 확보한다. */
export function hasOnlineAisle(seats: readonly SeatPosition[]): boolean {
  let lastOnsiteColumn = -1;
  let firstOnlineColumn = Infinity;
  for (const seat of seats) {
    if (seat.id.startsWith("online-"))
      firstOnlineColumn = Math.min(firstOnlineColumn, seat.column);
    else lastOnsiteColumn = Math.max(lastOnsiteColumn, seat.column);
  }
  return lastOnsiteColumn < 0 || firstOnlineColumn >= lastOnsiteColumn + 2;
}

export function groupSeatsForLookup(seats: readonly Seat[]) {
  return {
    onsite: seats
      .filter((seat) => !seat.id.startsWith("online-"))
      .sort((first, second) => first.seatNumber - second.seatNumber),
    online: seats
      .filter((seat) => seat.id.startsWith("online-"))
      .sort((first, second) => first.seatNumber - second.seatNumber),
  };
}

export function getSeatGridView(
  seats: readonly SeatPosition[],
  gridRows: number,
  gridColumns: number,
  isEditing: boolean,
) {
  if (isEditing || seats.length === 0) {
    return { firstColumn: 0, columnCount: gridColumns, rowCount: gridRows };
  }

  let firstOccupiedColumn = gridColumns;
  let lastOccupiedColumn = -1;
  let lastOccupiedRow = -1;

  for (const seat of seats) {
    firstOccupiedColumn = Math.min(firstOccupiedColumn, seat.column);
    lastOccupiedColumn = Math.max(lastOccupiedColumn, seat.column);
    lastOccupiedRow = Math.max(lastOccupiedRow, seat.row);
  }

  return {
    firstColumn: firstOccupiedColumn,
    columnCount: lastOccupiedColumn - firstOccupiedColumn + 1,
    rowCount: lastOccupiedRow + 1,
  };
}

export interface GridPosition {
  row: number;
  column: number;
}

export function getExpandedGridSize(
  seats: readonly GridPosition[],
  gridRows: number,
  gridColumns: number,
) {
  return seats.reduce(
    (size, { row, column }) => ({
      gridRows: Math.max(size.gridRows, row + 2),
      gridColumns: Math.max(size.gridColumns, column + 2),
    }),
    { gridRows, gridColumns },
  );
}

/** 선택한 좌석 유형의 실제 배치 끝에만 행·열을 추가한다. */
export function getAreaExpansionPositions(
  seats: readonly SeatPosition[],
  area: SeatArea,
  axis: "row" | "column",
): GridPosition[] {
  const areaSeats = seats.filter(
    (seat) => seat.id.startsWith("online-") === (area === "online"),
  );
  // 해당 유형을 모두 삭제한 경우 기본 크기의 한 줄부터 다시 배치한다.
  if (areaSeats.length === 0) {
    const lastOnsiteColumn = seats.reduce(
      (last, seat) =>
        seat.id.startsWith("online-") ? last : Math.max(last, seat.column),
      -1,
    );
    const firstColumn =
      area === "online"
        ? lastOnsiteColumn < 0
          ? 11
          : lastOnsiteColumn + 2
        : 0;
    const defaultRows = 6;
    const defaultColumns = area === "online" ? 2 : 10;
    return Array.from(
      { length: axis === "row" ? defaultColumns : defaultRows },
      (_, offset) => ({
        row: axis === "row" ? 0 : offset,
        column: axis === "row" ? firstColumn + offset : firstColumn,
      }),
    );
  }
  let firstRow = Infinity,
    lastRow = -1,
    firstColumn = Infinity,
    lastColumn = -1;
  for (const seat of areaSeats) {
    firstRow = Math.min(firstRow, seat.row);
    lastRow = Math.max(lastRow, seat.row);
    firstColumn = Math.min(firstColumn, seat.column);
    lastColumn = Math.max(lastColumn, seat.column);
  }
  return axis === "row"
    ? Array.from({ length: lastColumn - firstColumn + 1 }, (_, offset) => ({
        row: lastRow + 1,
        column: firstColumn + offset,
      }))
    : Array.from({ length: lastRow - firstRow + 1 }, (_, offset) => ({
        row: firstRow + offset,
        column: lastColumn + 1,
      }));
}

/** 번호 클릭은 선택 유형만 비우거나 채우며, 마지막 확장용 줄은 + 버튼에서 별도로 처리한다. */
export function planLineToggle(
  seats: readonly SeatPosition[],
  area: SeatArea,
  axis: "row" | "column",
  index: number,
  gridRows: number,
  gridColumns: number,
  protectedSeatIds: ReadonlySet<string> = new Set(),
) {
  const lineCount = axis === "row" ? gridRows : gridColumns;
  if (!Number.isInteger(index) || index < 0 || index >= lineCount - 1)
    return null;
  const isSelectedArea = (seat: SeatPosition) =>
    seat.id.startsWith("online-") === (area === "online");
  const lineSeats = seats.filter(
    (seat) => isSelectedArea(seat) && seat[axis] === index,
  );
  // 통로 또는 다른 유형의 빈 칸 때문에 삭제 대신 추가되는 문제를 방지한다.
  const removableSeats = lineSeats.filter(
    (seat) => !protectedSeatIds.has(seat.id),
  );
  if (removableSeats.length > 0)
    return {
      action: "clear" as const,
      seatIds: removableSeats.map((seat) => seat.id),
    };

  const occupied = new Set(seats.map((seat) => `${seat.row}:${seat.column}`));
  const otherAreaSeats = seats.filter((seat) => !isSelectedArea(seat));
  const firstOnlineColumn = otherAreaSeats.reduce(
    (first, seat) => Math.min(first, seat.column),
    Infinity,
  );
  const lastOnsiteColumn = otherAreaSeats.reduce(
    (last, seat) => Math.max(last, seat.column),
    -Infinity,
  );
  // 통로 열 클릭은 선택한 유형의 열 추가로 처리하고, 이후 새 통로를 확보한다.
  const positions = getAreaExpansionPositions(seats, area, axis)
    .map((position) => ({ ...position, [axis]: index }))
    .filter(
      ({ row, column }) =>
        row >= 0 &&
        row < gridRows - 1 &&
        column >= 0 &&
        column < gridColumns - 1 &&
        !occupied.has(`${row}:${column}`) &&
        (area === "online"
          ? column >= lastOnsiteColumn + (axis === "column" ? 1 : 2)
          : column <= firstOnlineColumn - (axis === "column" ? 1 : 2)),
    );
  return positions.length > 0 ? { action: "fill" as const, positions } : null;
}

/** 삭제로 새롭게 비워진 행·열만 제거하고 기존 통로와 확장용 줄은 유지한다. */
export function compactVacatedSeatLines(
  previousSeats: readonly SeatPosition[],
  remainingSeats: readonly SeatPosition[],
  gridRows: number,
  gridColumns: number,
  protectedSeatIds: ReadonlySet<string> = new Set(),
) {
  function compactAxis(axis: "row" | "column", lineCount: number) {
    const occupiedLines = new Set(remainingSeats.map((seat) => seat[axis]));
    const lastProtectedIndex = remainingSeats.reduce(
      (lastIndex, seat) =>
        protectedSeatIds.has(seat.id)
          ? Math.max(lastIndex, seat[axis])
          : lastIndex,
      -1,
    );
    const vacatedLines = [...new Set(previousSeats.map((seat) => seat[axis]))]
      .filter(
        (index) =>
          index > lastProtectedIndex &&
          index < lineCount - 1 &&
          !occupiedLines.has(index),
      )
      .sort((first, second) => first - second)
      .slice(0, lineCount - 2);
    const removedLines = new Set(vacatedLines);
    const shiftedIndices = new Map<number, number>();
    let removedCount = 0;
    for (let index = 0; index < lineCount; index++) {
      if (removedLines.has(index)) removedCount++;
      else shiftedIndices.set(index, index - removedCount);
    }
    return { lineCount: lineCount - removedCount, shiftedIndices };
  }

  const rows = compactAxis("row", gridRows);
  const columns = compactAxis("column", gridColumns);
  return {
    gridRows: rows.lineCount,
    gridColumns: columns.lineCount,
    seatPositions: remainingSeats.map((seat) => ({
      ...seat,
      row: rows.shiftedIndices.get(seat.row) ?? seat.row,
      column: columns.shiftedIndices.get(seat.column) ?? seat.column,
    })),
  };
}

export function removeSeatLine(
  seats: readonly SeatPosition[],
  axis: "row" | "column",
  lineIndex: number,
  gridRows: number,
  gridColumns: number,
) {
  const lineCount = axis === "row" ? gridRows : gridColumns;
  if (
    lineCount <= 2 ||
    !Number.isInteger(lineIndex) ||
    lineIndex < 0 ||
    lineIndex >= lineCount - 1
  )
    return null;
  return {
    gridRows: gridRows - (axis === "row" ? 1 : 0),
    gridColumns: gridColumns - (axis === "column" ? 1 : 0),
    removedIds: seats
      .filter((seat) => seat[axis] === lineIndex)
      .map((seat) => seat.id),
    seatPositions: seats
      .filter((seat) => seat[axis] !== lineIndex)
      .map((seat) => ({
        ...seat,
        [axis]: seat[axis] > lineIndex ? seat[axis] - 1 : seat[axis],
      })),
  };
}

export function planSeatMove(
  seats: readonly SeatPosition[],
  draggedSeatId: string,
  selectedSeatIds: readonly string[],
  target: GridPosition,
  gridRows: number,
  gridColumns: number,
  protectedSeatIds: ReadonlySet<string> = new Set(),
) {
  const draggedSeat = seats.find((seat) => seat.id === draggedSeatId);
  if (!draggedSeat) return null;

  const movingIds = new Set(
    selectedSeatIds.includes(draggedSeatId) &&
      !protectedSeatIds.has(draggedSeatId)
      ? selectedSeatIds.filter((id) => !protectedSeatIds.has(id))
      : [draggedSeatId],
  );
  const movingSeats = seats.filter((seat) => movingIds.has(seat.id));
  const rowOffset = target.row - draggedSeat.row;
  const columnOffset = target.column - draggedSeat.column;
  const destinations = movingSeats.map((seat) => ({
    ...seat,
    row: seat.row + rowOffset,
    column: seat.column + columnOffset,
  }));
  const occupiedPositions = new Map(
    seats
      .filter((seat) => !movingIds.has(seat.id))
      .map((seat) => [`${seat.row}-${seat.column}`, seat]),
  );
  const isOutOfBounds = destinations.some(
    ({ row, column }) =>
      !Number.isInteger(row) ||
      !Number.isInteger(column) ||
      row < 0 ||
      row >= gridRows ||
      column < 0 ||
      column >= gridColumns,
  );
  const conflictingSeats = destinations.flatMap(({ row, column }) => {
    const occupiedSeat = occupiedPositions.get(`${row}-${column}`);
    return occupiedSeat ? [occupiedSeat] : [];
  });
  let error = isOutOfBounds
    ? "좌석 배치 범위를 벗어나 이동할 수 없습니다."
    : null;

  const updatedPositions = new Map(destinations.map((seat) => [seat.id, seat]));
  const destinationKeys = new Set(
    destinations.map(({ row, column }) => `${row}-${column}`),
  );

  if (!error) {
    for (const conflictingSeat of conflictingSeats) {
      let { row, column } = conflictingSeat;
      while (destinationKeys.has(`${row}-${column}`)) {
        row -= rowOffset;
        column -= columnOffset;
      }
      updatedPositions.set(conflictingSeat.id, {
        ...conflictingSeat,
        row,
        column,
      });
    }
  }

  const updatedSeats = seats.map(
    (seat) => updatedPositions.get(seat.id) ?? seat,
  );
  if (
    !error &&
    changesProtectedSeatPosition(seats, updatedSeats, protectedSeatIds)
  ) {
    error = "접속 또는 재접속 대기 중인 좌석은 이동하거나 교환할 수 없습니다.";
  }

  return {
    movingSeatIds: movingSeats.map((seat) => seat.id),
    destinations,
    error,
    isUnchanged: rowOffset === 0 && columnOffset === 0,
    isSwap: !error && conflictingSeats.length > 0,
    updatedSeats,
  };
}

export function planLineInsertion(
  seats: readonly SeatPosition[],
  axis: "row" | "column",
  index: number,
  gridRows: number,
  gridColumns: number,
) {
  const count = axis === "row" ? gridRows : gridColumns;
  if (!Number.isInteger(index) || index < 0 || index >= count) return null;
  const addedPositions = Array.from(
    { length: (axis === "row" ? gridColumns : gridRows) - 1 },
    (_, offset) =>
      axis === "row"
        ? { row: index, column: offset }
        : { row: offset, column: index },
  );
  return {
    gridRows: gridRows + Number(axis === "row"),
    gridColumns: gridColumns + Number(axis === "column"),
    addedPositions,
    seatPositions: seats.map((seat) => ({
      ...seat,
      [axis]: seat[axis] >= index ? seat[axis] + 1 : seat[axis],
    })),
  };
}

/** 초기 배치의 온라인 좌석은 일반 좌석 오른쪽에 통로 한 열을 두고 배치한다. */
export function getOnlineSeatPositions(
  rows: number,
  columns: number,
  onlineCount: number,
): GridPosition[] {
  return Array.from({ length: onlineCount }, (_, index) => ({
    row: index % rows,
    column: columns + 1 + Math.floor(index / rows),
  })).sort(
    (first, second) => first.row - second.row || first.column - second.column,
  );
}
