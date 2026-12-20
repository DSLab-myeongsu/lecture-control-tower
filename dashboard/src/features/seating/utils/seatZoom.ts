export function calculateSeatFitZoom(
  viewportWidth: number,
  heightLimit: number,
  canvasWidth: number,
  canvasHeight: number,
  canvasPadding: number,
) {
  const availableWidth = Math.max(1, viewportWidth - canvasPadding * 2);
  const availableHeight = Math.max(1, heightLimit - canvasPadding * 2);
  return Math.max(
    1,
    Math.floor(
      Math.min(
        availableWidth / Math.max(1, canvasWidth),
        availableHeight / Math.max(1, canvasHeight),
        1,
      ) * 100,
    ),
  );
}
