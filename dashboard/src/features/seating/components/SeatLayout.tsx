import { useState } from "react";
import {
  Check,
  Maximize,
  Minus,
  Pencil,
  Plus,
  Trash2,
  Undo2,
  Redo2,
  Lock,
  X,
  Monitor,
  Globe,
} from "lucide-react";
import type { useSeatLayout } from "../hooks/useSeatLayout";
import { useSeatSelection } from "../hooks/useSeatSelection";
import { useSeatZoom } from "../hooks/useSeatZoom";
import type {
  HelpRequest,
  SeatArea,
  StudentStatus,
} from "../../../shared/types/dashboard";
import { getSeatGridView, groupSeatsForLookup } from "../utils/seatLayout";
import { getSeatHelpStatuses, isSeatProtected } from "../utils/seatStatus";
import SeatCard from "./SeatCard";

const SEAT_WIDTH = 76,
  SEAT_HEIGHT = 72,
  SEAT_GAP = 8,
  CANVAS_PADDING = 10,
  HEADER_SIZE = 36;
// 좌석 상태 범례의 색상과 이름
const SEAT_LEGEND = [
  ["normal", "접속 중"],
  ["help", "조교 호출"],
  ["in_progress", "지원 중"],
  ["error", "오류 발생"],
  ["recovering", "재접속 대기"],
  ["offline", "미접속"],
  ["unknown", "확인 불가"],
];
interface SeatLayoutProps {
  layout: ReturnType<typeof useSeatLayout>;
  selectedMonitoringSeatId: string | null;
  onSelectMonitoringSeat: (id: string) => void;
  studentStatuses: Record<string, StudentStatus>;
  helpRequests: HelpRequest[];
  statusKnown: boolean;
}

