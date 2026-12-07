import { readSatelliteTile } from "./bridge";
import {
  formatConcentrationLabel,
  type LayerMode,
  type MapLayers,
  type Position,
} from "./sample-surface";

export type ExportPpi = 600 | 400;
export type ExportFormat = "png" | "svg";

export interface ScientificExportOptions {
  layers: MapLayers;
  mode: LayerMode;
  ppi: ExportPpi;
  format: ExportFormat;
  includeSatellite: boolean;
  includeContours: boolean;
  showValues: boolean;
  focusedId?: number | null;
  tileLoader?: (z: number, x: number, y: number) => Promise<ArrayBuffer>;
}

export interface LabelCandidate {
  id: number;
  x: number;
  y: number;
  text: string;
  width: number;
  height: number;
}

export interface PlacedLabel extends LabelCandidate {
  boxX: number;
  boxY: number;
}

export interface ExportViewport {
  mxMin: number;
  mxMax: number;
  myMin: number;
  myMax: number;
  west: number;
  east: number;
  south: number;
  north: number;
  project: (pos: Position) => { x: number; y: number };
  unproject: (px: number, py: number) => Position;
}

export interface GeoTick {
  value: number;
  label: string;
}

export interface MetricScaleBar {
  meters: number;
  label: string;
  widthPx: number;
}

export const EXPORT_WIDTH_INCHES = 8.0;
export const EXPORT_HEIGHT_INCHES = 5.6;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const COLOR_STOPS = [
  [68, 34, 138],
  [44, 111, 172],
  [32, 163, 151],
  [126, 199, 94],
  [251, 221, 88],
];
const EXPORT_FONT_FAMILY = '"Segoe UI", "Microsoft YaHei", "PingFang SC", Arial, sans-serif';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
  );
}

