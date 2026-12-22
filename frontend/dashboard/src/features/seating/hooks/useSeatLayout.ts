import { dashboardMutation } from "../../../shared/dashboardEvents";
import { useRef, useState } from "react";
import {
  INITIAL_GRID_COLUMNS,
  INITIAL_GRID_ROWS,
  INITIAL_SEATS,
} from "../data/defaultSeatLayout";
import type {
  SeatLayoutSnapshot,
  SeatPosition,
  StudentStatus,
  SeatArea,
} from "../../../shared/types/dashboard";
import {
  compactVacatedSeatLines,
  getAreaExpansionPositions,
  planLineToggle,
  maintainOnlineAisle,
  hasOnlineAisle,
  getExpandedGridSize,
  getSeatGridView,
  numberSavedSeats,
  renumberSeatsForEdit,
  changesProtectedSeatLayout,
  planSeatMove,
  removeSeatLine,
  planLineInsertion,
  type GridPosition,
} from "../utils/seatLayout";

import { isSeatProtected } from "../utils/seatStatus";

interface Draft {
  gridRows: number;
  gridColumns: number;
  seatPositions: SeatPosition[];
}
const initialDraft: Draft = {
  gridRows: INITIAL_GRID_ROWS,
  gridColumns: INITIAL_GRID_COLUMNS,
  seatPositions: INITIAL_SEATS,
};
const HISTORY_LIMIT = 100;
const sameDraft = (first: Draft, second: Draft) => {
  if (
    first.gridRows !== second.gridRows ||
    first.gridColumns !== second.gridColumns ||
    first.seatPositions.length !== second.seatPositions.length
  )
    return false;
  const secondById = new Map(
    second.seatPositions.map((seat) => [seat.id, seat]),
  );
  return first.seatPositions.every((seat) => {
    const other = secondById.get(seat.id);
    return (
      other &&
      seat.row === other.row &&
      seat.column === other.column &&
      seat.seatNumber === other.seatNumber
    );
  });
};