export default function SeatLayout({
  layout,
  selectedMonitoringSeatId,
  onSelectMonitoringSeat,
  studentStatuses,
  helpRequests,
  statusKnown,
}: SeatLayoutProps) {
  const {
    seats,
    gridRows,
    gridColumns,
    isEditing,
    isSaving,
    canEdit,
    canChange,
    isDirty,
    selectedSeatIds,
    setSelectedSeatIds,
    message,
    errorMessage,
  } = layout;
  const [line, setLine] = useState<{
    axis: "row" | "column";
    index: number;
  } | null>(null);
  const { firstColumn, columnCount, rowCount } = getSeatGridView(
    seats,
    gridRows,
    gridColumns,
    isEditing,
  );
  const areaTitle = "좌석 배치";
  const addAreaLabel = layout.addSeatType === "online" ? "온라인" : "현장";
  const onlineCount = seats.filter((seat) =>
    seat.id.startsWith("online-"),
  ).length;
  const gridWidth = columnCount * SEAT_WIDTH + (columnCount - 1) * SEAT_GAP;
  const gridHeight = rowCount * SEAT_HEIGHT + (rowCount - 1) * SEAT_GAP;
  const headerSize = isEditing ? HEADER_SIZE : 0;
  const seatLookupGroups = groupSeatsForLookup(seats);
  const {
    roomRef,
    seatViewportRef,
    zoom,
    zoomIn,
    zoomOut,
    resetZoom,
    fitToView,
    isFitToView,
    canZoomIn,
    canZoomOut,
  } = useSeatZoom(
    gridWidth + headerSize,
    gridHeight + headerSize,
    CANVAS_PADDING,
    isEditing,
  );
  const {
    gridRef,
    rectangle,
    previewSeatIds,
    draggedSeatIds,
    dropPositions,
    swapPositions,
    isPanning,
    isDropInvalid,
    resetGesture,
    ...selectionHandlers
  } = useSeatSelection({
    enabled: canChange,
    seatViewportRef,
    seats,
    selectedSeatIds,
    protectedSeatIds: layout.protectedSeatIds,
    gridRows,
    gridColumns,
    gridWidth,
    gridHeight,
    seatWidth: SEAT_WIDTH,
    seatHeight: SEAT_HEIGHT,
    seatGap: SEAT_GAP,
    onSelect: setSelectedSeatIds,
    onRemove: (id) => {
      setLine(null);
      layout.removeSeat(id);
    },
    onAdd: layout.addSeatAt,
    onMove: layout.moveSeat,
  });
  const selected = new Set(
    isEditing
      ? (previewSeatIds ?? selectedSeatIds)
      : selectedMonitoringSeatId
        ? [selectedMonitoringSeatId]
        : [],
  );
  const dragged = new Set(draggedSeatIds);
  const positionKeys = (positions: { row: number; column: number }[]) =>
    new Set(positions.map(({ row, column }) => `${row}-${column}`));
  const targets = positionKeys(dropPositions),
    swaps = positionKeys(swapPositions);
  const byPosition = new Map(
    seats.map((seat) => [`${seat.row}-${seat.column}`, seat]),
  );
  const seatHelpStatuses = getSeatHelpStatuses(helpRequests, studentStatuses);
  const protectedCount = seats.filter((seat) =>
    isSeatProtected(studentStatuses[seat.id]),
  ).length;
  const deletableCount = seats.filter(
    (seat) =>
      selected.has(seat.id) && !isSeatProtected(studentStatuses[seat.id]),
  ).length;
  const currentLine =
    line && line.index < (line.axis === "row" ? gridRows : gridColumns) - 1
      ? line
      : null;
  const lineSeats = currentLine
    ? seats.filter((seat) => seat[currentLine.axis] === currentLine.index)
    : [];
  const lineHasProtected = lineSeats.some((seat) =>
    layout.protectedSeatIds.has(seat.id),
  );
  // 보호 좌석을 밀어야 하는 줄은 축소 대신 미접속 좌석만 삭제할 수 있다.
  const lineCannotShrink =
    currentLine &&
    seats.some(
      (seat) =>
        layout.protectedSeatIds.has(seat.id) &&
        seat[currentLine.axis] >= currentLine.index,
    );
  const lineHasRemovable = lineSeats.some(
    (seat) => !layout.protectedSeatIds.has(seat.id),
  );
  const lastOnsiteColumn = Math.max(
    -1,
    ...seatLookupGroups.onsite.map((seat) => seat.column),
  );
  const firstOnlineColumn = Math.min(
    Infinity,
    ...seatLookupGroups.online.map((seat) => seat.column),
  );
  const isAisleLine =
    currentLine?.axis === "column" &&
    lastOnsiteColumn >= 0 &&
    Number.isFinite(firstOnlineColumn) &&
    currentLine.index > lastOnsiteColumn &&
    currentLine.index < firstOnlineColumn;
  const canvasWidth =
    ((gridWidth + headerSize) * zoom) / 100 + CANVAS_PADDING * 2;
  // 좌석 수를 해당 좌석의 첫 열에 맞춘다. 열이 가까우면 오른쪽 끝에 표시한다.
  const firstOnsiteColumn = Math.min(
    Infinity,
    ...seatLookupGroups.onsite.map((seat) => seat.column),
  );
  const isOnlineApart = firstOnlineColumn - firstOnsiteColumn > 3;
  const columnOffset = (column: number) => {
    const left = headerSize + (column - firstColumn) * (SEAT_WIDTH + SEAT_GAP);
    return `${((CANVAS_PADDING + (left * zoom) / 100) / canvasWidth) * 100}%`;
  };
  function chooseLine(axis: "row" | "column", index: number) {
    resetGesture();
    setLine({ axis, index });
  }
  function toggleLine(axis: "row" | "column", index: number) {
    resetGesture();
    setLine(null);
    layout.toggleLine(axis, index);
  }
  return (
    <section
      aria-label={`${areaTitle} 영역`}
      className={`lct-layout-card lct-seat-area lct-seat-area-unified ${isEditing ? "lct-editor-active" : ""}`}
    >
      <div className="lct-seat-area-heading">
        <h3>좌석 배치도</h3>
        <div className="lct-legend" aria-label="좌석 상태 범례">
          {SEAT_LEGEND.map(([tone, label]) => (
            <span key={tone}>
              <i className={tone} aria-hidden="true" />
              {label}
            </span>
          ))}
        </div>
        <div className="lct-actions">
          {!isEditing && (
            <label className="lct-seat-jump">
              <span>좌석 찾기</span>
              <select
                aria-label="좌석 찾아 상세 정보 열기"
                value={selectedMonitoringSeatId ?? ""}
                onChange={(event) => {
                  if (event.target.value)
                    onSelectMonitoringSeat(event.target.value);
                }}
              >
                <option value="" disabled hidden>
                  좌석 선택
                </option>
                {seatLookupGroups.onsite.length > 0 && (
                  <optgroup label="현장 좌석">
                    {seatLookupGroups.onsite.map((seat) => (
                      <option key={seat.id} value={seat.id}>
                        {seat.label}
                      </option>
                    ))}
                  </optgroup>
                )}
                {seatLookupGroups.online.length > 0 && (
                  <optgroup label="온라인 좌석">
                    {seatLookupGroups.online.map((seat) => (
                      <option key={seat.id} value={seat.id}>
                        {seat.label}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </label>
          )}
          {isEditing && (
            <button
              type="button"
              disabled={isSaving}
              onClick={() => {
                resetGesture();
                layout.cancelEditing();
              }}
            >
              취소
            </button>
          )}
          <button
            type="button"
            className={isEditing ? "primary" : ""}
            aria-label={
              isEditing ? `${areaTitle} 변경사항 저장` : `${areaTitle} 편집`
            }
            disabled={!canEdit || isSaving || (isEditing && !isDirty)}
            onClick={() => {
              resetGesture();
              if (!isEditing) setLine(null);
              void layout.setIsEditing(!isEditing);
            }}
          >
            {isEditing ? <Check size={16} /> : <Pencil size={16} />}{" "}
            {isSaving ? "저장 중" : isEditing ? "저장" : "배치 편집"}
          </button>
        </div>
      </div>
      {/* 배치도 바로 위에 편집 도구를 배치하여 좌석을 보면서 조작할 수 있도록 한다. */}
      {isEditing && (
        <>
          <div
            className="lct-editor-toolbar"
            role="toolbar"
            aria-label="좌석 편집 도구"
          >
            <div className="lct-editor-group lct-seat-type-picker">
              <label>
                추가 유형{" "}
                <select
                  value={layout.addSeatType}
                  disabled={!canChange}
                  onChange={(event) => {
                    resetGesture();
                    layout.setAddSeatType(event.target.value as SeatArea);
                  }}
                >
                  <option value="onsite">현장 좌석</option>
                  <option value="online">온라인 좌석</option>
                </select>
              </label>
            </div>
            <div className="lct-editor-group">
              <button
                type="button"
                title="실행 취소"
                aria-label="실행 취소"
                disabled={!canChange || !layout.canUndo}
                onClick={() => {
                  resetGesture();
                  setLine(null);
                  layout.undo();
                }}
              >
                <Undo2 size={17} />
              </button>
              <button
                type="button"
                title="다시 실행"
                aria-label="다시 실행"
                disabled={!canChange || !layout.canRedo}
                onClick={() => {
                  resetGesture();
                  setLine(null);
                  layout.redo();
                }}
              >
                <Redo2 size={17} />
              </button>
            </div>
            <div className="lct-editor-group">
              <button
                type="button"
                disabled={!canChange || !seats.length}
                onClick={() => {
                  resetGesture();
                  setSelectedSeatIds(seats.map((seat) => seat.id));
                }}
              >
                전체 선택
              </button>
              <button
                type="button"
                disabled={!canChange || !selected.size}
                onClick={() => {
                  resetGesture();
                  setSelectedSeatIds([]);
                }}
              >
                선택 해제
              </button>
              <button
                type="button"
                className="danger"
                disabled={!canChange || !deletableCount}
                onClick={() => {
                  resetGesture();
                  setLine(null);
                  layout.removeSelectedSeats();
                }}
              >
                <Trash2 size={16} />
                선택 삭제 ({deletableCount})
              </button>
              <button
                type="button"
                className="danger"
                disabled={!canChange || seats.length === protectedCount}
                onClick={() => {
                  resetGesture();
                  setLine(null);
                  layout.removeAllSeats();
                }}
              >
                전체 삭제
              </button>
            </div>
          </div>
          {currentLine && (
            <div className="lct-line-panel" aria-label="선택 행·열 편집">
              <strong>
                {currentLine.index + 1}
                {currentLine.axis === "row" ? "행" : "열"} 편집
              </strong>
              <button
                type="button"
                disabled={!canChange}
                onClick={() => {
                  layout.insertLine(currentLine.axis, currentLine.index);
                  setLine(null);
                }}
              >
                {" "}
                {currentLine.axis === "row" ? "위" : "왼쪽"}에 삽입
              </button>
              <button
                type="button"
                disabled={!canChange}
                onClick={() => {
                  layout.insertLine(currentLine.axis, currentLine.index + 1);
                  setLine(null);
                }}
              >
                {currentLine.axis === "row" ? "아래" : "오른쪽"}에 삽입
              </button>
              <button
                type="button"
                className="danger"
                disabled={
                  !canChange ||
                  (!!lineCannotShrink && !lineHasRemovable) ||
                  isAisleLine ||
                  (currentLine.axis === "row" ? gridRows : gridColumns) <= 2
                }
                onClick={() => {
                  layout.removeLine(currentLine.axis, currentLine.index);
                  setLine(null);
                }}
              >
                {lineCannotShrink ? "미접속 좌석만 삭제" : "행·열 자체 삭제"}
              </button>
              {lineHasProtected && <span>접속·재접속 대기 좌석 유지</span>}
              {lineCannotShrink && !lineHasProtected && (
                <span>보호 좌석 위치를 유지하기 위해 줄 축소 제한</span>
              )}
              {isAisleLine && <span>일반·온라인 좌석 사이 통로 유지</span>}
              <button
                type="button"
                aria-label="행·열 메뉴 닫기"
                onClick={() => setLine(null)}
              >
                <X size={16} />
              </button>
            </div>
          )}
        </>
      )}
      <div className="lct-layout-zones">
        <div
          className={`lct-room ${isEditing ? `editing ${canChange ? "selection-enabled" : "selection-disabled"} ${isPanning ? "is-panning" : ""}` : ""}`}
          ref={roomRef}
          {...selectionHandlers}
          onContextMenu={(event) => {
            if (isEditing) event.preventDefault();
          }}
          onAuxClick={(event) => {
            if (isEditing) event.preventDefault();
          }}
          onClickCapture={(event) => {
            if (
              isEditing &&
              event.detail > 0 &&
              !(event.target as HTMLElement).closest("[data-editor-control]")
            ) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
        >
          <div className="lct-room-orientation">
            <span className="lct-room-orientation-line" />
            <span className="lct-screen">스크린</span>
            <span className="lct-room-orientation-line" />
            <div className="lct-seat-counts" style={{ width: canvasWidth }}>
              {seatLookupGroups.onsite.length > 0 && (
                <span style={{ left: columnOffset(firstOnsiteColumn) }}>
                  <Monitor size={16} aria-hidden="true" /> 현장{" "}
                  <b>{seats.length - onlineCount}석</b>
                </span>
              )}
              {onlineCount > 0 && (
                <span
                  style={
                    isOnlineApart || !seatLookupGroups.onsite.length
                      ? { left: columnOffset(firstOnlineColumn) }
                      : { right: 0 }
                  }
                >
                  <Globe size={16} aria-hidden="true" /> 온라인{" "}
                  <b>{onlineCount}석</b>
                </span>
              )}
            </div>
          </div>
          <div className="lct-room-scroll" ref={seatViewportRef}>
            {!isEditing && seats.length === 0 && (
              <p className="lct-empty-seat-area">배치된 좌석이 없습니다.</p>
            )}
            <div
              className="lct-seat-canvas"
              style={{
                width: canvasWidth,
                padding: CANVAS_PADDING,
              }}
            >
              <div
                className="lct-grid-with-headers"
                style={{
                  zoom: zoom / 100,
                  width: gridWidth + headerSize,
                  paddingTop: headerSize,
                  paddingLeft: headerSize,
                }}
              >
                {isEditing && (
                  <>
                    <div
                      className="lct-column-headers"
                      style={{
                        left: headerSize,
                        gridTemplateColumns: `repeat(${columnCount}, ${SEAT_WIDTH}px)`,
                        gap: SEAT_GAP,
                      }}
                    >
                      {Array.from({ length: columnCount }, (_, column) => (
                        <button
                          type="button"
                          key={column}
                          data-editor-control
                          title={
                            column === gridColumns - 1
                              ? `${addAreaLabel} 좌석 오른쪽에 열 추가`
                              : `클릭: ${addAreaLabel} 미접속 좌석이 있으면 삭제, 없으면 빈 칸 채우기 / 오른쪽 클릭: 열 편집`
                          }
                          aria-label={
                            column === gridColumns - 1
                              ? `${addAreaLabel} 좌석 열 추가`
                              : `${column + 1}열 ${addAreaLabel} 좌석 채우기/삭제`
                          }
                          aria-pressed={
                            currentLine?.axis === "column" &&
                            currentLine.index === column
                          }
                          disabled={!canChange}
                          onClick={() => toggleLine("column", column)}
                          onContextMenu={(event) => {
                            event.preventDefault();
                            if (column < gridColumns - 1)
                              chooseLine("column", column);
                          }}
                        >
                          {column === gridColumns - 1 ? (
                            <>
                              <Plus size={14} /> {addAreaLabel} 열
                            </>
                          ) : (
                            column + 1
                          )}
                        </button>
                      ))}
                    </div>
                    <div
                      className="lct-row-headers"
                      style={{
                        top: headerSize,
                        gridAutoRows: SEAT_HEIGHT,
                        gap: SEAT_GAP,
                      }}
                    >
                      {Array.from({ length: rowCount }, (_, row) => (
                        <button
                          type="button"
                          key={row}
                          data-editor-control
                          title={
                            row === gridRows - 1
                              ? `${addAreaLabel} 좌석 아래에 행 추가`
                              : `클릭: ${addAreaLabel} 미접속 좌석이 있으면 삭제, 없으면 빈 칸 채우기 / 오른쪽 클릭: 행 편집`
                          }
                          aria-label={
                            row === gridRows - 1
                              ? `${addAreaLabel} 좌석 행 추가`
                              : `${row + 1}행 ${addAreaLabel} 좌석 채우기/삭제`
                          }
                          aria-pressed={
                            currentLine?.axis === "row" &&
                            currentLine.index === row
                          }
                          disabled={!canChange}
                          onClick={() => toggleLine("row", row)}
                          onContextMenu={(event) => {
                            event.preventDefault();
                            if (row < gridRows - 1) chooseLine("row", row);
                          }}
                        >
                          {row === gridRows - 1 ? <Plus size={15} /> : row + 1}
                        </button>
                      ))}
                    </div>
                  </>
                )}
                <div
                  ref={gridRef}
                  className={`lct-seat-grid ${isEditing ? "editing" : ""}`}
                  style={{
                    width: gridWidth,
                    gridTemplateColumns: `repeat(${columnCount}, ${SEAT_WIDTH}px)`,
                    gridAutoRows: SEAT_HEIGHT,
                    gap: SEAT_GAP,
                  }}
                >
                  {Array.from(
                    { length: rowCount * columnCount },
                    (_, index) => {
                      const row = Math.floor(index / columnCount),
                        column = firstColumn + (index % columnCount),
                        key = `${row}-${column}`,
                        seat = byPosition.get(key);
                      const expansion =
                        row === gridRows - 1 || column === gridColumns - 1;
                      return (
                        <div
                          key={key}
                          className={`lct-grid-cell ${targets.has(key) ? `drop-target ${isDropInvalid ? "invalid" : ""}` : ""} ${swaps.has(key) ? "swap-target" : ""} ${seat && dragged.has(seat.id) ? "drag-source" : ""}`}
                        >
                          {seat ? (
                            <SeatCard
                              statusKnown={statusKnown}
                              seat={seat}
                              studentStatus={studentStatuses[seat.id]}
                              helpStatus={seatHelpStatuses.get(seat.id)}
                              isSelected={selected.has(seat.id)}
                              isEditing={isEditing}
                              disabled={isEditing && !canChange}
                              onSelect={() => {
                                if (isEditing) {
                                  setLine(null);
                                  layout.removeSeat(seat.id);
                                } else onSelectMonitoringSeat(seat.id);
                              }}
                            />
                          ) : isEditing ? (
                            <button
                              type="button"
                              className={`lct-empty-cell ${expansion ? "expansion" : ""}`}
                              aria-label={`${row + 1}행 ${column + 1}열 ${layout.addSeatType === "online" ? "온라인" : "일반"} 좌석 추가`}
                              disabled={!canChange}
                              onClick={() => layout.addSeatAt(row, column)}
                            >
                              <Plus size={20} />
                            </button>
                          ) : null}
                          {swaps.has(key) && (
                            <span className="lct-swap-label">교환 위치</span>
                          )}
                        </div>
                      );
                    },
                  )}
                </div>
              </div>
            </div>
          </div>
          {rectangle && (
            <div
              className="lct-selection-rectangle"
              style={rectangle}
              aria-hidden="true"
            />
          )}
        </div>
        <div className="lct-zoom-toolbar lct-editor-footer">
          {isEditing ? (
            <div className="lct-editor-hint">
              <span>
                <Lock size={13} /> 접속·재접속 대기 {protectedCount}석 보호
              </span>
            </div>
          ) : (
            <span className="lct-canvas-status">
              좌석 선택: 상세 정보 · Ctrl + 휠: 확대/축소
            </span>
          )}
          <div className="lct-zoom-controls">
            <button
              type="button"
              onClick={fitToView}
              aria-label="전체 보기"
              title="전체 보기"
              aria-pressed={isFitToView}
              className={isFitToView ? "primary" : ""}
            >
              <Maximize size={15} />
              <span className="lct-fit-label">전체 보기</span>
            </button>
            <button
              type="button"
              aria-label="축소"
              disabled={!canZoomOut}
              onClick={zoomOut}
            >
              <Minus size={16} />
            </button>
            <button type="button" aria-label="배율 초기화" onClick={resetZoom}>
              {zoom}%
            </button>
            <button
              type="button"
              aria-label="확대"
              disabled={!canZoomIn}
              onClick={zoomIn}
            >
              <Plus size={16} />
            </button>
          </div>
        </div>
      </div>
      {errorMessage && (
        <p className="lct-layout-error" role="alert">
          {errorMessage}
        </p>
      )}
      {message && (
        <p className="lct-layout-footer" role="status">
          {message}
        </p>
      )}
    </section>
  );
}
