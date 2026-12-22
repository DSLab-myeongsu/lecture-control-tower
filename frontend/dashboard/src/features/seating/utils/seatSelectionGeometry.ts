export interface SelectionBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function containsPoint(
  bounds: SelectionBounds,
  point: { x: number; y: number },
) {
  return (
    point.x >= bounds.left &&
    point.x < bounds.right &&
    point.y >= bounds.top &&
    point.y < bounds.bottom
  );
}

/** 뷰포트 내부의 스크롤바·예약 여백은 제외하고 나머지 배치도 배경에서 선택을 시작한다. */
export function canStartSelection(
  point: { x: number; y: number },
  viewportBounds: SelectionBounds,
  visibleBounds: SelectionBounds,
) {
  return (
    !containsPoint(viewportBounds, point) || containsPoint(visibleBounds, point)
  );
}