export function useSeatLayout(
  sharedLayout: SeatLayoutSnapshot | null,
  isConnected: boolean,
  serverRunId: string | undefined,
  studentStatuses: Record<string, StudentStatus>,
  onLayoutSaved: (layout: SeatLayoutSnapshot) => void,
) {
  const sharedArea = sharedLayout;
  const [addSeatType, setAddSeatType] = useState<SeatArea>("onsite");
  const [draft, setDraft] = useState<Draft>(initialDraft);
  const [history, setHistory] = useState<{ past: Draft[]; future: Draft[] }>({
    past: [],
    future: [],
  });
  const [baseDraft, setBaseDraft] = useState<Draft>(initialDraft);
  const nextSeatId = useRef(61);
  const [baseRun, setBaseRun] = useState<string | undefined>(undefined);
  const [baseRevision, setBaseRevision] = useState(0);
  const [isEditing, setEditing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const savingRef = useRef(false);
  const [message, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [selectedSeatIds, setSelectedSeatIds] = useState<string[]>([]);
  const { gridRows, gridColumns, seatPositions } = isEditing
    ? draft
    : (sharedArea ?? initialDraft);
  const seats = numberSavedSeats(seatPositions);
  const protectedSeatIds = new Set(
    (sharedArea?.seatPositions ?? [])
      .filter((seat) => isSeatProtected(studentStatuses[seat.id]))
      .map((seat) => seat.id),
  );
  const protectedNumbers = new Map(
    (sharedArea?.seatPositions ?? [])
      .filter((seat) => protectedSeatIds.has(seat.id))
      .flatMap((seat) =>
        seat.seatNumber === undefined
          ? []
          : [[seat.id, seat.seatNumber] as const],
      ),
  );
  const monitoringDraft = isEditing ? baseDraft : (sharedArea ?? initialDraft);
  const monitoringGridView = getSeatGridView(
    monitoringDraft.seatPositions,
    monitoringDraft.gridRows,
    monitoringDraft.gridColumns,
    false,
  );
  const canEdit = isConnected && sharedArea !== null && Boolean(serverRunId);
  const canChange =
    isEditing &&
    canEdit &&
    !isSaving &&
    baseRun === serverRunId &&
    baseRevision === sharedArea?.revision;
  const isDirty = isEditing && !sameDraft(draft, baseDraft);
  const selectedSeatId =
    selectedSeatIds.length === 1 ? selectedSeatIds[0] : null;
  const isProtected = (id: string) => isSeatProtected(studentStatuses[id]);
  function setMessage(value: string) {
    setStatusMessage(value);
    setErrorMessage("");
  }
  function fail(value: string) {
    setErrorMessage(value);
    setStatusMessage("");
  }
  function setSelectedSeatId(id: string | null) {
    setSelectedSeatIds(id ? [id] : []);
  }
  function createSeat(
    row: number,
    column: number,
    seatType: SeatArea = addSeatType,
  ): SeatPosition {
    return {
      id: `${seatType === "online" ? "online" : "seat"}-${nextSeatId.current++}`,
      row,
      column,
    };
  }
  function normalizeCandidate(candidate: Draft): Draft | null {
    // 보호 좌석 삭제·직접 이동은 금지하되 일반 좌석 확장에 따른 온라인 영역 이동은 허용한다.
    if (
      changesProtectedSeatLayout(
        sharedArea?.seatPositions ?? [],
        candidate.seatPositions,
        protectedSeatIds,
      )
    ) {
      fail("접속 또는 재접속 대기 중인 좌석은 이동하거나 삭제할 수 없습니다.");
      return null;
    }
    if (!hasOnlineAisle(candidate.seatPositions)) {
      fail("일반·온라인 좌석 사이에 최소 한 열의 빈 통로를 유지하세요.");
      return null;
    }
    const occupiedPositions = new Set(
      candidate.seatPositions.map((seat) => `${seat.row}:${seat.column}`),
    );
    if (occupiedPositions.size !== candidate.seatPositions.length) {
      fail("이미 좌석이 있는 위치에는 추가할 수 없습니다.");
      return null;
    }
    return {
      ...candidate,
      seatPositions: renumberSeatsForEdit(
        candidate.seatPositions,
        protectedNumbers,
      ),
    };
  }
  function commit(candidate: Draft, selection: string[], notice = "") {
    if (!canChange) return;
    // 온라인 영역의 상대 배치를 유지하며 통로를 확보한 뒤 번호를 재할당한다.
    candidate = maintainOnlineAisle(
      candidate.seatPositions,
      candidate.gridRows,
      candidate.gridColumns,
      protectedSeatIds,
      sharedArea?.seatPositions,
    );
    if (candidate.gridRows * candidate.gridColumns > 10000)
      return fail("배치 크기 한도(10,000칸)를 초과했습니다.");
    if (
      candidate.seatPositions.filter((seat) => seat.id.startsWith("online-"))
        .length > 100
    )
      return fail("온라인 좌석은 최대 100석까지 배치할 수 있습니다.");
    const normalized = normalizeCandidate(candidate);
    if (!normalized || sameDraft(draft, normalized)) return;
    setHistory({
      past: [...history.past, draft].slice(-HISTORY_LIMIT),
      future: [],
    });
    setDraft(normalized);
    setSelectedSeatIds(selection);
    setMessage(notice);
  }
  function restoreHistory(candidate: Draft): Draft | null {
    // 편집을 시작한 배치로 되돌아갈 때는 최초 번호까지 정확하게 복원한다.
    if (sameDraft(candidate, baseDraft)) return baseDraft;
    return normalizeCandidate(candidate);
  }
  function undo() {
    const previous = history.past.at(-1);
    if (!canChange || !previous) return;
    const restored = restoreHistory(previous);
    if (!restored) return;
    setHistory({
      past: history.past.slice(0, -1),
      future: [draft, ...history.future],
    });
    setDraft(restored);
    setSelectedSeatIds([]);
    setMessage("");
  }
  function redo() {
    const next = history.future[0];
    if (!canChange || !next) return;
    const restored = restoreHistory(next);
    if (!restored) return;
    setHistory({
      past: [...history.past, draft].slice(-HISTORY_LIMIT),
      future: history.future.slice(1),
    });
    setDraft(restored);
    setSelectedSeatIds([]);
    setMessage("");
  }
  async function setIsEditing(editing: boolean) {
    if (!canEdit || !sharedArea || savingRef.current) return;
    if (editing) {
      const startingDraft = {
        gridRows: sharedArea.gridRows,
        gridColumns: sharedArea.gridColumns,
        seatPositions: sharedArea.seatPositions,
      };
      setAddSeatType("onsite");
      setBaseDraft(startingDraft);
      setDraft(startingDraft);
      nextSeatId.current = sharedArea.nextSeatId;
      setBaseRun(serverRunId);
      setBaseRevision(sharedArea.revision);
      setHistory({ past: [], future: [] });
      setSelectedSeatIds([]);
      setMessage("");
      setEditing(true);
      return;
    }
    if (baseRun !== serverRunId || baseRevision !== sharedArea.revision)
      return fail(
        "서버 또는 다른 조교가 배치를 변경했습니다. 편집 취소 후 다시 편집하세요.",
      );
    if (!isDirty) return;
    const normalized = normalizeCandidate(draft);
    if (!normalized) return;
    // 편집 중 연결 상태가 바뀌었으면 최신 번호를 표시한 뒤 다시 저장하도록 한다.
    if (!sameDraft(draft, normalized)) {
      setDraft(normalized);
      return fail(
        "접속 상태 변경으로 좌석 번호가 갱신되었습니다. 배치를 확인하고 다시 저장하세요.",
      );
    }
    savingRef.current = true;
    setIsSaving(true);
    setMessage("");
    try {
      const response = await dashboardMutation<SeatLayoutSnapshot>(
        "seat-layout",
        {
          ...draft,
          runId: baseRun,
          revision: baseRevision,
          nextSeatId: nextSeatId.current,
        },
      );
      if (response.status < 200 || response.status >= 300)
        throw new Error(response.data.error || "배치를 저장하지 못했습니다.");
      onLayoutSaved(response.data);
      setEditing(false);
      setSelectedSeatIds([]);
      setMessage("좌석 배치를 저장했습니다.");
    } catch (error) {
      fail(error instanceof Error ? error.message : "배치 저장 실패");
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  }
  function cancelEditing() {
    if (
      isSaving ||
      (isDirty && !window.confirm("저장하지 않은 변경사항을 취소하시겠습니까?"))
    )
      return;
    setEditing(false);
    setSelectedSeatIds([]);
    setMessage("");
  }
  function addSeatsAt(positions: GridPosition[]) {
    if (!canChange) return;
    const occupied = new Set(
      seatPositions.map((seat) => `${seat.row}:${seat.column}`),
    );
    const newPositions = positions.filter(({ row, column }) => {
      const key = `${row}:${column}`;
      if (
        !Number.isInteger(row) ||
        !Number.isInteger(column) ||
        row < 0 ||
        row >= gridRows ||
        column < 0 ||
        column >= gridColumns ||
        occupied.has(key)
      )
        return false;
      occupied.add(key);
      return true;
    });
    if (!newPositions.length) return;
    const size = getExpandedGridSize(newPositions, gridRows, gridColumns);
    const addedSeats = newPositions.map(({ row, column }) =>
      createSeat(row, column),
    );
    commit({ ...size, seatPositions: [...seatPositions, ...addedSeats] }, []);
  }
  function addSeatAt(row: number, column: number) {
    addSeatsAt([{ row, column }]);
  }
  function expandArea(axis: "row" | "column") {
    if (!canChange) return;
    const positions = getAreaExpansionPositions(
      seatPositions,
      addSeatType,
      axis,
    );
    const addedSeats = positions.map(({ row, column }) =>
      createSeat(row, column, addSeatType),
    );
    const candidate = {
      gridRows,
      gridColumns,
      seatPositions: [...seatPositions, ...addedSeats],
    };
    commit(
      candidate,
      addedSeats.map((seat) => seat.id),
    );
  }
  function toggleLine(axis: "row" | "column", index: number) {
    if (!canChange) return;
    if (index === (axis === "row" ? gridRows : gridColumns) - 1)
      return expandArea(axis);
    const plan = planLineToggle(
      seatPositions,
      addSeatType,
      axis,
      index,
      gridRows,
      gridColumns,
      protectedSeatIds,
    );
    if (!plan) return;
    if (plan.action === "fill") addSeatsAt(plan.positions);
    else removeSeats(plan.seatIds);
  }
  function insertLine(axis: "row" | "column", index: number) {
    if (!canChange) return;
    const plan = planLineInsertion(
      seatPositions,
      axis,
      index,
      gridRows,
      gridColumns,
    );
    if (!plan) return;
    const referenceIndex = index > 0 ? index - 1 : index;
    const referenceSeats = seatPositions.filter(
      (seat) => seat[axis] === referenceIndex,
    );
    const added = referenceSeats.map((seat) =>
      createSeat(
        axis === "row" ? index : seat.row,
        axis === "column" ? index : seat.column,
        seat.id.startsWith("online-") ? "online" : "onsite",
      ),
    );
    commit(
      {
        gridRows: plan.gridRows,
        gridColumns: plan.gridColumns,
        seatPositions: [...plan.seatPositions, ...added],
      },
      added.map((seat) => seat.id),
    );
  }
  function removeLine(axis: "row" | "column", index: number) {
    const plan = removeSeatLine(
      seatPositions,
      axis,
      index,
      gridRows,
      gridColumns,
    );
    if (!canChange || !plan) return;
    // 행·열을 축소하면 보호 좌석이 이동하는 경우 미접속 좌석만 비운다.
    if (plan.removedIds.length > 0) return removeSeats(plan.removedIds);
    commit(
      {
        gridRows: plan.gridRows,
        gridColumns: plan.gridColumns,
        seatPositions: plan.seatPositions,
      },
      [],
    );
  }
  function removeSeats(ids: string[]) {
    if (!canChange) return;
    const targets = new Set(ids);
    const remaining = seatPositions.filter(
      (seat) => !targets.has(seat.id) || isProtected(seat.id),
    );
    const blocked = seatPositions.filter(
      (seat) => targets.has(seat.id) && isProtected(seat.id),
    ).length;
    if (remaining.length === seatPositions.length) {
      if (blocked)
        fail("접속 또는 재접속 대기 중인 좌석은 삭제할 수 없습니다.");
      return;
    }
    // 보호 좌석의 앞쪽에 생긴 빈 행·열은 남기고 나머지 축소만 수행한다.
    const compacted = compactVacatedSeatLines(
      seatPositions,
      remaining,
      gridRows,
      gridColumns,
      protectedSeatIds,
    );
    commit(compacted, [], blocked ? `접속·재접속 대기 ${blocked}석 보호` : "");
  }
  function moveSeat(
    seatId: string,
    row: number,
    column: number,
    movingIds: string[],
  ) {
    if (!canChange) return;
    const plan = planSeatMove(
      seatPositions,
      seatId,
      movingIds,
      { row, column },
      gridRows,
      gridColumns,
      protectedSeatIds,
    );
    if (!plan || plan.isUnchanged) return;
    if (plan.error) return fail(plan.error);
    commit(
      {
        ...getExpandedGridSize(plan.destinations, gridRows, gridColumns),
        seatPositions: plan.updatedSeats,
      },
      plan.movingSeatIds,
    );
  }
  return {
    protectedSeatIds,
    addSeatType,
    setAddSeatType,
    seats,
    gridRows,
    gridColumns,
    monitoringGridView,
    isEditing,
    setIsEditing,
    cancelEditing,
    isSaving,
    canEdit,
    canChange,
    isDirty,
    selectedSeatId,
    setSelectedSeatId,
    selectedSeatIds,
    setSelectedSeatIds,
    addRow: () => expandArea("row"),
    addColumn: () => expandArea("column"),
    insertLine,
    removeLine,
    addSeatAt,
    addSeatsAt,
    toggleLine,
    removeSeat: (id: string) => removeSeats([id]),
    removeSelectedSeats: () => removeSeats(selectedSeatIds),
    removeAllSeats: () => removeSeats(seats.map((seat) => seat.id)),
    moveSeat,
    undo,
    redo,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    message,
    errorMessage,
  };
}