function writeU32BE(target: Uint8Array, offset: number, value: number) {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

/**
 * Write or replace the PNG `pHYs` chunk so desktop publishing tools (Word, Illustrator,
 * LaTeX, etc.) honor physical inches at the requested >300 PPI resolution.
 */
export function setPngPpi(png: Uint8Array, ppi: number): Uint8Array<ArrayBuffer> {
  if (!isPng(png)) throw new Error("导出的 PNG 数据无效。");
  if (!Number.isFinite(ppi) || ppi <= 0) throw new Error("导出分辨率必须大于 0。");

  const ppm = Math.round(ppi / 0.0254);
  const physChunk = new Uint8Array(21);
  writeU32BE(physChunk, 0, 9);
  physChunk[4] = 0x70; // p
  physChunk[5] = 0x48; // H
  physChunk[6] = 0x59; // Y
  physChunk[7] = 0x73; // s
  writeU32BE(physChunk, 8, ppm);
  writeU32BE(physChunk, 12, ppm);
  physChunk[16] = 1; // unit: meter
  writeU32BE(physChunk, 17, crc32(physChunk.subarray(4, 17)));

  const keptParts: Uint8Array[] = [png.subarray(0, 8)];
  let inserted = false;
  let offset = 8;

  while (offset + 12 <= png.length) {
    const length = readU32BE(png, offset);
    const total = 12 + length;
    if (offset + total > png.length) break;
    const type = String.fromCharCode(png[offset + 4], png[offset + 5], png[offset + 6], png[offset + 7]);
    if (type !== "pHYs") {
      keptParts.push(png.subarray(offset, offset + total));
    }
    if (type === "IHDR" && !inserted) {
      keptParts.push(physChunk);
      inserted = true;
    }
    offset += total;
  }
  if (!inserted) throw new Error("导出的 PNG 缺少 IHDR 数据块。");

  const totalLen = keptParts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(new ArrayBuffer(totalLen));
  let cursor = 0;
  for (const part of keptParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

export function readPngPpi(png: Uint8Array): { width: number; height: number; ppiX: number; ppiY: number } | null {
  if (!isPng(png)) return null;
  let width = 0;
  let height = 0;
  let ppiX = 0;
  let ppiY = 0;
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = readU32BE(png, offset);
    if (offset + 12 + length > png.length) break;
    const type = String.fromCharCode(png[offset + 4], png[offset + 5], png[offset + 6], png[offset + 7]);
    if (type === "IHDR" && length >= 8) {
      width = readU32BE(png, offset + 8);
      height = readU32BE(png, offset + 12);
    } else if (type === "pHYs" && length >= 9) {
      const xPpm = readU32BE(png, offset + 8);
      const yPpm = readU32BE(png, offset + 12);
      const unit = png[offset + 16];
      if (unit === 1) {
        ppiX = Math.round(xPpm * 0.0254);
        ppiY = Math.round(yPpm * 0.0254);
      }
    }
    offset += 12 + length;
  }
  return width > 0 && height > 0 ? { width, height, ppiX, ppiY } : null;
}

export interface LabelObstacle {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 8-direction greedy label placement avoiding other labels, point symbols, obstacles, and bounds.
 */
export function layoutPointLabels(
  items: LabelCandidate[],
  bounds: { left: number; top: number; right: number; bottom: number },
  dotRadius: number,
  gap = 5,
  obstacles: LabelObstacle[] = [],
): PlacedLabel[] {
  const placed: PlacedLabel[] = [];
  const padding = 2;
  const diagOffset = Math.round((dotRadius + gap) * 0.78);
  const orthoOffset = dotRadius + gap + 2;

  const rectsOverlap = (
    ax: number,
    ay: number,
    aw: number,
    ah: number,
    bx: number,
    by: number,
    bw: number,
    bh: number,
  ) => {
    const ix = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
    const iy = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
    return ix * iy;
  };

  for (const item of items) {
    const candidates = [
      { boxX: item.x + diagOffset, boxY: item.y - diagOffset - item.height }, // NE
      { boxX: item.x + diagOffset, boxY: item.y + diagOffset }, // SE
      { boxX: item.x - diagOffset - item.width, boxY: item.y - diagOffset - item.height }, // NW
      { boxX: item.x - diagOffset - item.width, boxY: item.y + diagOffset }, // SW
      { boxX: item.x - item.width / 2, boxY: item.y - orthoOffset - item.height }, // N
      { boxX: item.x - item.width / 2, boxY: item.y + orthoOffset }, // S
      { boxX: item.x + orthoOffset, boxY: item.y - item.height / 2 }, // E
      { boxX: item.x - orthoOffset - item.width, boxY: item.y - item.height / 2 }, // W
    ];

    let best = candidates[0];
    let bestPenalty = Infinity;

    for (const cand of candidates) {
      const clampedX = Math.max(bounds.left + padding, Math.min(bounds.right - item.width - padding, cand.boxX));
      const clampedY = Math.max(bounds.top + padding, Math.min(bounds.bottom - item.height - padding, cand.boxY));
      let penalty = (Math.abs(clampedX - cand.boxX) + Math.abs(clampedY - cand.boxY)) * 8;

      for (const prev of placed) {
        penalty += rectsOverlap(
          clampedX - padding,
          clampedY - padding,
          item.width + padding * 2,
          item.height + padding * 2,
          prev.boxX,
          prev.boxY,
          prev.width,
          prev.height,
        );
      }
      for (const other of items) {
        if (other.id === item.id) continue;
        penalty += rectsOverlap(
          clampedX,
          clampedY,
          item.width,
          item.height,
          other.x - dotRadius - 2,
          other.y - dotRadius - 2,
          (dotRadius + 2) * 2,
          (dotRadius + 2) * 2,
        ) * 2;
      }
      for (const obstacle of obstacles) {
        penalty += rectsOverlap(
          clampedX - padding,
          clampedY - padding,
          item.width + padding * 2,
          item.height + padding * 2,
          obstacle.x,
          obstacle.y,
          obstacle.width,
          obstacle.height,
        ) * 4;
      }

      if (penalty < bestPenalty) {
        bestPenalty = penalty;
        best = { boxX: clampedX, boxY: clampedY };
      }
      if (penalty === 0) break;
    }

    placed.push({ ...item, boxX: best.boxX, boxY: best.boxY });
  }
  return placed;
}

const MAX_LAT = 85.05112878;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

function mercX(lng: number): number {
  return (lng + 180) / 360;
}

function mercY(lat: number): number {
  const sin = Math.sin((clamp(lat, -MAX_LAT, MAX_LAT) * Math.PI) / 180);
  return 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
}

function invMercX(mx: number): number {
  return mx * 360 - 180;
}

function invMercY(my: number): number {
  const n = Math.PI * (1 - 2 * my);
  return (Math.atan(Math.sinh(n)) * 180) / Math.PI;
}

export function computeExportViewport(
  layers: MapLayers,
  plotW: number,
  plotH: number,
): ExportViewport {
  const coords = [...layers.polygon, ...layers.points.map(p => p.position)];
  const fallback: Position[] = coords.length ? coords : [{ lat: 25.315, lng: 110.42 }];
  const mxs = fallback.map(p => mercX(p.lng));
  const mys = fallback.map(p => mercY(p.lat));

  let mxMin = Math.min(...mxs);
  let mxMax = Math.max(...mxs);
  let myMin = Math.min(...mys);
  let myMax = Math.max(...mys);

  const centerLat = fallback.reduce((s, p) => s + p.lat, 0) / fallback.length;
  const minSpanMerc = 45 / (40_075_016.686 * Math.max(0.1, Math.cos((centerLat * Math.PI) / 180)));
  if (mxMax - mxMin < minSpanMerc) {
    const cx = 0.5 * (mxMin + mxMax);
    mxMin = cx - 0.5 * minSpanMerc;
    mxMax = cx + 0.5 * minSpanMerc;
  }
  if (myMax - myMin < minSpanMerc) {
    const cy = 0.5 * (myMin + myMax);
    myMin = cy - 0.5 * minSpanMerc;
    myMax = cy + 0.5 * minSpanMerc;
  }

  // Add 22% symmetric framing margin
  const padX = (mxMax - mxMin) * 0.22;
  const padY = (myMax - myMin) * 0.22;
  mxMin -= padX;
  mxMax += padX;
  myMin -= padY;
  myMax += padY;

  // Enforce 1:1 conformal aspect ratio matching plotW : plotH
  const spanX = mxMax - mxMin;
  const spanY = myMax - myMin;
  const targetAspect = plotW / plotH;
  if (spanX / spanY < targetAspect) {
    const newSpanX = spanY * targetAspect;
    const extra = 0.5 * (newSpanX - spanX);
    mxMin -= extra;
    mxMax += extra;
  } else {
    const newSpanY = spanX / targetAspect;
    const extra = 0.5 * (newSpanY - spanY);
    myMin -= extra;
    myMax += extra;
  }

  const finalSpanX = mxMax - mxMin;
  const finalSpanY = myMax - myMin;
  return {
    mxMin,
    mxMax,
    myMin,
    myMax,
    west: invMercX(mxMin),
    east: invMercX(mxMax),
    south: invMercY(myMax),
    north: invMercY(myMin),
    project: (pos: Position) => ({
      x: ((mercX(pos.lng) - mxMin) / finalSpanX) * plotW,
      y: ((mercY(pos.lat) - myMin) / finalSpanY) * plotH,
    }),
    unproject: (px: number, py: number) => ({
      lat: invMercY(myMin + (py / plotH) * finalSpanY),
      lng: invMercX(mxMin + (px / plotW) * finalSpanX),
    }),
  };
}

export function formatGeographicCoord(deg: number, axis: "lat" | "lng", decimals: number): string {
  const suffix = axis === "lat" ? (deg >= 0 ? "°N" : "°S") : (deg >= 0 ? "°E" : "°W");
  return `${Math.abs(deg).toFixed(decimals)}${suffix}`;
}

export function niceGeographicTicks(minDeg: number, maxDeg: number, axis: "lat" | "lng", targetCount = 4): GeoTick[] {
  const span = Math.abs(maxDeg - minDeg);
  if (span <= 1e-10) return [];
  const rawStep = span / targetCount;
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const candidates = [1, 2, 2.5, 5, 10].map(m => m * mag);

  let bestStep = candidates[0];
  let bestDiff = Infinity;
  for (const step of candidates) {
    const count = Math.floor(span / step);
    const diff = Math.abs(count - targetCount);
    if (count >= 2 && count <= 6 && diff < bestDiff) {
      bestDiff = diff;
      bestStep = step;
    }
  }

  const decimals = clamp(Math.ceil(-Math.log10(bestStep)) + (bestStep / Math.pow(10, Math.floor(Math.log10(bestStep))) === 2.5 ? 1 : 0), 2, 6);
  const margin = span * 0.05;
  const start = Math.ceil((minDeg + margin) / bestStep) * bestStep;
  const ticks: GeoTick[] = [];
  for (let val = start; val <= maxDeg - margin + 1e-12; val += bestStep) {
    const rounded = Number(val.toFixed(decimals + 2));
    ticks.push({ value: rounded, label: formatGeographicCoord(rounded, axis, decimals) });
  }
  return ticks;
}

export function niceMetricScaleBar(centerLat: number, lngSpanDeg: number, plotW: number): MetricScaleBar {
  const totalMeters = Math.max(1, lngSpanDeg * 111_320 * Math.max(0.1, Math.cos((centerLat * Math.PI) / 180)));
  const metersPerPx = totalMeters / plotW;
  const targetMeters = plotW * 0.18 * metersPerPx;
  const mag = Math.pow(10, Math.floor(Math.log10(targetMeters)));
  const candidates = [1, 2, 5, 10].map(m => m * mag);
  let best = candidates[0];
  let bestErr = Infinity;
  for (const m of candidates) {
    const frac = m / totalMeters;
    const err = Math.abs(frac - 0.18);
    if (frac >= 0.1 && frac <= 0.3 && err < bestErr) {
      bestErr = err;
      best = m;
    }
  }
  const widthPx = best / metersPerPx;
  const label = best >= 1000 ? `${Number((best / 1000).toPrecision(3))} km` : `${Number(best.toPrecision(3))} m`;
  return { meters: best, label, widthPx };
}

async function drawSatelliteBasemap(
  ctx: CanvasRenderingContext2D,
  viewport: ExportViewport,
  plotW: number,
  plotH: number,
  loadTile: (z: number, x: number, y: number) => Promise<ArrayBuffer>,
) {
  const spanX = viewport.mxMax - viewport.mxMin;
  let z = clamp(Math.round(Math.log2(plotW / (256 * spanX))), 2, 20);
  const maxTiles = 64;

  let n = 1 << z;
  let txMin = clamp(Math.floor(viewport.mxMin * n), 0, n - 1);
  let txMax = clamp(Math.floor(viewport.mxMax * n), 0, n - 1);
  let tyMin = clamp(Math.floor(viewport.myMin * n), 0, n - 1);
  let tyMax = clamp(Math.floor(viewport.myMax * n), 0, n - 1);

  while (z > 2 && (txMax - txMin + 1) * (tyMax - tyMin + 1) > maxTiles) {
    z -= 1;
    n = 1 << z;
    txMin = clamp(Math.floor(viewport.mxMin * n), 0, n - 1);
    txMax = clamp(Math.floor(viewport.mxMax * n), 0, n - 1);
    tyMin = clamp(Math.floor(viewport.myMin * n), 0, n - 1);
    tyMax = clamp(Math.floor(viewport.myMax * n), 0, n - 1);
  }

  const jobs: Array<{ tx: number; ty: number }> = [];
  for (let ty = tyMin; ty <= tyMax; ty++) {
    for (let tx = txMin; tx <= txMax; tx++) {
      jobs.push({ tx, ty });
    }
  }

  const results = await Promise.allSettled(
    jobs.map(async ({ tx, ty }) => {
      const buf = await loadTile(z, tx, ty);
      const blob = new Blob([buf]);
      const bitmap = await createImageBitmap(blob);
      return { tx, ty, bitmap };
    }),
  );

  const spanY = viewport.myMax - viewport.myMin;
  for (const res of results) {
    if (res.status !== "fulfilled") continue;
    const { tx, ty, bitmap } = res.value;
    const x0 = ((tx / n - viewport.mxMin) / spanX) * plotW;
    const y0 = ((ty / n - viewport.myMin) / spanY) * plotH;
    const x1 = (((tx + 1) / n - viewport.mxMin) / spanX) * plotW;
    const y1 = (((ty + 1) / n - viewport.myMin) / spanY) * plotH;
    ctx.drawImage(bitmap, x0, y0, x1 - x0 + 0.8, y1 - y0 + 0.8);
    bitmap.close();
  }
}

interface LayoutSpec {
  width: number;
  height: number;
  scale: number;
  plotX: number;
  plotY: number;
  plotW: number;
  plotH: number;
  colorbarX: number;
  colorbarY: number;
  colorbarW: number;
  colorbarH: number;
}

function getLayoutSpec(ppi: ExportPpi): LayoutSpec {
  const width = Math.round(EXPORT_WIDTH_INCHES * ppi);
  const height = Math.round(EXPORT_HEIGHT_INCHES * ppi);
  const s = ppi / 300;
  const plotX = Math.round(256 * s);
  const plotY = Math.round(68 * s);
  const plotW = width - plotX - Math.round(350 * s);
  const plotH = height - plotY - Math.round(182 * s);
  return {
    width,
    height,
    scale: s,
    plotX,
    plotY,
    plotW,
    plotH,
    colorbarX: plotX + plotW + Math.round(64 * s),
    colorbarY: plotY + Math.round(38 * s),
    colorbarW: Math.round(36 * s),
    colorbarH: plotH - Math.round(52 * s),
  };
}

function buildLabelItems(
  layers: MapLayers,
  viewport: ExportViewport,
  measureWidth: (text: string) => number,
  fontPx: number,
  padX: number,
  boxH: number,
): LabelCandidate[] {
  const items: LabelCandidate[] = [];
  for (const pt of layers.points) {
    if (pt.value == null || !Number.isFinite(pt.value)) continue;
    const text = formatConcentrationLabel(pt.value);
    const screen = viewport.project(pt.position);
    items.push({
      id: pt.id,
      x: screen.x,
      y: screen.y,
      text,
      width: measureWidth(text) + padX * 2,
      height: boxH,
    });
  }
  return items;
}

function drawRasterFieldIntoPlot(
  ctx: CanvasRenderingContext2D,
  layers: MapLayers,
  viewport: ExportViewport,
  includeSatellite: boolean,
) {
  if (!layers.raster || layers.polygon.length < 3) return;
  const rasterCanvas = document.createElement("canvas");
  rasterCanvas.width = layers.raster.width;
  rasterCanvas.height = layers.raster.height;
  const rctx = rasterCanvas.getContext("2d");
  if (!rctx) return;
  rctx.putImageData(new ImageData(layers.raster.data, layers.raster.width, layers.raster.height), 0, 0);

  const p0 = viewport.project(layers.raster.origin);
  const p1 = viewport.project(layers.raster.eastS);
  const p2 = viewport.project(layers.raster.northN);
  const a = (p1.x - p0.x) / layers.raster.width;
  const b = (p1.y - p0.y) / layers.raster.width;
  const c = (p2.x - p0.x) / layers.raster.height;
  const d = (p2.y - p0.y) / layers.raster.height;
  if (Math.abs(a * d - b * c) <= 1e-9) return;

  const polyPx = layers.polygon.map(viewport.project);
  ctx.save();
  ctx.beginPath();
  polyPx.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
  ctx.closePath();
  ctx.clip();
  ctx.globalAlpha = includeSatellite ? 0.78 : 0.92;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.transform(a, b, c, d, p0.x, p0.y);
  ctx.drawImage(rasterCanvas, 0, 0);
  ctx.restore();
}

function niceColorbarTicks(min: number, max: number): number[] {
  if (max - min <= 1e-12) return [min];
  return Array.from({ length: 6 }, (_, i) => min + ((max - min) * i) / 5);
}

function cartographicObstacles(
  viewport: ExportViewport,
  plotW: number,
  plotH: number,
  s: number,
): { bar: MetricScaleBar; obstacles: LabelObstacle[] } {
  const nx = plotW - 44 * s;
  const ny = 48 * s;
  const northArrowBox: LabelObstacle = {
    x: nx - 26 * s,
    y: ny - 34 * s,
    width: 52 * s,
    height: 68 * s,
  };
  const centerLat = 0.5 * (viewport.south + viewport.north);
  const bar = niceMetricScaleBar(centerLat, viewport.east - viewport.west, plotW);
  const bx = 22 * s;
  const by = plotH - 28 * s;
  const scaleBarBox: LabelObstacle = {
    x: bx - 10 * s,
    y: by - 28 * s,
    width: bar.widthPx + 28 * s,
    height: 46 * s,
  };
  return { bar, obstacles: [northArrowBox, scaleBarBox] };
}

function buildExportCaption(layers: MapLayers, mode: LayerMode, includeContours: boolean, tail: string): string {
  const includedCount = layers.points.filter(p => !p.simulated && !p.excludedFromSurface).length;
  const simulatedCount = layers.points.filter(p => p.simulated).length;
  const excludedCount = layers.points.filter(p => p.excludedFromSurface).length;
  const snappedCount = layers.points.filter(p => p.snappedToBoundary).length;

  const shapes: string[] = ["● 实测"];
  if (simulatedCount > 0) shapes.push(`◆ 模拟(${simulatedCount})`);
  if (excludedCount > 0) shapes.push(`⊗ 未参与(${excludedCount})`);
  if (snappedCount > 0) shapes.push(`◌ 吸附(${snappedCount})`);

  const parts: string[] = [
    `水域模拟: ${layers.hydrodynamics.regime === "river" ? `流动河道 (Pe=${layers.hydrodynamics.peclet})` : "静水湖库"}`,
  ];
  if (layers.backgroundValue !== null) {
    parts.push(`本底 Cb=${formatConcentrationLabel(layers.backgroundValue)} ${layers.range?.unit ?? ""}`.trim());
  }
  parts.push(`参与计算实测点 n=${includedCount}`);
  parts.push(shapes.join(" "));
  if (mode === "contours" || includeContours) parts.push("叠加等浓度线");
  parts.push(tail);
  return parts.join("  ·  ");
}

/**
 * Render the complete publication-grade >300 PPI figure onto an offscreen Canvas
 * and embed the exact physical `pHYs` DPI chunk into the PNG byte stream.
 */
export async function renderScientificMapPng(options: ScientificExportOptions): Promise<Uint8Array<ArrayBuffer>> {
  const { layers, mode, ppi, includeSatellite, includeContours, showValues } = options;
  const layout = getLayoutSpec(ppi);
  const { width, height, scale: s, plotX, plotY, plotW, plotH } = layout;
  const viewport = computeExportViewport(layers, plotW, plotH);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建科研导出画布。");

  // White paper background
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  // Plot area background + satellite + grid + heatmap
  ctx.save();
  ctx.translate(plotX, plotY);
  ctx.beginPath();
  ctx.rect(0, 0, plotW, plotH);
  ctx.clip();

  ctx.fillStyle = "#f4f7f9";
  ctx.fillRect(0, 0, plotW, plotH);

  if (includeSatellite) {
    await drawSatelliteBasemap(ctx, viewport, plotW, plotH, options.tileLoader ?? readSatelliteTile);
  }

  const lonTicks = niceGeographicTicks(viewport.west, viewport.east, "lng", 4);
  const latTicks = niceGeographicTicks(viewport.south, viewport.north, "lat", 4);

  // Subtle coordinate graticule when no satellite or low-contrast background
  if (!includeSatellite) {
    ctx.strokeStyle = "#e1e8ed";
    ctx.lineWidth = 1.2 * s;
    for (const tick of lonTicks) {
      const gx = viewport.project({ lat: viewport.south, lng: tick.value }).x;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, plotH);
      ctx.stroke();
    }
    for (const tick of latTicks) {
      const gy = viewport.project({ lat: tick.value, lng: viewport.west }).y;
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(plotW, gy);
      ctx.stroke();
    }
  }

  if (mode !== "points") {
    drawRasterFieldIntoPlot(ctx, layers, viewport, includeSatellite);
  }

  const polyPx = layers.polygon.map(viewport.project);
  const hasPoly = polyPx.length >= 3;

  // Isolines
  if ((mode === "contours" || includeContours) && layers.contours.length > 0 && hasPoly) {
    ctx.save();
    ctx.beginPath();
    polyPx.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
    ctx.closePath();
    ctx.clip();
    ctx.lineCap = "round";
    for (const contour of layers.contours) {
      if (!contour.segments.length) continue;
      ctx.beginPath();
      for (const [a, b] of contour.segments) {
        const pa = viewport.project(a);
        const pb = viewport.project(b);
        ctx.moveTo(pa.x, pa.y);
        ctx.lineTo(pb.x, pb.y);
      }
      ctx.lineWidth = 4.2 * s;
      ctx.strokeStyle = "#192b36";
      ctx.stroke();
      ctx.lineWidth = 2.2 * s;
      ctx.strokeStyle = contour.color;
      ctx.stroke();
    }
    ctx.restore();
  }

  // Water polygon shoreline
  if (hasPoly) {
    ctx.save();
    ctx.beginPath();
    polyPx.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
    ctx.closePath();
    if (mode === "points") {
      ctx.fillStyle = "rgba(20, 125, 154, 0.10)";
      ctx.fill();
    }
    ctx.lineJoin = "round";
    ctx.lineWidth = 3.4 * s;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.88)";
    ctx.stroke();
    ctx.lineWidth = 1.8 * s;
    ctx.strokeStyle = "#0e6983";
    ctx.stroke();
    ctx.restore();
  }

  // Flow direction arrow
  if (layers.flowVector && hasPoly) {
    const from = viewport.project(layers.flowVector.start);
    const to = viewport.project(layers.flowVector.end);
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len = Math.hypot(dx, dy);
    if (len >= 12 * s) {
      const ux = dx / len;
      const uy = dy / len;
      const head = Math.min(18 * s, Math.max(10 * s, len * 0.25));
      const ang = Math.PI / 6;
      const w1 = { x: to.x - head * (ux * Math.cos(ang) - uy * Math.sin(ang)), y: to.y - head * (uy * Math.cos(ang) + ux * Math.sin(ang)) };
      const w2 = { x: to.x - head * (ux * Math.cos(ang) + uy * Math.sin(ang)), y: to.y - head * (uy * Math.cos(ang) - ux * Math.sin(ang)) };
      const drawVec = () => {
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
        ctx.moveTo(w1.x, w1.y);
        ctx.lineTo(to.x, to.y);
        ctx.lineTo(w2.x, w2.y);
        ctx.stroke();
      };
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = 5.4 * s;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
      drawVec();
      ctx.lineWidth = 2.6 * s;
      ctx.strokeStyle = "#0e6983";
      drawVec();
      ctx.restore();
    }
  }

  // Sample points
  const dotR = 8 * s;
  for (const pt of layers.points) {
    const p = viewport.project(pt.position);
    ctx.save();
    if (pt.snappedToBoundary) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, dotR + 4 * s, 0, 2 * Math.PI);
      ctx.setLineDash([4 * s, 3 * s]);
      ctx.lineWidth = 1.8 * s;
      ctx.strokeStyle = "#147d9a";
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (pt.excludedFromSurface) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, dotR, 0, 2 * Math.PI);
      ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
      ctx.fill();
      ctx.setLineDash([3 * s, 2.2 * s]);
      ctx.lineWidth = 2.2 * s;
      ctx.strokeStyle = "#5d6e78";
      ctx.stroke();
      ctx.setLineDash([]);
      const c = dotR * 0.55;
      ctx.beginPath();
      ctx.moveTo(p.x - c, p.y - c);
      ctx.lineTo(p.x + c, p.y + c);
      ctx.moveTo(p.x + c, p.y - c);
      ctx.lineTo(p.x - c, p.y + c);
      ctx.lineWidth = 1.8 * s;
      ctx.strokeStyle = "#5d6e78";
      ctx.stroke();
    } else if (pt.simulated) {
      const dr = dotR * 1.15;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - dr);
      ctx.lineTo(p.x + dr, p.y);
      ctx.lineTo(p.x, p.y + dr);
      ctx.lineTo(p.x - dr, p.y);
      ctx.closePath();
      ctx.fillStyle = "#a7772c";
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2.6 * s;
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(p.x, p.y, dotR, 0, 2 * Math.PI);
      ctx.fillStyle = pt.color;
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2.6 * s;
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  const { bar: scaleBar, obstacles } = cartographicObstacles(viewport, plotW, plotH, s);

  // Concentration value labels (controlled by showValues toggle)
  if (showValues) {
    const labelFontPx = Math.round(19 * s);
    ctx.font = `600 ${labelFontPx}px ${EXPORT_FONT_FAMILY}`;
    const labelPadX = Math.round(7 * s);
    const labelBoxH = Math.round(28 * s);
    const items = buildLabelItems(layers, viewport, text => ctx.measureText(text).width, labelFontPx, labelPadX, labelBoxH);
    const placed = layoutPointLabels(items, { left: 6 * s, top: 6 * s, right: plotW - 6 * s, bottom: plotH - 6 * s }, dotR, 5 * s, obstacles);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    for (const lbl of placed) {
      ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
      ctx.strokeStyle = "#53646f";
      ctx.lineWidth = 1.2 * s;
      ctx.beginPath();
      ctx.roundRect(lbl.boxX, lbl.boxY, lbl.width, lbl.height, 4 * s);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#1e2a32";
      ctx.fillText(lbl.text, lbl.boxX + labelPadX, lbl.boxY + lbl.height / 2 + 0.5 * s);
    }
  }

  // North arrow (top-right inside plot)
  {
    const nx = plotW - 44 * s;
    const ny = 48 * s;
    ctx.save();
    ctx.fillStyle = "rgba(255, 255, 255, 0.86)";
    ctx.strokeStyle = "#b9c5cc";
    ctx.lineWidth = 1.2 * s;
    ctx.beginPath();
    ctx.roundRect(nx - 26 * s, ny - 34 * s, 52 * s, 68 * s, 5 * s);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "#1e2a32";
    ctx.font = `700 ${Math.round(18 * s)}px ${EXPORT_FONT_FAMILY}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("N", nx, ny - 21 * s);

    // Left half black, right half white classic cartographic needle
    ctx.beginPath();
    ctx.moveTo(nx, ny - 9 * s);
    ctx.lineTo(nx - 10 * s, ny + 22 * s);
    ctx.lineTo(nx, ny + 15 * s);
    ctx.closePath();
    ctx.fillStyle = "#1e2a32";
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(nx, ny - 9 * s);
    ctx.lineTo(nx + 10 * s, ny + 22 * s);
    ctx.lineTo(nx, ny + 15 * s);
    ctx.closePath();
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#1e2a32";
    ctx.lineWidth = 1.4 * s;
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // Metric alternating scale bar (bottom-left inside plot)
  {
    const bar = scaleBar;
    const bx = 22 * s;
    const by = plotH - 28 * s;
    const barH = 10 * s;
    ctx.save();
    ctx.fillStyle = "rgba(255, 255, 255, 0.88)";
    ctx.strokeStyle = "#b9c5cc";
    ctx.lineWidth = 1.2 * s;
    ctx.beginPath();
    ctx.roundRect(bx - 10 * s, by - 28 * s, bar.widthPx + 28 * s, 46 * s, 5 * s);
    ctx.fill();
    ctx.stroke();

    const segs = 4;
    const segW = bar.widthPx / segs;
    for (let k = 0; k < segs; k++) {
      ctx.fillStyle = k % 2 === 0 ? "#1e2a32" : "#ffffff";
      ctx.fillRect(bx + k * segW, by, segW, barH);
    }
    ctx.strokeStyle = "#1e2a32";
    ctx.lineWidth = 1.4 * s;
    ctx.strokeRect(bx, by, bar.widthPx, barH);

    ctx.fillStyle = "#1e2a32";
    ctx.font = `600 ${Math.round(17 * s)}px ${EXPORT_FONT_FAMILY}`;
    ctx.textBaseline = "bottom";
    ctx.textAlign = "left";
    ctx.fillText("0", bx, by - 4 * s);
    ctx.textAlign = "right";
    ctx.fillText(bar.label, bx + bar.widthPx, by - 4 * s);
    ctx.restore();
  }

  ctx.restore(); // end plot clip

  // Scientific neatline frame & 4-sided geographic coordinate ticks
  ctx.strokeStyle = "#1e2a32";
  ctx.lineWidth = 2.2 * s;
  ctx.strokeRect(plotX, plotY, plotW, plotH);

  const tickLen = 9 * s;
  const tickFontPx = Math.round(19 * s);
  ctx.font = `400 ${tickFontPx}px ${EXPORT_FONT_FAMILY}`;
  ctx.fillStyle = "#1e2a32";
  ctx.lineWidth = 1.6 * s;

  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (const tick of lonTicks) {
    const gx = plotX + viewport.project({ lat: viewport.south, lng: tick.value }).x;
    ctx.beginPath();
    ctx.moveTo(gx, plotY + plotH);
    ctx.lineTo(gx, plotY + plotH + tickLen);
    ctx.moveTo(gx, plotY);
    ctx.lineTo(gx, plotY + tickLen * 0.7);
    ctx.stroke();
    ctx.fillText(tick.label, gx, plotY + plotH + tickLen + 5 * s);
  }

  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (const tick of latTicks) {
    const gy = plotY + viewport.project({ lat: tick.value, lng: viewport.west }).y;
    ctx.beginPath();
    ctx.moveTo(plotX, gy);
    ctx.lineTo(plotX - tickLen, gy);
    ctx.moveTo(plotX + plotW, gy);
    ctx.lineTo(plotX + plotW - tickLen * 0.7, gy);
    ctx.stroke();
    ctx.fillText(tick.label, plotX - tickLen - 6 * s, gy);
  }

  // Vertical scientific colorbar on the right
  if (layers.range) {
    const { colorbarX, colorbarY, colorbarW, colorbarH } = layout;
    const grad = ctx.createLinearGradient(0, colorbarY + colorbarH, 0, colorbarY);
    COLOR_STOPS.forEach((rgb, i) => {
      grad.addColorStop(i / (COLOR_STOPS.length - 1), `rgb(${rgb.join(",")})`);
    });
    ctx.fillStyle = grad;
    ctx.fillRect(colorbarX, colorbarY, colorbarW, colorbarH);
    ctx.strokeStyle = "#1e2a32";
    ctx.lineWidth = 1.6 * s;
    ctx.strokeRect(colorbarX, colorbarY, colorbarW, colorbarH);

    const cTicks = niceColorbarTicks(layers.range.min, layers.range.max);
    ctx.fillStyle = "#1e2a32";
    ctx.font = `400 ${Math.round(19 * s)}px ${EXPORT_FONT_FAMILY}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (const val of cTicks) {
      const frac = layers.range.max === layers.range.min
        ? 0.5
        : (val - layers.range.min) / (layers.range.max - layers.range.min);
      const ty = colorbarY + colorbarH * (1 - frac);
      ctx.beginPath();
      ctx.moveTo(colorbarX + colorbarW, ty);
      ctx.lineTo(colorbarX + colorbarW + 7 * s, ty);
      ctx.stroke();
      ctx.fillText(formatConcentrationLabel(val), colorbarX + colorbarW + 12 * s, ty);
    }

    const headerLabel = layers.analyte
      ? `${layers.analyte} (${layers.range.unit})`
      : `浓度 (${layers.range.unit})`;
    ctx.font = `700 ${Math.round(21 * s)}px ${EXPORT_FONT_FAMILY}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "bottom";
    ctx.fillText(headerLabel, colorbarX, colorbarY - 12 * s);
  }

  // Compact footer caption (metadata & legend note)
  {
    const caption = buildExportCaption(layers, mode, includeContours, `${ppi} PPI`);
    ctx.fillStyle = "#53646f";
    ctx.font = `400 ${Math.round(18 * s)}px ${EXPORT_FONT_FAMILY}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(caption, plotX, plotY + plotH + 54 * s);
  }

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error("PNG 编码失败。"))), "image/png");
  });
  const rawBytes = new Uint8Array(await blob.arrayBuffer());
  return setPngPpi(rawBytes, ppi);
}

