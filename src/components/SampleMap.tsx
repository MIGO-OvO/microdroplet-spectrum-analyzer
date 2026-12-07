import { useCallback, useEffect, useRef, useState } from "react";
import type { Map as MapLibreMap } from "maplibre-gl";
import { layoutPointLabels, type LabelCandidate } from "../lib/map-export";
import {
  formatConcentrationLabel,
  sampleSurfaceConcentration,
  type LayerMode,
  type MapLayers,
  type Position,
} from "../lib/sample-surface";

export type MapEditMode = "none" | "draw" | "edit";

interface Props {
  desktop: boolean;
  layers: MapLayers;
  mode: LayerMode;
  focused: number | null;
  showValues: boolean;
  editMode: MapEditMode;
  draftPolygon: Position[];
  activeRegionId: string | null;
  onFocus: (id: number) => void;
  onDraftChange: (points: Position[]) => void;
  onDraftCommit: (points: Position[]) => void;
  onDraftCancel: () => void;
  onPolygonChange: (points: Position[]) => void;
}

type Pixel = { x: number; y: number };
type Projector = {
  project: (position: Position) => Pixel;
  unproject: (pixel: Pixel) => Position;
};

type DragState = { kind: "vertex"; index: number };

type PreviewBounds = { lat: number; lng: number; ratio: number; factor: number; width: number; height: number };

function projectOn(map: MapLibreMap): Projector {
  return {
    project: ({ lng, lat }) => map.project([lng, lat]),
    unproject: ({ x, y }) => {
      const ll = map.unproject([x, y]);
      return { lat: ll.lat, lng: ll.lng };
    },
  };
}

function computePreviewBounds(
  width: number,
  height: number,
  points: MapLayers["points"],
  polygon: Position[],
): PreviewBounds {
  const all = [...points.map(p => p.position), ...polygon];
  if (!all.length) {
    return { lat: 25.315, lng: 110.42, ratio: Math.cos((25.315 * Math.PI) / 180), factor: 50_000, width, height };
  }
  const latitudes = all.map(p => p.lat);
  const longitudes = all.map(p => p.lng);
  const lat = (Math.max(...latitudes) + Math.min(...latitudes)) / 2;
  const lng = (Math.max(...longitudes) + Math.min(...longitudes)) / 2;
  const ratio = Math.max(0.001, Math.cos((lat * Math.PI) / 180));
  const widthDegrees = Math.max(0.00018, (Math.max(...longitudes) - Math.min(...longitudes)) * ratio);
  const heightDegrees = Math.max(0.00018, Math.max(...latitudes) - Math.min(...latitudes));
  const usableW = Math.max(120, width - 88);
  const usableH = Math.max(120, height - 88);
  const factor = Math.max(1, Math.min(usableW / widthDegrees, usableH / heightDegrees));
  return { lat, lng, ratio, factor, width, height };
}

function projectorFromBounds(b: PreviewBounds): Projector {
  return {
    project: position => ({
      x: b.width / 2 + (position.lng - b.lng) * b.ratio * b.factor,
      y: b.height / 2 - (position.lat - b.lat) * b.factor,
    }),
    unproject: pixel => ({
      lat: b.lat - (pixel.y - b.height / 2) / b.factor,
      lng: b.lng + (pixel.x - b.width / 2) / (b.ratio * b.factor),
    }),
  };
}

function tracePolygonPath(ctx: CanvasRenderingContext2D, points: Pixel[]) {
  ctx.beginPath();
  points.forEach((pt, idx) => {
    if (idx === 0) ctx.moveTo(pt.x, pt.y);
    else ctx.lineTo(pt.x, pt.y);
  });
  ctx.closePath();
}

