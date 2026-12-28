import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { calculateSeatFitZoom } from "../utils/seatZoom";

const MIN_ZOOM = 10;
const MAX_ZOOM = 200;
const DEFAULT_ZOOM = 100;
const ZOOM_STEP = 10;

function calculateFitZoom(
  viewport: HTMLDivElement,
  canvasWidth: number,
  canvasHeight: number,
  canvasPadding: number,
) {
  const heightLimit = Number.parseFloat(getComputedStyle(viewport).maxHeight);
  return calculateSeatFitZoom(
    viewport.clientWidth,
    Number.isFinite(heightLimit) ? heightLimit : window.innerHeight,
    canvasWidth,
    canvasHeight,
    canvasPadding,
  );
}

function clampZoom(zoom: number) {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

export function useSeatZoom(
  canvasWidth: number,
  gridHeight: number,
  canvasPadding: number,
  isEditing: boolean,
) {
  const roomRef = useRef<HTMLDivElement>(null);
  const seatViewportRef = useRef<HTMLDivElement>(null);
  const [fitZoom, setFitZoom] = useState(DEFAULT_ZOOM);
  const [manualZoom, setManualZoom] = useState<number | null>(null);
  const zoom = manualZoom ?? fitZoom;
  const zoomAnchor = useRef<{
    x: number;
    y: number;
    localX: number;
    localY: number;
  } | null>(null);

  const rememberAnchor = useCallback(
    (clientX?: number, clientY?: number) => {
      const viewport = seatViewportRef.current;
      const canvas = viewport?.querySelector(".lct-grid-with-headers");
      if (!viewport || !canvas) return;
      const bounds = viewport.getBoundingClientRect(),
        canvasBounds = canvas.getBoundingClientRect();
      const x = clientX ?? bounds.left + viewport.clientWidth / 2,
        y = clientY ?? bounds.top + viewport.clientHeight / 2;
      zoomAnchor.current = {
        x,
        y,
        localX: (x - canvasBounds.left) / (zoom / 100),
        localY: (y - canvasBounds.top) / (zoom / 100),
      };
    },
    [zoom],
  );

  useLayoutEffect(() => {
    const viewport = seatViewportRef.current;
    if (!viewport) return;

    function handleWheel(event: WheelEvent) {
      if (!event.ctrlKey) return;
      event.preventDefault();
      if (event.deltaY === 0) return;
      const zoomDelta = event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP;
      if (
        (zoomDelta > 0 && zoom >= MAX_ZOOM) ||
        (zoomDelta < 0 && zoom <= MIN_ZOOM)
      )
        return;

      rememberAnchor(event.clientX, event.clientY);
      setManualZoom((current) => clampZoom((current ?? fitZoom) + zoomDelta));
    }

    viewport.addEventListener("wheel", handleWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", handleWheel);
  }, [zoom, fitZoom, rememberAnchor]);

  function zoomIn() {
    rememberAnchor();
    setManualZoom((current) => clampZoom((current ?? fitZoom) + ZOOM_STEP));
  }

  function zoomOut() {
    rememberAnchor();
    setManualZoom((current) => clampZoom((current ?? fitZoom) - ZOOM_STEP));
  }

  function resetZoom() {
    rememberAnchor();
    setManualZoom(DEFAULT_ZOOM);
  }

  function fitToView() {
    zoomAnchor.current = null;
    setManualZoom(null);
    const viewport = seatViewportRef.current;
    if (viewport && viewport.clientWidth && viewport.clientHeight) {
      setFitZoom(
        calculateFitZoom(viewport, canvasWidth, gridHeight, canvasPadding),
      );
      viewport.scrollTop = 0;
      viewport.scrollLeft = (viewport.scrollWidth - viewport.clientWidth) / 2;
    }
  }

  useLayoutEffect(() => {
    const viewport = seatViewportRef.current;
    if (!viewport) return;
    const updateFitZoom = () => {
      if (!viewport.clientWidth || !viewport.clientHeight) return;
      setFitZoom(
        calculateFitZoom(viewport, canvasWidth, gridHeight, canvasPadding),
      );
    };
    updateFitZoom();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(updateFitZoom);
      observer.observe(viewport);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", updateFitZoom);
    return () => window.removeEventListener("resize", updateFitZoom);
  }, [canvasWidth, gridHeight, canvasPadding, isEditing]);

  useLayoutEffect(() => {
    const viewport = seatViewportRef.current;
    if (!viewport) return;
    const canvas = viewport.querySelector(".lct-grid-with-headers");
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    if (anchor && canvas) {
      const bounds = canvas.getBoundingClientRect();
      viewport.scrollLeft +=
        bounds.left + (anchor.localX * zoom) / 100 - anchor.x;
      viewport.scrollTop +=
        bounds.top + (anchor.localY * zoom) / 100 - anchor.y;
    } else {
      viewport.scrollLeft = (viewport.scrollWidth - viewport.clientWidth) / 2;
      if (manualZoom === null) viewport.scrollTop = 0;
    }
  }, [zoom, manualZoom, isEditing]);

  return {
    roomRef,
    seatViewportRef,
    zoom,
    zoomIn,
    zoomOut,
    resetZoom,
    fitToView,
    isFitToView: manualZoom === null,
    canZoomIn: zoom < MAX_ZOOM,
    canZoomOut: zoom > MIN_ZOOM,
  };
}