const escapeXml = (text: string) => text.replace(/[<>&"']/g, ch => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[ch]!);

/**
 * Render a hybrid vector SVG figure (rasterized basemap + PDE heatmap embedded at exact
 * coordinates; neatline, ticks, contours, points, labels, north arrow, scale bar, and
 * colorbar emitted as lossless vector primitives) at 8 × 5.6 in physical dimensions.
 */
export async function renderScientificMapSvg(options: ScientificExportOptions): Promise<string> {
  const { layers, mode, ppi, includeSatellite, includeContours, showValues } = options;
  const layout = getLayoutSpec(ppi);
  const { width, height, scale: s, plotX, plotY, plotW, plotH, colorbarX, colorbarY, colorbarW, colorbarH } = layout;
  const viewport = computeExportViewport(layers, plotW, plotH);

  // Render raster layer (basemap + PDE heatmap) to embedded PNG inside plotRect
  let embeddedRasterHref = "";
  if (typeof document !== "undefined") {
    const plotCanvas = document.createElement("canvas");
    plotCanvas.width = plotW;
    plotCanvas.height = plotH;
    const pctx = plotCanvas.getContext("2d");
    if (pctx) {
      pctx.fillStyle = "#f4f7f9";
      pctx.fillRect(0, 0, plotW, plotH);
      if (includeSatellite) {
        await drawSatelliteBasemap(pctx, viewport, plotW, plotH, options.tileLoader ?? readSatelliteTile);
      }
      if (mode !== "points") {
        drawRasterFieldIntoPlot(pctx, layers, viewport, includeSatellite);
      }
      embeddedRasterHref = plotCanvas.toDataURL("image/png");
    }
  }

  const lonTicks = niceGeographicTicks(viewport.west, viewport.east, "lng", 4);
  const latTicks = niceGeographicTicks(viewport.south, viewport.north, "lat", 4);
  const parts: string[] = [];

  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${EXPORT_WIDTH_INCHES}in" height="${EXPORT_HEIGHT_INCHES}in" viewBox="0 0 ${width} ${height}" font-family=${JSON.stringify(EXPORT_FONT_FAMILY)}>`,
    `<defs>`,
    `<clipPath id="plot-clip"><rect x="0" y="0" width="${plotW}" height="${plotH}"/></clipPath>`,
  );

  const polyPx = layers.polygon.map(viewport.project);
  const hasPoly = polyPx.length >= 3;
  const polyPointsAttr = polyPx.map(pt => `${pt.x.toFixed(2)},${pt.y.toFixed(2)}`).join(" ");
  if (hasPoly) {
    parts.push(`<clipPath id="water-clip"><polygon points="${polyPointsAttr}"/></clipPath>`);
  }

  parts.push(
    `<linearGradient id="cbar-grad" x1="0" y1="1" x2="0" y2="0">`,
    ...COLOR_STOPS.map((rgb, i) => `<stop offset="${((i / (COLOR_STOPS.length - 1)) * 100).toFixed(1)}%" stop-color="rgb(${rgb.join(",")})"/>`),
    `</linearGradient>`,
    `</defs>`,
    `<rect width="100%" height="100%" fill="#ffffff"/>`,
    `<g transform="translate(${plotX},${plotY})" clip-path="url(#plot-clip)">`,
    `<rect width="${plotW}" height="${plotH}" fill="#f4f7f9"/>`,
  );

  if (embeddedRasterHref) {
    parts.push(`<image x="0" y="0" width="${plotW}" height="${plotH}" href="${embeddedRasterHref}"/>`);
  }

  if (!includeSatellite) {
    for (const tick of lonTicks) {
      const gx = viewport.project({ lat: viewport.south, lng: tick.value }).x.toFixed(2);
      parts.push(`<line x1="${gx}" y1="0" x2="${gx}" y2="${plotH}" stroke="#e1e8ed" stroke-width="${(1.2 * s).toFixed(2)}"/>`);
    }
    for (const tick of latTicks) {
      const gy = viewport.project({ lat: tick.value, lng: viewport.west }).y.toFixed(2);
      parts.push(`<line x1="0" y1="${gy}" x2="${plotW}" y2="${gy}" stroke="#e1e8ed" stroke-width="${(1.2 * s).toFixed(2)}"/>`);
    }
  }

  // Isolines
  if ((mode === "contours" || includeContours) && layers.contours.length > 0 && hasPoly) {
    parts.push(`<g clip-path="url(#water-clip)" fill="none" stroke-linecap="round">`);
    for (const contour of layers.contours) {
      if (!contour.segments.length) continue;
      const dAttr = contour.segments
        .map(([a, b]) => {
          const pa = viewport.project(a);
          const pb = viewport.project(b);
          return `M${pa.x.toFixed(2)},${pa.y.toFixed(2)}L${pb.x.toFixed(2)},${pb.y.toFixed(2)}`;
        })
        .join("");
      parts.push(
        `<path d="${dAttr}" stroke="#192b36" stroke-width="${(4.2 * s).toFixed(2)}"/>`,
        `<path d="${dAttr}" stroke="${contour.color}" stroke-width="${(2.2 * s).toFixed(2)}"/>`,
      );
    }
    parts.push(`</g>`);
  }

  // Water boundary
  if (hasPoly) {
    const fillAttr = mode === "points" ? `rgba(20, 125, 154, 0.10)` : "none";
    parts.push(
      `<polygon points="${polyPointsAttr}" fill="${fillAttr}" stroke="rgba(255,255,255,0.88)" stroke-width="${(3.4 * s).toFixed(2)}" stroke-linejoin="round"/>`,
      `<polygon points="${polyPointsAttr}" fill="none" stroke="#0e6983" stroke-width="${(1.8 * s).toFixed(2)}" stroke-linejoin="round"/>`,
    );
  }

  // Flow vector arrow
  if (layers.flowVector && hasPoly) {
    const from = viewport.project(layers.flowVector.start);
    const to = viewport.project(layers.flowVector.end);
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len = Math.hypot(dx, dy);
    if (len >= 12 * s) {
      const ux = dx / len;
      const uy = dy / len;
      const head = Math.min(18 * s, Math.max(10 * s, len * 0.25));
      const ang = Math.PI / 6;
      const w1x = (to.x - head * (ux * Math.cos(ang) - uy * Math.sin(ang))).toFixed(2);
      const w1y = (to.y - head * (uy * Math.cos(ang) + ux * Math.sin(ang))).toFixed(2);
      const w2x = (to.x - head * (ux * Math.cos(ang) + uy * Math.sin(ang))).toFixed(2);
      const w2y = (to.y - head * (uy * Math.cos(ang) - ux * Math.sin(ang))).toFixed(2);
      const pathD = `M${from.x.toFixed(2)},${from.y.toFixed(2)}L${to.x.toFixed(2)},${to.y.toFixed(2)}M${w1x},${w1y}L${to.x.toFixed(2)},${to.y.toFixed(2)}L${w2x},${w2y}`;
      parts.push(
        `<path d="${pathD}" fill="none" stroke="rgba(255,255,255,0.92)" stroke-width="${(5.4 * s).toFixed(2)}" stroke-linecap="round" stroke-linejoin="round"/>`,
        `<path d="${pathD}" fill="none" stroke="#0e6983" stroke-width="${(2.6 * s).toFixed(2)}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }
  }

  // Sample points
  const dotR = 8 * s;
  for (const pt of layers.points) {
    const p = viewport.project(pt.position);
    if (pt.snappedToBoundary) {
      parts.push(
        `<circle cx="${p.x.toFixed(2)}" cy="${p.y.toFixed(2)}" r="${(dotR + 4 * s).toFixed(2)}" fill="none" stroke="#147d9a" stroke-width="${(1.8 * s).toFixed(2)}" stroke-dasharray="${(4 * s).toFixed(1)} ${(3 * s).toFixed(1)}"/>`,
      );
    }
    if (pt.excludedFromSurface) {
      const c = dotR * 0.55;
      parts.push(
        `<circle cx="${p.x.toFixed(2)}" cy="${p.y.toFixed(2)}" r="${dotR.toFixed(2)}" fill="rgba(255,255,255,0.92)" stroke="#5d6e78" stroke-width="${(2.2 * s).toFixed(2)}" stroke-dasharray="${(3 * s).toFixed(1)} ${(2.2 * s).toFixed(1)}"/>`,
        `<path d="M${(p.x - c).toFixed(2)},${(p.y - c).toFixed(2)}L${(p.x + c).toFixed(2)},${(p.y + c).toFixed(2)}M${(p.x + c).toFixed(2)},${(p.y - c).toFixed(2)}L${(p.x - c).toFixed(2)},${(p.y + c).toFixed(2)}" fill="none" stroke="#5d6e78" stroke-width="${(1.8 * s).toFixed(2)}"/>`,
      );
    } else if (pt.simulated) {
      const dr = dotR * 1.15;
      parts.push(
        `<polygon points="${p.x.toFixed(2)},${(p.y - dr).toFixed(2)} ${(p.x + dr).toFixed(2)},${p.y.toFixed(2)} ${p.x.toFixed(2)},${(p.y + dr).toFixed(2)} ${(p.x - dr).toFixed(2)},${p.y.toFixed(2)}" fill="#a7772c" stroke="#ffffff" stroke-width="${(2.6 * s).toFixed(2)}"/>`,
      );
    } else {
      parts.push(
        `<circle cx="${p.x.toFixed(2)}" cy="${p.y.toFixed(2)}" r="${dotR.toFixed(2)}" fill="${pt.color}" stroke="#ffffff" stroke-width="${(2.6 * s).toFixed(2)}"/>`,
      );
    }
  }

  const { bar: scaleBar, obstacles } = cartographicObstacles(viewport, plotW, plotH, s);

  // Concentration value labels
  if (showValues) {
    const labelFontPx = Math.round(19 * s);
    const labelPadX = Math.round(7 * s);
    const labelBoxH = Math.round(28 * s);
    const items = buildLabelItems(layers, viewport, text => text.length * labelFontPx * 0.58, labelFontPx, labelPadX, labelBoxH);
    const placed = layoutPointLabels(items, { left: 6 * s, top: 6 * s, right: plotW - 6 * s, bottom: plotH - 6 * s }, dotR, 5 * s, obstacles);
    for (const lbl of placed) {
      parts.push(
        `<rect x="${lbl.boxX.toFixed(2)}" y="${lbl.boxY.toFixed(2)}" width="${lbl.width.toFixed(2)}" height="${lbl.height.toFixed(2)}" rx="${(4 * s).toFixed(2)}" fill="rgba(255,255,255,0.92)" stroke="#53646f" stroke-width="${(1.2 * s).toFixed(2)}"/>`,
        `<text x="${(lbl.boxX + labelPadX).toFixed(2)}" y="${(lbl.boxY + lbl.height / 2 + 0.5 * s).toFixed(2)}" font-size="${labelFontPx}" font-weight="600" fill="#1e2a32" dominant-baseline="central">${escapeXml(lbl.text)}</text>`,
      );
    }
  }

  // Vector North arrow
  {
    const nx = plotW - 44 * s;
    const ny = 48 * s;
    parts.push(
      `<rect x="${(nx - 26 * s).toFixed(2)}" y="${(ny - 34 * s).toFixed(2)}" width="${(52 * s).toFixed(2)}" height="${(68 * s).toFixed(2)}" rx="${(5 * s).toFixed(2)}" fill="rgba(255,255,255,0.86)" stroke="#b9c5cc" stroke-width="${(1.2 * s).toFixed(2)}"/>`,
      `<text x="${nx.toFixed(2)}" y="${(ny - 21 * s).toFixed(2)}" font-size="${Math.round(18 * s)}" font-weight="700" fill="#1e2a32" text-anchor="middle" dominant-baseline="central">N</text>`,
      `<polygon points="${nx.toFixed(2)},${(ny - 9 * s).toFixed(2)} ${(nx - 10 * s).toFixed(2)},${(ny + 22 * s).toFixed(2)} ${nx.toFixed(2)},${(ny + 15 * s).toFixed(2)}" fill="#1e2a32"/>`,
      `<polygon points="${nx.toFixed(2)},${(ny - 9 * s).toFixed(2)} ${(nx + 10 * s).toFixed(2)},${(ny + 22 * s).toFixed(2)} ${nx.toFixed(2)},${(ny + 15 * s).toFixed(2)}" fill="#ffffff" stroke="#1e2a32" stroke-width="${(1.4 * s).toFixed(2)}"/>`,
    );
  }

  // Vector Metric Scale Bar
  {
    const bar = scaleBar;
    const bx = 22 * s;
    const by = plotH - 28 * s;
    const barH = 10 * s;
    const segW = bar.widthPx / 4;
    parts.push(
      `<rect x="${(bx - 10 * s).toFixed(2)}" y="${(by - 28 * s).toFixed(2)}" width="${(bar.widthPx + 28 * s).toFixed(2)}" height="${(46 * s).toFixed(2)}" rx="${(5 * s).toFixed(2)}" fill="rgba(255,255,255,0.88)" stroke="#b9c5cc" stroke-width="${(1.2 * s).toFixed(2)}"/>`,
    );
    for (let k = 0; k < 4; k++) {
      parts.push(
        `<rect x="${(bx + k * segW).toFixed(2)}" y="${by.toFixed(2)}" width="${segW.toFixed(2)}" height="${barH.toFixed(2)}" fill="${k % 2 === 0 ? "#1e2a32" : "#ffffff"}"/>`,
      );
    }
    parts.push(
      `<rect x="${bx.toFixed(2)}" y="${by.toFixed(2)}" width="${bar.widthPx.toFixed(2)}" height="${barH.toFixed(2)}" fill="none" stroke="#1e2a32" stroke-width="${(1.4 * s).toFixed(2)}"/>`,
      `<text x="${bx.toFixed(2)}" y="${(by - 4 * s).toFixed(2)}" font-size="${Math.round(17 * s)}" font-weight="600" fill="#1e2a32" text-anchor="start">0</text>`,
      `<text x="${(bx + bar.widthPx).toFixed(2)}" y="${(by - 4 * s).toFixed(2)}" font-size="${Math.round(17 * s)}" font-weight="600" fill="#1e2a32" text-anchor="end">${escapeXml(bar.label)}</text>`,
    );
  }

  parts.push(`</g>`);

  // Neatline frame & ticks
  parts.push(`<rect x="${plotX}" y="${plotY}" width="${plotW}" height="${plotH}" fill="none" stroke="#1e2a32" stroke-width="${(2.2 * s).toFixed(2)}"/>`);
  const tickLen = 9 * s;
  const tickFontPx = Math.round(19 * s);
  for (const tick of lonTicks) {
    const gx = (plotX + viewport.project({ lat: viewport.south, lng: tick.value }).x).toFixed(2);
    parts.push(
      `<line x1="${gx}" y1="${plotY + plotH}" x2="${gx}" y2="${(plotY + plotH + tickLen).toFixed(2)}" stroke="#1e2a32" stroke-width="${(1.6 * s).toFixed(2)}"/>`,
      `<line x1="${gx}" y1="${plotY}" x2="${gx}" y2="${(plotY + tickLen * 0.7).toFixed(2)}" stroke="#1e2a32" stroke-width="${(1.6 * s).toFixed(2)}"/>`,
      `<text x="${gx}" y="${(plotY + plotH + tickLen + 20 * s).toFixed(2)}" font-size="${tickFontPx}" fill="#1e2a32" text-anchor="middle">${escapeXml(tick.label)}</text>`,
    );
  }
  for (const tick of latTicks) {
    const gy = (plotY + viewport.project({ lat: tick.value, lng: viewport.west }).y).toFixed(2);
    parts.push(
      `<line x1="${plotX}" y1="${gy}" x2="${(plotX - tickLen).toFixed(2)}" y2="${gy}" stroke="#1e2a32" stroke-width="${(1.6 * s).toFixed(2)}"/>`,
      `<line x1="${plotX + plotW}" y1="${gy}" x2="${(plotX + plotW - tickLen * 0.7).toFixed(2)}" y2="${gy}" stroke="#1e2a32" stroke-width="${(1.6 * s).toFixed(2)}"/>`,
      `<text x="${(plotX - tickLen - 6 * s).toFixed(2)}" y="${gy}" font-size="${tickFontPx}" fill="#1e2a32" text-anchor="end" dominant-baseline="central">${escapeXml(tick.label)}</text>`,
    );
  }

  // Vector colorbar
  if (layers.range) {
    parts.push(
      `<rect x="${colorbarX}" y="${colorbarY}" width="${colorbarW}" height="${colorbarH}" fill="url(#cbar-grad)" stroke="#1e2a32" stroke-width="${(1.6 * s).toFixed(2)}"/>`,
    );
    const cTicks = niceColorbarTicks(layers.range.min, layers.range.max);
    for (const val of cTicks) {
      const frac = layers.range.max === layers.range.min
        ? 0.5
        : (val - layers.range.min) / (layers.range.max - layers.range.min);
      const ty = (colorbarY + colorbarH * (1 - frac)).toFixed(2);
      parts.push(
        `<line x1="${colorbarX + colorbarW}" y1="${ty}" x2="${(colorbarX + colorbarW + 7 * s).toFixed(2)}" y2="${ty}" stroke="#1e2a32" stroke-width="${(1.6 * s).toFixed(2)}"/>`,
        `<text x="${(colorbarX + colorbarW + 12 * s).toFixed(2)}" y="${ty}" font-size="${Math.round(19 * s)}" fill="#1e2a32" dominant-baseline="central">${escapeXml(formatConcentrationLabel(val))}</text>`,
      );
    }
    const headerLabel = layers.analyte
      ? `${layers.analyte} (${layers.range.unit})`
      : `浓度 (${layers.range.unit})`;
    parts.push(
      `<text x="${colorbarX}" y="${(colorbarY - 14 * s).toFixed(2)}" font-size="${Math.round(21 * s)}" font-weight="700" fill="#1e2a32">${escapeXml(headerLabel)}</text>`,
    );
  }

  // Caption
  const caption = buildExportCaption(
    layers,
    mode,
    includeContours,
    `${EXPORT_WIDTH_INCHES}×${EXPORT_HEIGHT_INCHES} in · 矢量导出`,
  );
  parts.push(
    `<text x="${plotX}" y="${(plotY + plotH + 68 * s).toFixed(2)}" font-size="${Math.round(18 * s)}" fill="#53646f">${escapeXml(caption)}</text>`,
    `</svg>`,
  );
  return parts.join("");
}

export async function saveScientificMapFigure(
  options: ScientificExportOptions,
  stem: string,
  desktop: boolean,
): Promise<{ saved: boolean; path?: string }> {
  let targetPath: string | null = null;
  if (desktop) {
    const { chooseMapFigurePath, writeMapExport } = await import("./bridge");
    targetPath = await chooseMapFigurePath(stem, options.format);
    if (!targetPath) return { saved: false };
    const bytes = options.format === "png"
      ? await renderScientificMapPng(options)
      : new TextEncoder().encode(await renderScientificMapSvg(options));
    const res = await writeMapExport(targetPath, bytes);
    return { saved: true, path: res.path };
  }

  const bytes = options.format === "png"
    ? await renderScientificMapPng(options)
    : new TextEncoder().encode(await renderScientificMapSvg(options));
  const mime = options.format === "svg" ? "image/svg+xml" : "image/png";
  const safeStem = stem.replace(/[\\/:*?"<>|]/g, "_").trim() || "water_distribution";
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${safeStem}_map_${options.ppi}ppi.${options.format}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { saved: true, path: link.download };
}