function drawArrow(ctx: CanvasRenderingContext2D, from: Pixel, to: Pixel) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len < 10) return;
  const ux = dx / len;
  const uy = dy / len;
  const head = Math.min(11, Math.max(7, len * 0.25));
  const angle = Math.PI / 6;
  const wing1 = {
    x: to.x - head * (ux * Math.cos(angle) - uy * Math.sin(angle)),
    y: to.y - head * (uy * Math.cos(angle) + ux * Math.sin(angle)),
  };
  const wing2 = {
    x: to.x - head * (ux * Math.cos(angle) + uy * Math.sin(angle)),
    y: to.y - head * (uy * Math.cos(angle) - ux * Math.sin(angle)),
  };

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const strokeArrow = () => {
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.moveTo(wing1.x, wing1.y);
    ctx.lineTo(to.x, to.y);
    ctx.lineTo(wing2.x, wing2.y);
    ctx.stroke();
  };
  ctx.lineWidth = 4.5;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.86)";
  strokeArrow();
  ctx.lineWidth = 2.1;
  ctx.strokeStyle = "#0e6983";
  strokeArrow();
  ctx.restore();
}

function draw(
  canvas: HTMLCanvasElement,
  offscreen: HTMLCanvasElement | null,
  width: number,
  height: number,
  project: (position: Position) => Pixel,
  props: Props,
  hoverPixel: Pixel | null,
  hoveredHandle: { kind: "vertex" | "midpoint"; index: number } | null,
) {
  const { layers, mode, focused, showValues, editMode, draftPolygon } = props;
  const scale = window.devicePixelRatio || 1;
  const pixelWidth = Math.round(width * scale);
  const pixelHeight = Math.round(height * scale);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx || !width || !height) return;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const polyPixels = layers.polygon.map(project);
  const hasPolygon = polyPixels.length >= 3;

  // 1. Heat raster clipped precisely to water polygon
  if (mode === "heat" && layers.raster && offscreen && hasPolygon) {
    const p0 = project(layers.raster.origin);
    const p1 = project(layers.raster.eastS);
    const p2 = project(layers.raster.northN);
    const a = (p1.x - p0.x) / layers.raster.width;
    const b = (p1.y - p0.y) / layers.raster.width;
    const c = (p2.x - p0.x) / layers.raster.height;
    const d = (p2.y - p0.y) / layers.raster.height;
    const det = a * d - b * c;
    if (Math.abs(det) > 1e-9) {
      ctx.save();
      tracePolygonPath(ctx, polyPixels);
      ctx.clip();
      ctx.globalAlpha = 0.72;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.transform(a, b, c, d, p0.x, p0.y);
      ctx.drawImage(offscreen, 0, 0);
      ctx.restore();
    }
  }

  // 2. Contours clipped to water polygon
  if (mode === "contours" && layers.contours.length > 0 && hasPolygon) {
    ctx.save();
    tracePolygonPath(ctx, polyPixels);
    ctx.clip();
    ctx.lineCap = "round";
    for (const contour of layers.contours) {
      if (!contour.segments.length) continue;
      ctx.beginPath();
      for (const [from, to] of contour.segments) {
        const pa = project(from);
        const pb = project(to);
        ctx.moveTo(pa.x, pa.y);
        ctx.lineTo(pb.x, pb.y);
      }
      ctx.lineWidth = 3.8;
      ctx.strokeStyle = "#192b36";
      ctx.stroke();
      ctx.lineWidth = 2.1;
      ctx.strokeStyle = contour.color;
      ctx.stroke();
    }
    ctx.restore();
  }

  // 3. Water polygon shoreline outline
  if (hasPolygon && editMode !== "draw") {
    ctx.save();
    tracePolygonPath(ctx, polyPixels);
    if (mode === "points") {
      ctx.fillStyle = "rgba(20, 125, 154, 0.08)";
      ctx.fill();
    }
    ctx.lineJoin = "round";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.78)";
    ctx.stroke();
    ctx.lineWidth = editMode === "edit" ? 2 : 1.5;
    ctx.strokeStyle = editMode === "edit" ? "#0e6983" : "rgba(20, 125, 154, 0.88)";
    if (editMode === "edit") ctx.setLineDash([6, 4]);
    ctx.stroke();
    ctx.restore();
  }

  // 4. Flow direction indicator arrow (river regime)
  if (layers.flowVector && editMode !== "draw" && hasPolygon) {
    drawArrow(ctx, project(layers.flowVector.start), project(layers.flowVector.end));
  }

  // 5. Sample points
  const orderedPoints = [
    ...layers.points.filter(point => point.id !== focused),
    ...layers.points.filter(point => point.id === focused),
  ];
  for (const point of orderedPoints) {
    const { x, y } = project(point.position);
    const active = point.id === focused;
    const r = active ? 8 : 6;
    ctx.save();
    if (point.snappedToBoundary) {
      ctx.beginPath();
      ctx.arc(x, y, active ? 11 : 9.5, 0, 2 * Math.PI);
      ctx.setLineDash([3, 2]);
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = "#147d9a";
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (point.excludedFromSurface) {
      // Hollow dashed circle + cross conveys exclusion without relying solely on muted gray.
      ctx.beginPath();
      ctx.arc(x, y, r, 0, 2 * Math.PI);
      ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
      ctx.fill();
      ctx.setLineDash([2.5, 2]);
      ctx.lineWidth = active ? 2.6 : 1.8;
      ctx.strokeStyle = active ? "#f0b44d" : "#5d6e78";
      ctx.stroke();
      ctx.setLineDash([]);
      const c = r * 0.55;
      ctx.beginPath();
      ctx.moveTo(x - c, y - c);
      ctx.lineTo(x + c, y + c);
      ctx.moveTo(x + c, y - c);
      ctx.lineTo(x - c, y + c);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "#5d6e78";
      ctx.stroke();
    } else if (point.simulated) {
      // Diamond shape distinguishes simulated samples from circular field points.
      const dr = r * 1.15;
      ctx.beginPath();
      ctx.moveTo(x, y - dr);
      ctx.lineTo(x + dr, y);
      ctx.lineTo(x, y + dr);
      ctx.lineTo(x - dr, y);
      ctx.closePath();
      ctx.lineWidth = active ? 3 : 2;
      ctx.strokeStyle = active ? "#f0b44d" : "#f5fafc";
      ctx.fillStyle = "#a7772c";
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, 2 * Math.PI);
      ctx.lineWidth = active ? 3 : 2;
      ctx.strokeStyle = active ? "#f0b44d" : "#f5fafc";
      ctx.fillStyle = point.color;
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  // 5b. Concentration value pills (controlled by showValues toggle)
  if (showValues && editMode !== "draw" && layers.points.length > 0) {
    ctx.save();
    ctx.font = '600 13px "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", sans-serif';
    const prioritized = [
      ...layers.points.filter(point => point.id === focused),
      ...layers.points.filter(point => point.id !== focused),
    ];
    const candidates: LabelCandidate[] = [];
    for (const pt of prioritized) {
      if (pt.value == null || !Number.isFinite(pt.value)) continue;
      const text = formatConcentrationLabel(pt.value);
      const { x, y } = project(pt.position);
      candidates.push({
        id: pt.id,
        x,
        y,
        text,
        width: ctx.measureText(text).width + 10,
        height: 20,
      });
    }
    const placed = layoutPointLabels(candidates, { left: 6, top: 6, right: width - 6, bottom: height - 6 }, 7, 5);
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (const lbl of placed) {
      const isFocused = lbl.id === focused;
      ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
      ctx.strokeStyle = isFocused ? "#0e6983" : "#b9c5cc";
      ctx.lineWidth = isFocused ? 1.5 : 1;
      ctx.beginPath();
      ctx.roundRect(lbl.boxX, lbl.boxY, lbl.width, lbl.height, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#1e2a32";
      ctx.fillText(lbl.text, lbl.boxX + 5, lbl.boxY + lbl.height / 2 + 0.5);
    }
    ctx.restore();
  }

  // 6. Polygon editing handles
  if (editMode === "edit" && hasPolygon) {
    for (let i = 0; i < polyPixels.length; i++) {
      const a = polyPixels[i];
      const b = polyPixels[(i + 1) % polyPixels.length];
      const mid = { x: 0.5 * (a.x + b.x), y: 0.5 * (a.y + b.y) };
      const midHot = hoveredHandle?.kind === "midpoint" && hoveredHandle.index === i;
      ctx.beginPath();
      ctx.arc(mid.x, mid.y, midHot ? 5.5 : 4, 0, 2 * Math.PI);
      ctx.fillStyle = midHot ? "#f0b44d" : "rgba(255, 255, 255, 0.9)";
      ctx.strokeStyle = "#147d9a";
      ctx.lineWidth = 1.5;
      ctx.fill();
      ctx.stroke();
    }
    for (let i = 0; i < polyPixels.length; i++) {
      const pt = polyPixels[i];
      const hot = hoveredHandle?.kind === "vertex" && hoveredHandle.index === i;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, hot ? 7 : 5.5, 0, 2 * Math.PI);
      ctx.fillStyle = hot ? "#f0b44d" : "#ffffff";
      ctx.strokeStyle = "#0e6983";
      ctx.lineWidth = 2.2;
      ctx.fill();
      ctx.stroke();
    }
  }

  // 7. Drawing draft polygon
  if (editMode === "draw" && draftPolygon.length > 0) {
    const draftPixels = draftPolygon.map(project);
    ctx.save();
    if (draftPixels.length >= 3) {
      tracePolygonPath(ctx, draftPixels);
      ctx.fillStyle = "rgba(20, 125, 154, 0.14)";
      ctx.fill();
    }
    ctx.beginPath();
    draftPixels.forEach((pt, idx) => {
      if (idx === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = "#0e6983";
    ctx.stroke();

    if (hoverPixel) {
      const last = draftPixels[draftPixels.length - 1];
      ctx.beginPath();
      ctx.setLineDash([5, 4]);
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(hoverPixel.x, hoverPixel.y);
      if (draftPixels.length >= 2) {
        ctx.moveTo(hoverPixel.x, hoverPixel.y);
        ctx.lineTo(draftPixels[0].x, draftPixels[0].y);
      }
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = "#147d9a";
      ctx.stroke();
      ctx.setLineDash([]);
    }

    const closeReady = draftPixels.length >= 3 && hoverPixel
      && Math.hypot(hoverPixel.x - draftPixels[0].x, hoverPixel.y - draftPixels[0].y) <= 13;

    draftPixels.forEach((pt, idx) => {
      const isStart = idx === 0;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, isStart && closeReady ? 8 : 5.5, 0, 2 * Math.PI);
      ctx.fillStyle = isStart && closeReady ? "#f0b44d" : "#ffffff";
      ctx.strokeStyle = "#0e6983";
      ctx.lineWidth = 2.2;
      ctx.fill();
      ctx.stroke();
    });
    ctx.restore();
  }
}

function hitHandle(
  pixel: Pixel,
  polygon: Position[],
  project: (pos: Position) => Pixel,
): { kind: "vertex" | "midpoint"; index: number } | null {
  const polyPixels = polygon.map(project);
  for (let i = 0; i < polyPixels.length; i++) {
    if (Math.hypot(polyPixels[i].x - pixel.x, polyPixels[i].y - pixel.y) <= 12) {
      return { kind: "vertex", index: i };
    }
  }
  for (let i = 0; i < polyPixels.length; i++) {
    const a = polyPixels[i];
    const b = polyPixels[(i + 1) % polyPixels.length];
    const mid = { x: 0.5 * (a.x + b.x), y: 0.5 * (a.y + b.y) };
    if (Math.hypot(mid.x - pixel.x, mid.y - pixel.y) <= 11) {
      return { kind: "midpoint", index: i };
    }
  }
  return null;
}

function pickPoint(pixel: Pixel, project: (position: Position) => Pixel, props: Props) {
  let closest: number | null = null;
  let distance = 15;
  for (const point of props.layers.points) {
    const { x, y } = project(point.position);
    const d = Math.hypot(x - pixel.x, y - pixel.y);
    if (d < distance) {
      closest = point.id;
      distance = d;
    }
  }
  if (closest !== null) props.onFocus(closest);
}

function fitDomain(map: MapLibreMap, points: MapLayers["points"], polygon: Position[]) {
  const all = [...points.map(p => p.position), ...polygon];
  if (!all.length) return;
  const latitudes = all.map(p => p.lat);
  const longitudes = all.map(p => p.lng);
  const [west, south, east, north] = [
    Math.min(...longitudes),
    Math.min(...latitudes),
    Math.max(...longitudes),
    Math.max(...latitudes),
  ];
  if (west === east && south === north) {
    map.jumpTo({ center: [west, south], zoom: 17 });
    return;
  }
  map.fitBounds([west, south, east, north], { padding: 48, maxZoom: 18, duration: 0 });
}

export function shouldCyclePointOnKeyDown(
  event: Pick<KeyboardEvent, "altKey" | "defaultPrevented" | "key" | "target">,
  editMode: MapEditMode,
  containerEl: EventTarget | null,
  pointCount: number,
): number {
  if (editMode !== "none" || pointCount <= 0 || event.defaultPrevented) {
    return 0;
  }
  if (!event.altKey && event.target !== containerEl) {
    return 0;
  }
  if (event.key === "ArrowRight") return 1;
  if (event.key === "ArrowLeft") return -1;
  return 0;
}

export function SampleMap(props: Props) {
  const { desktop, layers, mode, focused, showValues, editMode, activeRegionId } = props;
  const frame = useRef(props);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapHost = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const offscreen = useRef<HTMLCanvasElement | null>(null);
  const map = useRef<MapLibreMap | null>(null);
  const dragState = useRef<DragState | null>(null);
  const hoverPixel = useRef<Pixel | null>(null);
  const hoveredHandle = useRef<{ kind: "vertex" | "midpoint"; index: number } | null>(null);
  const lockedBounds = useRef<PreviewBounds | null>(null);
  const lastViewKey = useRef("");

  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState(desktop ? "正在加载卫星底图…" : "坐标预览");
  const [cursorMode, setCursorMode] = useState<"default" | "crosshair" | "grab" | "grabbing">("default");
  const [hoverReading, setHoverReading] = useState<{ value: number; unit: string } | null>(null);

  const getProjector = useCallback((width: number, height: number): Projector => {
    if (map.current) return projectOn(map.current);
    const bounds = lockedBounds.current
      ?? computePreviewBounds(width, height, frame.current.layers.points, frame.current.layers.polygon);
    return projectorFromBounds(bounds);
  }, []);

  const redraw = useCallback(() => {
    const canvas = overlay.current;
    if (!canvas) return;
    const { clientWidth: width, clientHeight: height } = canvas;
    const { project } = getProjector(width, height);
    draw(canvas, offscreen.current, width, height, project, frame.current, hoverPixel.current, hoveredHandle.current);
  }, [getProjector]);

  // Sync offscreen raster image when PDE output changes
  useEffect(() => {
    if (!layers.raster) {
      offscreen.current = null;
      return;
    }
    const target = offscreen.current ?? document.createElement("canvas");
    target.width = layers.raster.width;
    target.height = layers.raster.height;
    const ctx = target.getContext("2d");
    if (ctx) {
      const imageData = new ImageData(layers.raster.data, layers.raster.width, layers.raster.height);
      ctx.putImageData(imageData, 0, 0);
    }
    offscreen.current = target;
  }, [layers.raster]);

  useEffect(() => {
    frame.current = props;
    if (!props.showValues || props.mode === "points" || props.editMode !== "none") {
      setHoverReading(null);
    }
    if (editMode === "none") {
      dragState.current = null;
      lockedBounds.current = null;
      hoverPixel.current = null;
      hoveredHandle.current = null;
      setCursorMode("default");
    } else if (editMode === "draw") {
      dragState.current = null;
      hoveredHandle.current = null;
      setCursorMode("crosshair");
    } else if (!dragState.current) {
      setCursorMode("default");
    }
    redraw();
  }, [props, editMode, redraw]);

  // Escape key cancels active drawing; Backspace removes last draft vertex
  useEffect(() => {
    if (editMode !== "draw") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        lockedBounds.current = null;
        frame.current.onDraftCancel();
      } else if (event.key === "Backspace" && frame.current.draftPolygon.length > 0) {
        event.preventDefault();
        frame.current.onDraftChange(frame.current.draftPolygon.slice(0, -1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editMode]);

  // Disable MapLibre double-click zoom while drawing polygon
  useEffect(() => {
    const viewport = map.current;
    if (!viewport) return;
    if (editMode === "draw") viewport.doubleClickZoom.disable();
    else viewport.doubleClickZoom.enable();
  }, [editMode, ready]);

  // Pointer interaction handlers shared by MapLibre and preview canvas
  const handlePointerDown = useCallback((pixel: Pixel, button: number, altKey: boolean) => {
    const current = frame.current;
    const canvas = overlay.current;
    if (!canvas) return;
    const projector = getProjector(canvas.clientWidth, canvas.clientHeight);

    if (current.editMode === "edit" && current.layers.polygon.length >= 3) {
      const handle = hitHandle(pixel, current.layers.polygon, projector.project);
      if (!handle) return false;
      if ((button === 2 || altKey) && handle.kind === "vertex") {
        if (current.layers.polygon.length > 3) {
          current.onPolygonChange(current.layers.polygon.filter((_, idx) => idx !== handle.index));
        }
        return true;
      }
      if (button !== 0) return false;
      if (!map.current && !lockedBounds.current) {
        lockedBounds.current = computePreviewBounds(
          canvas.clientWidth,
          canvas.clientHeight,
          current.layers.points,
          current.layers.polygon,
        );
      }
      if (handle.kind === "vertex") {
        dragState.current = { kind: "vertex", index: handle.index };
      } else {
        const pos = projector.unproject(pixel);
        const inserted = [
          ...current.layers.polygon.slice(0, handle.index + 1),
          pos,
          ...current.layers.polygon.slice(handle.index + 1),
        ];
        dragState.current = { kind: "vertex", index: handle.index + 1 };
        current.onPolygonChange(inserted);
      }
      map.current?.dragPan.disable();
      setCursorMode("grabbing");
      return true;
    }
    return false;
  }, [getProjector]);

  const handlePointerMove = useCallback((pixel: Pixel) => {
    const current = frame.current;
    const canvas = overlay.current;
    if (!canvas) return;
    const projector = getProjector(canvas.clientWidth, canvas.clientHeight);
    hoverPixel.current = pixel;

    const drag = dragState.current;
    if (drag?.kind === "vertex") {
      const nextPos = projector.unproject(pixel);
      const nextPoly = current.layers.polygon.map((pt, idx) => (idx === drag.index ? nextPos : pt));
      current.onPolygonChange(nextPoly);
      return;
    }

    if (current.editMode === "edit" && current.layers.polygon.length >= 3) {
      const handle = hitHandle(pixel, current.layers.polygon, projector.project);
      hoveredHandle.current = handle;
      setCursorMode(handle ? "grab" : "default");
      redraw();
    } else if (current.editMode === "draw") {
      redraw();
    } else if (current.showValues && current.mode !== "points" && current.layers.surfaceField && current.layers.range) {
      const pos = projector.unproject(pixel);
      const val = sampleSurfaceConcentration(current.layers, pos);
      const unit = current.layers.range.unit;
      setHoverReading(prev => {
        if (val === null) return prev === null ? null : null;
        if (prev && prev.unit === unit && Math.abs(prev.value - val) < 1e-6) return prev;
        return { value: val, unit };
      });
    } else {
      setHoverReading(prev => (prev === null ? null : null));
    }
  }, [getProjector, redraw]);

  const handlePointerUp = useCallback(() => {
    if (!dragState.current) return;
    dragState.current = null;
    lockedBounds.current = null;
    map.current?.dragPan.enable();
    setCursorMode(hoveredHandle.current ? "grab" : "default");
    redraw();
  }, [redraw]);

  const handleClick = useCallback((pixel: Pixel) => {
    const current = frame.current;
    const canvas = overlay.current;
    if (!canvas) return;
    const projector = getProjector(canvas.clientWidth, canvas.clientHeight);

    if (current.editMode === "draw") {
      if (!map.current && !lockedBounds.current) {
        lockedBounds.current = computePreviewBounds(
          canvas.clientWidth,
          canvas.clientHeight,
          current.layers.points,
          current.layers.polygon,
        );
      }
      if (current.draftPolygon.length >= 3) {
        const firstPx = projector.project(current.draftPolygon[0]);
        if (Math.hypot(pixel.x - firstPx.x, pixel.y - firstPx.y) <= 13) {
          lockedBounds.current = null;
          current.onDraftCommit(current.draftPolygon);
          return;
        }
      }
      const nextPos = projector.unproject(pixel);
      const last = current.draftPolygon[current.draftPolygon.length - 1];
      if (last) {
        const lastPx = projector.project(last);
        if (Math.hypot(pixel.x - lastPx.x, pixel.y - lastPx.y) < 3) return;
      }
      current.onDraftChange([...current.draftPolygon, nextPos]);
      return;
    }

    if (current.editMode === "none") {
      pickPoint(pixel, projector.project, current);
    }
  }, [getProjector]);

  const handleDoubleClick = useCallback(() => {
    const current = frame.current;
    if (current.editMode !== "draw" || current.draftPolygon.length < 3) return;
    lockedBounds.current = null;
    current.onDraftCommit(current.draftPolygon);
  }, []);

  const handleContextMenu = useCallback((pixel: Pixel) => {
    const current = frame.current;
    const canvas = overlay.current;
    if (!canvas) return;
    const projector = getProjector(canvas.clientWidth, canvas.clientHeight);
    if (current.editMode === "draw" && current.draftPolygon.length > 0) {
      current.onDraftChange(current.draftPolygon.slice(0, -1));
      return true;
    }
    if (current.editMode === "edit" && current.layers.polygon.length > 3) {
      const handle = hitHandle(pixel, current.layers.polygon, projector.project);
      if (handle?.kind === "vertex") {
        current.onPolygonChange(current.layers.polygon.filter((_, idx) => idx !== handle.index));
        return true;
      }
    }
    return false;
  }, [getProjector]);

  // Mount MapLibre basemap in desktop mode
  useEffect(() => {
    const host = mapHost.current;
    if (!host) return;
    const size = new ResizeObserver(() => {
      map.current?.resize();
      redraw();
    });
    size.observe(host);
    if (!desktop) return () => size.disconnect();

    let cancelled = false;
    void import("../lib/sample-basemap").then(({ createSampleBasemap }) => {
      if (cancelled) return;
      const viewport = createSampleBasemap(host);
      map.current = viewport;
      let hasImagery = false;
      viewport.on("sourcedata", event => {
        if (event.sourceId === "satellite" && event.tile?.state === "loaded" && !hasImagery) {
          hasImagery = true;
          setStatus("");
        }
      });
      viewport.on("error", () => {
        if (!hasImagery) setStatus("卫星底图暂不可用");
      });
      viewport.on("render", redraw);
      viewport.on("mousedown", event => {
        handlePointerDown(event.point, event.originalEvent.button, event.originalEvent.altKey);
      });
      viewport.on("mousemove", event => {
        handlePointerMove(event.point);
      });
      viewport.on("mouseup", () => {
        handlePointerUp();
      });
      viewport.on("click", event => {
        handleClick(event.point);
      });
      viewport.on("dblclick", event => {
        if (frame.current.editMode === "draw") {
          event.preventDefault();
          handleDoubleClick();
        }
      });
      viewport.on("contextmenu", event => {
        if (handleContextMenu(event.point)) event.preventDefault();
      });
      fitDomain(viewport, frame.current.layers.points, frame.current.layers.polygon);
      setReady(true);
      redraw();
    }).catch(() => {
      if (!cancelled) setStatus("卫星底图初始化失败，显示坐标预览。");
    });

    return () => {
      cancelled = true;
      size.disconnect();
      map.current?.remove();
      map.current = null;
    };
  }, [desktop, redraw, handlePointerDown, handlePointerMove, handlePointerUp, handleClick, handleDoubleClick, handleContextMenu]);

  // Only refit viewport when selected point set or active region changes (never while dragging vertices)
  const pointSignature = layers.points.map(p => `${p.id}:${p.position.lat.toFixed(7)},${p.position.lng.toFixed(7)}`).join("|");
  useEffect(() => {
    const viewKey = `${pointSignature}::${activeRegionId ?? ""}`;
    if (viewKey === lastViewKey.current) return;
    lastViewKey.current = viewKey;
    if (map.current) fitDomain(map.current, layers.points, layers.polygon);
  }, [pointSignature, activeRegionId, layers.points, layers.polygon]);

  const eventPixel = (event: React.MouseEvent<HTMLCanvasElement>): Pixel => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  const focusedPoint = focused == null ? null : layers.points.find(p => p.id === focused) ?? null;

  return (
    <div
      ref={containerRef}
      className="sampling-map-display"
      data-layer={mode}
      tabIndex={0}
      role="application"
      aria-label="采样点与水体扩散图层"
      aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight ArrowLeft ArrowRight"
      style={{ cursor: cursorMode }}
      onMouseDown={event => {
        if (!ready || event.target === containerRef.current) {
          containerRef.current?.focus({ preventScroll: true });
        }
      }}
      onMouseLeave={() => setHoverReading(null)}
      onKeyDown={event => {
        const current = frame.current;
        if (event.key === "Escape" && current.editMode === "draw") {
          event.preventDefault();
          event.stopPropagation();
          lockedBounds.current = null;
          current.onDraftCancel();
          return;
        }
        if (event.key === "Backspace" && current.editMode === "draw" && current.draftPolygon.length > 0) {
          event.preventDefault();
          event.stopPropagation();
          current.onDraftChange(current.draftPolygon.slice(0, -1));
          return;
        }
        if (event.key === "Enter" && current.editMode === "draw" && current.draftPolygon.length >= 3) {
          event.preventDefault();
          event.stopPropagation();
          lockedBounds.current = null;
          current.onDraftCommit(current.draftPolygon);
          return;
        }
        const delta = shouldCyclePointOnKeyDown(
          event,
          current.editMode,
          containerRef.current,
          current.layers.points.length,
        );
        if (delta !== 0) {
          event.preventDefault();
          const pts = current.layers.points;
          const idx = pts.findIndex(p => p.id === current.focused);
          const nextIdx = idx < 0
            ? (delta > 0 ? 0 : pts.length - 1)
            : (idx + delta + pts.length) % pts.length;
          current.onFocus(pts[nextIdx].id);
        }
      }}
    >
      <div ref={mapHost} className="sample-satellite" role="region" aria-label="Google 卫星地图" aria-hidden={!ready} />
      <canvas
        ref={overlay}
        className="sample-map-overlay"
        data-on-map={ready}
        onMouseDown={event => {
          if (ready) return;
          handlePointerDown(eventPixel(event), event.button, event.altKey);
        }}
        onMouseMove={event => {
          if (ready) return;
          handlePointerMove(eventPixel(event));
        }}
        onMouseUp={() => {
          if (ready) return;
          handlePointerUp();
        }}
        onMouseLeave={() => {
          if (ready) return;
          hoverPixel.current = null;
          if (!dragState.current) redraw();
        }}
        onClick={event => {
          if (ready) return;
          handleClick(eventPixel(event));
        }}
        onDoubleClick={event => {
          if (ready) return;
          if (editMode === "draw") {
            event.preventDefault();
            handleDoubleClick();
          }
        }}
        onContextMenu={event => {
          if (ready) return;
          if (handleContextMenu(eventPixel(event))) event.preventDefault();
        }}
      />
      {status && <span className="sample-map-status" role="status">{status}</span>}
      {editMode === "draw" && (
        <div className="sample-map-hint" role="status">
          点击地图依次添加水域边界顶点（至少 3 个），双击或点击起点闭合 · 右键回退 · Esc 取消
        </div>
      )}
      {editMode === "edit" && (
        <div className="sample-map-hint" role="status">
          拖动白色顶点调整岸线 · 拖动边中点插入新顶点 · 右键顶点删除
        </div>
      )}
      {!layers.points.length && editMode === "none" && (
        <div className="sample-map-empty">从采样库添加带坐标的记录</div>
      )}
      {layers.points.length > 0 && mode !== "points" && editMode === "none" && layers.message && (
        <div className="sample-map-empty">{layers.message}</div>
      )}
      {mode === "contours" && editMode === "none" && !layers.message && !layers.contours.length && (
        <div className="sample-map-empty">所选样本与本底的浓度一致</div>
      )}
      {hoverReading && editMode === "none" && showValues && mode !== "points" && (
        <div className="sample-map-reading" role="status" aria-live="polite">
          理论浓度 <strong>{formatConcentrationLabel(hoverReading.value)}</strong> {hoverReading.unit}
        </div>
      )}
      <div className="visually-hidden" role="status" aria-live="polite">
        {focusedPoint
          ? `当前选中采样点：${focusedPoint.name}${focusedPoint.value !== null ? `，浓度 ${formatConcentrationLabel(focusedPoint.value)} ${focusedPoint.unit}` : ""}${focusedPoint.simulated ? "（模拟数据）" : ""}${focusedPoint.excludedFromSurface ? "（未参与浓度面计算）" : ""}`
          : ""}
      </div>
    </div>
  );
}
