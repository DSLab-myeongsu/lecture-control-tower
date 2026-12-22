import { useRef, useState, type PointerEvent, type RefObject } from "react";
import type { Seat } from "../../../shared/types/dashboard";
import { planSeatMove, type GridPosition } from "../utils/seatLayout";
import {
  canStartSelection,
  containsPoint,
} from "../utils/seatSelectionGeometry";

interface Point {
  x: number;
  y: number;
}

interface SelectionRectangle {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface SeatSelectionOptions {
  enabled: boolean;
  seatViewportRef: RefObject<HTMLDivElement | null>;
  seats: Seat[];
  selectedSeatIds: string[];
  protectedSeatIds: ReadonlySet<string>;
  gridRows: number;
  gridColumns: number;
  gridWidth: number;
  gridHeight: number;
  seatWidth: number;
  seatHeight: number;
  seatGap: number;
  onSelect: (seatIds: string[]) => void;
  onRemove: (seatId: string) => void;
  onAdd: (row: number, column: number) => void;
  onMove: (
    seatId: string,
    row: number,
    column: number,
    movingSeatIds: string[],
  ) => void;
}

interface DragGesture {
  pointerId: number;
  captureTarget: HTMLDivElement;
  start: Point;
  screenStart: Point;
  seatId: string | null;
  movingSeatIds: string[];
  position: GridPosition | null;
  kind: "move" | "select" | "pan";
  buttonMask: number;
  scrollStart: Point;
  moved: boolean;
}

const DRAG_THRESHOLD = 5;

export function useSeatSelection({
  enabled,
  seatViewportRef,
  seats,
  selectedSeatIds,
  protectedSeatIds,
  gridRows,
  gridColumns,
  gridWidth,
  gridHeight,
  seatWidth,
  seatHeight,
  seatGap,
  onSelect,
  onRemove,
  onAdd,
  onMove,
}: SeatSelectionOptions) {
  const gridRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<DragGesture | null>(null);
  const [rectangle, setRectangle] = useState<SelectionRectangle | null>(null);
  const [previewSeatIds, setPreviewSeatIds] = useState<string[] | null>(null);
  const [draggedSeatIds, setDraggedSeatIds] = useState<string[]>([]);
  const [dropPositions, setDropPositions] = useState<GridPosition[]>([]);
  const [isDropInvalid, setIsDropInvalid] = useState(false);
  const [swapPositions, setSwapPositions] = useState<GridPosition[]>([]);
  const [isPanning, setIsPanning] = useState(false);

  function getGeometry(event: PointerEvent<HTMLDivElement>) {
    const room = event.currentTarget;
    const roomBounds = room.getBoundingClientRect();
    const viewport = seatViewportRef.current;
    const viewportBounds = viewport?.getBoundingClientRect();
    const gridBounds = gridRef.current?.getBoundingClientRect();
    if (
      !viewport ||
      !viewportBounds ||
      !gridBounds ||
      !gridBounds.width ||
      !gridBounds.height
    )
      return null;

    const roomLeft = roomBounds.left + room.clientLeft;
    const roomTop = roomBounds.top + room.clientTop;
    const gridLeft = gridBounds.left - roomLeft;
    const gridTop = gridBounds.top - roomTop;
    const scaleX = gridBounds.width / gridWidth;
    const scaleY = gridBounds.height / gridHeight;
    const point = {
      x: event.clientX - roomLeft,
      y: event.clientY - roomTop,
    };
    const viewportLeft = viewportBounds.left + viewport.clientLeft - roomLeft;
    const viewportTop = viewportBounds.top + viewport.clientTop - roomTop;
    const visibleBounds = {
      left: viewportLeft,
      top: viewportTop,
      right: viewportLeft + viewport.clientWidth,
      bottom: viewportTop + viewport.clientHeight,
    };
    const viewportOuterBounds = {
      left: viewportBounds.left - roomLeft,
      top: viewportBounds.top - roomTop,
      right: viewportBounds.right - roomLeft,
      bottom: viewportBounds.bottom - roomTop,
    };
    const isInsideViewport = containsPoint(visibleBounds, point);
    return {
      point,
      gridPoint: isInsideViewport
        ? {
            x: (point.x - gridLeft) / scaleX,
            y: (point.y - gridTop) / scaleY,
          }
        : null,
      gridLeft,
      gridTop,
      scaleX,
      scaleY,
      visibleBounds,
      viewportOuterBounds,
      roomWidth: room.clientWidth,
      roomHeight: room.clientHeight,
    };
  }

  function getPosition(point: Point | null): GridPosition | null {
    if (
      !point ||
      point.x < 0 ||
      point.y < 0 ||
      point.x >= gridWidth ||
      point.y >= gridHeight
    ) {
      return null;
    }
    const column = Math.floor(point.x / (seatWidth + seatGap));
    const row = Math.floor(point.y / (seatHeight + seatGap));

    if (
      point.x % (seatWidth + seatGap) >= seatWidth ||
      point.y % (seatHeight + seatGap) >= seatHeight
    )
      return null;
    return { row, column };
  }

  type RoomGeometry = NonNullable<ReturnType<typeof getGeometry>>;

  function getRectangle(
    start: Point,
    geometry: RoomGeometry,
  ): SelectionRectangle {
    const clampX = (x: number) => Math.max(0, Math.min(geometry.roomWidth, x));
    const clampY = (y: number) => Math.max(0, Math.min(geometry.roomHeight, y));
    const startX = clampX(start.x);
    const startY = clampY(start.y);
    const endX = clampX(geometry.point.x);
    const endY = clampY(geometry.point.y);
    return {
      left: Math.min(startX, endX),
      top: Math.min(startY, endY),
      width: Math.abs(endX - startX),
      height: Math.abs(endY - startY),
    };
  }

  function getSeatIds(selection: SelectionRectangle, geometry: RoomGeometry) {
    const selectionLeft = Math.max(selection.left, geometry.visibleBounds.left);
    const selectionTop = Math.max(selection.top, geometry.visibleBounds.top);
    const selectionRight = Math.min(
      selection.left + selection.width,
      geometry.visibleBounds.right,
    );
    const selectionBottom = Math.min(
      selection.top + selection.height,
      geometry.visibleBounds.bottom,
    );
    if (selectionLeft >= selectionRight || selectionTop >= selectionBottom)
      return [];

    return seats
      .filter((seat) => {
        const left =
          geometry.gridLeft +
          seat.column * (seatWidth + seatGap) * geometry.scaleX;
        const top =
          geometry.gridTop +
          seat.row * (seatHeight + seatGap) * geometry.scaleY;
        return (
          left < selectionRight &&
          left + seatWidth * geometry.scaleX > selectionLeft &&
          top < selectionBottom &&
          top + seatHeight * geometry.scaleY > selectionTop
        );
      })
      .map((seat) => seat.id);
  }

  function resetGesture() {
    const gesture = gestureRef.current;
    gestureRef.current = null;
    if (gesture?.captureTarget.hasPointerCapture(gesture.pointerId)) {
      gesture.captureTarget.releasePointerCapture(gesture.pointerId);
    }
    setRectangle(null);
    setPreviewSeatIds(null);
    setDraggedSeatIds([]);
    setDropPositions([]);
    setIsDropInvalid(false);
    setSwapPositions([]);
    setIsPanning(false);
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (
      !enabled ||
      ![0, 1, 2].includes(event.button) ||
      !event.isPrimary ||
      (event.target as HTMLElement).closest("[data-editor-control]")
    )
      return;
    if (gestureRef.current) {
      if (
        gestureRef.current.captureTarget.hasPointerCapture(
          gestureRef.current.pointerId,
        )
      )
        return;
      resetGesture();
    }
    const geometry = getGeometry(event);
    if (!geometry) return;

    if (
      !canStartSelection(
        geometry.point,
        geometry.viewportOuterBounds,
        geometry.visibleBounds,
      )
    )
      return;
    const position = getPosition(geometry.gridPoint);
    const seat =
      position &&
      seats.find(
        (item) => item.row === position.row && item.column === position.column,
      );
    const isPan = event.button !== 0;
    // 보호 좌석에서는 좌측 드래그 제스처 자체를 시작하지 않는다.
    if (!isPan && seat && protectedSeatIds.has(seat.id)) return;

    gestureRef.current = {
      pointerId: event.pointerId,
      captureTarget: event.currentTarget,
      start: geometry.point,
      screenStart: { x: event.clientX, y: event.clientY },
      position,
      seatId: seat?.id ?? null,

      movingSeatIds: seat
        ? selectedSeatIds.includes(seat.id)
          ? selectedSeatIds.filter((id) => !protectedSeatIds.has(id))
          : [seat.id]
        : [],
      kind: isPan ? "pan" : seat ? "move" : "select",
      buttonMask: event.button === 0 ? 1 : event.button === 1 ? 4 : 2,
      scrollStart: {
        x: seatViewportRef.current!.scrollLeft,
        y: seatViewportRef.current!.scrollTop,
      },
      moved: false,
    };
    if (isPan) setIsPanning(true);
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function hasMoved(event: PointerEvent<HTMLDivElement>, gesture: DragGesture) {
    return (
      gesture.moved ||
      Math.hypot(
        event.clientX - gesture.screenStart.x,
        event.clientY - gesture.screenStart.y,
      ) >= DRAG_THRESHOLD
    );
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (!enabled || (event.buttons & gesture.buttonMask) === 0) {
      resetGesture();
      return;
    }
    if (!hasMoved(event, gesture)) return;
    gesture.moved = true;
    const geometry = getGeometry(event);
    if (!geometry) return;
    if (gesture.kind === "pan") {
      const viewport = seatViewportRef.current;
      if (viewport) {
        viewport.scrollLeft =
          gesture.scrollStart.x - (event.clientX - gesture.screenStart.x);
        viewport.scrollTop =
          gesture.scrollStart.y - (event.clientY - gesture.screenStart.y);
      }
    } else if (gesture.kind === "move") {
      setDraggedSeatIds(
        gesture.movingSeatIds.filter((id) => !protectedSeatIds.has(id)),
      );
      const target = getPosition(geometry.gridPoint);
      const movePlan =
        target && gesture.seatId
          ? planSeatMove(
              seats,
              gesture.seatId,
              gesture.movingSeatIds,
              target,
              gridRows,
              gridColumns,
              protectedSeatIds,
            )
          : null;
      setDropPositions(movePlan?.destinations ?? []);
      setIsDropInvalid(Boolean(movePlan?.error));
      setSwapPositions(
        movePlan?.isSwap
          ? movePlan.updatedSeats.filter(
              (seat) =>
                !movePlan.movingSeatIds.includes(seat.id) &&
                seats.some(
                  (old) =>
                    old.id === seat.id &&
                    (old.row !== seat.row || old.column !== seat.column),
                ),
            )
          : [],
      );
    } else {
      const selection = getRectangle(gesture.start, geometry);
      setRectangle(selection);
      setPreviewSeatIds(getSeatIds(selection, geometry));
    }
  }

  function cancelGesture(event: PointerEvent<HTMLDivElement>) {
    if (gestureRef.current?.pointerId !== event.pointerId) return;
    resetGesture();
  }

  function onPointerUp(event: PointerEvent<HTMLDivElement>) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const geometry = getGeometry(event);
    resetGesture();
    if (!enabled || !geometry) return;
    if (gesture.kind === "pan") {
      if (
        gesture.buttonMask === 2 &&
        !hasMoved(event, gesture) &&
        gesture.seatId
      ) {
        const seatId = gesture.seatId;
        onSelect(
          selectedSeatIds.includes(seatId)
            ? selectedSeatIds.filter((id) => id !== seatId)
            : [...selectedSeatIds, seatId],
        );
      }
      return;
    }
    if (hasMoved(event, gesture)) {
      if (gesture.kind === "move" && gesture.seatId) {
        const target = getPosition(geometry.gridPoint);
        if (target)
          onMove(
            gesture.seatId,
            target.row,
            target.column,
            gesture.movingSeatIds,
          );
      } else {
        onSelect(getSeatIds(getRectangle(gesture.start, geometry), geometry));
      }
    } else if (gesture.seatId) {
      onRemove(gesture.seatId);
    } else if (gesture.position) {
      onAdd(gesture.position.row, gesture.position.column);
    } else {
      onSelect([]);
    }
  }

  return {
    gridRef,
    rectangle: enabled ? rectangle : null,
    previewSeatIds: enabled ? previewSeatIds : null,
    draggedSeatIds: enabled ? draggedSeatIds : [],
    dropPositions: enabled ? dropPositions : [],
    isDropInvalid: enabled && isDropInvalid,
    swapPositions: enabled ? swapPositions : [],
    isPanning: enabled && isPanning,
    resetGesture,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: cancelGesture,
    onLostPointerCapture: cancelGesture,
  };
}
