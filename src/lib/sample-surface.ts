import type { SamplingRecord } from "../types";
import { samplePosition, surfaceEligible } from "./sampling";

export type Position = { lat: number; lng: number };
export type LayerMode = "points" | "heat" | "contours";
export type WaterRegime = "river" | "lake";

export interface WaterHydrodynamics {
  regime: WaterRegime;
  flowAngleDeg: number;
  peclet: number;
  anisotropy: number;
  decayRate: number;
  backgroundMode: "auto" | "custom";
  backgroundConcentration: number | null;
}

export interface WaterDomainConfig {
  polygon: Position[];
  hydrodynamics?: Partial<WaterHydrodynamics>;
}

export interface SurfaceRaster {
  width: number;
  height: number;
  data: Uint8ClampedArray<ArrayBuffer>;
  origin: Position;
  eastS: Position;
  northN: Position;
}

type Range = { min: number; max: number; unit: string };
type Contour = { value: number; color: string; segments: [Position, Position][] };
type XY = { x: number; y: number };
type ObservationXY = XY & { value: number; index: number };

export interface SurfaceField {
  ns: number;
  nn: number;
  s0: number;
  n0: number;
  h: number;
  es: XY;
  en: XY;
  lat0: number;
  lng0: number;
  sx: number;
  sy: number;
  polyXY: XY[];
  values: Float64Array;
  min: number;
  max: number;
}

export interface MapPoint {
  id: number;
  name: string;
  position: Position;
  value: number | null;
  unit: string;
  color: string;
  simulated: boolean;
  snappedToBoundary: boolean;
  excludedFromSurface: boolean;
}

export interface MapLayers {
  points: MapPoint[];
  range: Range | null;
  analyte: string;
  polygon: Position[];
  raster: SurfaceRaster | null;
  surfaceField: SurfaceField | null;
  contours: Contour[];
  hydrodynamics: WaterHydrodynamics;
  flowVector: { start: Position; end: Position } | null;
  backgroundValue: number | null;
  snappedCount: number;
  excludedCount: number;
  message: string;
}

export const DEFAULT_HYDRODYNAMICS: WaterHydrodynamics = {
  regime: "river",
  flowAngleDeg: 45,
  peclet: 8,
  anisotropy: 6,
  decayRate: 0.25,
  backgroundMode: "auto",
  backgroundConcentration: null,
};

const SNAP_TOLERANCE_METERS = 8;
const STOPS = [[68, 34, 138], [44, 111, 172], [32, 163, 151], [126, 199, 94], [251, 221, 88]];
export const concentrationGradient = `linear-gradient(to right, ${STOPS.map(rgb => `rgb(${rgb.join(",")})`).join(",")})`;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function normalizeHydrodynamics(patch?: Partial<WaterHydrodynamics> | null): WaterHydrodynamics {
  const regime: WaterRegime = patch?.regime === "lake" ? "lake" : "river";
  const rawAngle = typeof patch?.flowAngleDeg === "number" && Number.isFinite(patch.flowAngleDeg)
    ? patch.flowAngleDeg
    : DEFAULT_HYDRODYNAMICS.flowAngleDeg;
  const flowAngleDeg = ((rawAngle % 360) + 360) % 360;
  const peclet = typeof patch?.peclet === "number" && Number.isFinite(patch.peclet)
    ? clamp(patch.peclet, 0, 60)
    : DEFAULT_HYDRODYNAMICS.peclet;
  const anisotropy = typeof patch?.anisotropy === "number" && Number.isFinite(patch.anisotropy)
    ? clamp(patch.anisotropy, 1, 30)
    : DEFAULT_HYDRODYNAMICS.anisotropy;
  const decayRate = typeof patch?.decayRate === "number" && Number.isFinite(patch.decayRate)
    ? clamp(patch.decayRate, 0.01, 5)
    : DEFAULT_HYDRODYNAMICS.decayRate;
  const backgroundMode = patch?.backgroundMode === "custom" ? "custom" : "auto";
  const backgroundConcentration = typeof patch?.backgroundConcentration === "number"
    && Number.isFinite(patch.backgroundConcentration)
    && patch.backgroundConcentration >= 0
    ? patch.backgroundConcentration
    : null;
  return { regime, flowAngleDeg, peclet, anisotropy, decayRate, backgroundMode, backgroundConcentration };
}

function rgbForValue(value: number, min: number, max: number): [number, number, number] {
  const t = (min === max ? 0.5 : clamp((value - min) / (max - min), 0, 1)) * (STOPS.length - 1);
  const i = Math.min(Math.floor(t), STOPS.length - 2);
  const f = t - i;
  return [
    Math.round(STOPS[i][0] + (STOPS[i + 1][0] - STOPS[i][0]) * f),
    Math.round(STOPS[i][1] + (STOPS[i + 1][1] - STOPS[i][1]) * f),
    Math.round(STOPS[i][2] + (STOPS[i + 1][2] - STOPS[i][2]) * f),
  ];
}

function color(value: number, { min, max }: Range) {
  return `rgb(${rgbForValue(value, min, max).join(",")})`;
}

function normalizeUnit(unit: string): string {
  return unit.trim().replace(/\u00b5/g, "μ").replace(/\s+/g, " ");
}

function normalizeAnalyte(analyte: string): string {
  return analyte.normalize("NFKC").trim().replace(/\s+/g, " ").replace(/[−–—－]/g, "-").toLocaleLowerCase();
}

function surfaceVariantKey(record: SamplingRecord): string {
  const concentration = record.concentration!;
  const unit = normalizeUnit(concentration.unit);
  if (concentration.curve) {
    const { id, slope, intercept } = concentration.curve;
    return JSON.stringify(["curve", unit, id, slope, intercept]);
  }
  return JSON.stringify(["manual", unit, normalizeAnalyte(record.analyte)]);
}

export function formatConcentrationLabel(value: number): string {
  if (!Number.isFinite(value)) return "";
  if (value === 0) return "0";
  const abs = Math.abs(value);
  if (abs < 1e-3 || abs >= 1e5) return value.toExponential(2);
  return Number(value.toPrecision(4)).toString();
}

function createProjection(anchors: Position[]) {
  const lat0 = anchors.reduce((sum, p) => sum + p.lat, 0) / anchors.length;
  const lng0 = anchors.reduce((sum, p) => sum + p.lng, 0) / anchors.length;
  const sx = Math.max(1e-3, 111_320 * Math.cos(lat0 * Math.PI / 180));
  const sy = 110_540;
  return {
    lat0,
    lng0,
    sx,
    sy,
    toXY: (pos: Position): XY => ({ x: (pos.lng - lng0) * sx, y: (pos.lat - lat0) * sy }),
    toLatLng: (x: number, y: number): Position => ({ lat: lat0 + y / sy, lng: lng0 + x / sx }),
  };
}

function cleanPolygon(raw: Position[], toXY: (pos: Position) => XY): Position[] {
  const kept: Position[] = [];
  let prevXY: XY | null = null;
  for (const pos of raw) {
    if (!Number.isFinite(pos.lat) || !Number.isFinite(pos.lng)) continue;
    const xy = toXY(pos);
    if (prevXY && Math.hypot(xy.x - prevXY.x, xy.y - prevXY.y) < 0.05) continue;
    kept.push(pos);
    prevXY = xy;
  }
  if (kept.length >= 2) {
    const first = toXY(kept[0]);
    const last = toXY(kept[kept.length - 1]);
    if (Math.hypot(first.x - last.x, first.y - last.y) < 0.05) kept.pop();
  }
  return kept;
}

function signedArea(poly: XY[]): number {
  let sum = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

const cross = (a: XY, b: XY, c: XY) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

function onSegment(a: XY, b: XY, p: XY, eps = 1e-6): boolean {
  return Math.abs(cross(a, b, p)) <= eps * Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))
    && p.x >= Math.min(a.x, b.x) - eps && p.x <= Math.max(a.x, b.x) + eps
    && p.y >= Math.min(a.y, b.y) - eps && p.y <= Math.max(a.y, b.y) + eps;
}

function segmentsIntersect(a: XY, b: XY, c: XY, d: XY): boolean {
  const c1 = cross(a, b, c);
  const c2 = cross(a, b, d);
  const c3 = cross(c, d, a);
  const c4 = cross(c, d, b);
  if (((c1 > 1e-8 && c2 < -1e-8) || (c1 < -1e-8 && c2 > 1e-8))
    && ((c3 > 1e-8 && c4 < -1e-8) || (c3 < -1e-8 && c4 > 1e-8))) {
    return true;
  }
  return onSegment(a, b, c, 1e-7) || onSegment(a, b, d, 1e-7)
    || onSegment(c, d, a, 1e-7) || onSegment(c, d, b, 1e-7);
}

function hasSelfIntersection(poly: XY[]): boolean {
  const n = poly.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsIntersect(a, b, poly[j], poly[(j + 1) % n])) return true;
    }
  }
  return false;
}

function pointInPolygon(p: XY, poly: XY[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j];
    const b = poly[i];
    if (onSegment(a, b, p, 1e-6)) return true;
    const intersects = (a.y > p.y) !== (b.y > p.y)
      && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x;
    if (intersects) inside = !inside;
  }
  return inside;
}

function nearestBoundaryPoint(p: XY, poly: XY[], isCCW: boolean): { point: XY; dist: number } {
  let bestDist = Infinity;
  let bestProj: XY = poly[0];
  let bestInward: XY = { x: 0, y: 0 };
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 1e-12 ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / len2, 0, 1) : 0;
    const proj = { x: a.x + t * dx, y: a.y + t * dy };
    const dist = Math.hypot(p.x - proj.x, p.y - proj.y);
    if (dist < bestDist) {
      bestDist = dist;
      bestProj = proj;
      const len = Math.sqrt(len2) || 1;
      const sign = isCCW ? 1 : -1;
      bestInward = { x: (-dy / len) * sign, y: (dx / len) * sign };
    }
  }
  const nudged = { x: bestProj.x + bestInward.x * 1e-3, y: bestProj.y + bestInward.y * 1e-3 };
  return { point: pointInPolygon(nudged, poly) ? nudged : bestProj, dist: bestDist };
}

function convexHullXY(points: XY[]): XY[] {
  if (points.length <= 2) return points.slice();
  const sorted = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  const half = (seq: XY[]) => {
    const edge: XY[] = [];
    for (const pt of seq) {
      while (edge.length >= 2 && cross(edge[edge.length - 2], edge[edge.length - 1], pt) <= 0) edge.pop();
      edge.push(pt);
    }
    return edge.slice(0, -1);
  };
  return [...half(sorted), ...half(sorted.slice().reverse())];
}

function pcaDirection(points: XY[]): { axis: XY; lu: number; lv: number; centroid: XY } {
  const n = points.length;
  const cx = points.reduce((s, p) => s + p.x, 0) / n;
  const cy = points.reduce((s, p) => s + p.y, 0) / n;
  let cxx = 0, cxy = 0, cyy = 0;
  for (const p of points) {
    const dx = p.x - cx;
    const dy = p.y - cy;
    cxx += dx * dx;
    cxy += dx * dy;
    cyy += dy * dy;
  }
  const trace = cxx + cyy;
  const diff = cxx - cyy;
  const rad = Math.hypot(diff, 2 * cxy);
  const lambda1 = 0.5 * (trace + rad);
  const lambda2 = Math.max(0, 0.5 * (trace - rad));
  let vx = 1, vy = 0;
  if (Math.abs(cxy) > 1e-12 || Math.abs(diff) > 1e-12) {
    if (cxx >= cyy) {
      vx = cxy === 0 && diff === 0 ? 1 : (lambda1 - cyy);
      vy = cxy;
    } else {
      vx = cxy;
      vy = lambda1 - cxx;
    }
    const norm = Math.hypot(vx, vy);
    if (norm > 1e-12) { vx /= norm; vy /= norm; }
    else { vx = 1; vy = 0; }
  }
  return { axis: { x: vx, y: vy }, lu: Math.sqrt(lambda1 / n), lv: Math.sqrt(lambda2 / n), centroid: { x: cx, y: cy } };
}

export function suggestWaterDomain(records: SamplingRecord[]): { polygon: Position[]; flowAngleDeg: number } | null {
  const eligible = records.flatMap(record => {
    const position = samplePosition(record);
    return position && surfaceEligible(record) ? [{ position, value: record.concentration!.value }] : [];
  });
  const candidates = eligible.length ? eligible : records.flatMap(record => {
    const position = samplePosition(record);
    return position ? [{ position, value: null as number | null }] : [];
  });
  if (!candidates.length) return null;
  const lngs = candidates.map(c => c.position.lng);
  if (Math.max(...lngs) - Math.min(...lngs) >= 180) return null;

  const { toXY, toLatLng } = createProjection(candidates.map(c => c.position));
  const pts = candidates.map(c => ({ ...toXY(c.position), value: c.value }));

  // Deduplicate for geometry analysis
  const unique: XY[] = [];
  for (const pt of pts) {
    if (!unique.some(u => Math.hypot(u.x - pt.x, u.y - pt.y) < 0.05)) unique.push({ x: pt.x, y: pt.y });
  }
  if (unique.length === 1) {
    const r = 25;
    const c = unique[0];
    const polygon = Array.from({ length: 8 }, (_, k) => {
      const a = (k * Math.PI) / 4;
      return toLatLng(c.x + r * Math.cos(a), c.y + r * Math.sin(a));
    });
    return { polygon, flowAngleDeg: 45 };
  }

  const pca = pcaDirection(unique);
  let ex = pca.axis.x;
  let ey = pca.axis.y;

  // Orient flow from higher concentration side to lower concentration side when gradient exists
  const valued = pts.filter((p): p is XY & { value: number } => p.value != null);
  if (valued.length >= 2) {
    const uCoords = valued.map(p => (p.x - pca.centroid.x) * ex + (p.y - pca.centroid.y) * ey);
    const meanU = uCoords.reduce((s, u) => s + u, 0) / valued.length;
    const meanV = valued.reduce((s, p) => s + p.value, 0) / valued.length;
    let num = 0;
    for (let i = 0; i < valued.length; i++) num += (uCoords[i] - meanU) * (valued[i].value - meanV);
    if (num > 1e-12) { ex = -ex; ey = -ey; }
  }
  const nx = -ey;
  const ny = ex;
  const flowAngleDeg = ((Math.atan2(ex, ey) * 180 / Math.PI) % 360 + 360) % 360;

  const uv = unique.map(p => ({
    u: (p.x - pca.centroid.x) * ex + (p.y - pca.centroid.y) * ey,
    v: (p.x - pca.centroid.x) * nx + (p.y - pca.centroid.y) * ny,
  }));
  const uMin = Math.min(...uv.map(p => p.u)), uMax = Math.max(...uv.map(p => p.u));
  const vMin = Math.min(...uv.map(p => p.v)), vMax = Math.max(...uv.map(p => p.v));
  const lu = Math.max(1, uMax - uMin);
  const lv = Math.max(0, vMax - vMin);
  const D = Math.max(12, Math.hypot(lu, lv));

  const toWorld = (u: number, v: number): Position => toLatLng(
    pca.centroid.x + u * ex + v * nx,
    pca.centroid.y + u * ey + v * ny,
  );

  if (lu > 1.6 * lv || unique.length === 2) {
    const padU = Math.max(8, 0.28 * D);
    const halfW = Math.max(8, 0.6 * lv + Math.max(6, 0.22 * D));
    const u0 = uMin - padU;
    const u1 = uMax + padU;
    const stations = [0, 1 / 3, 2 / 3, 1].map(t => u0 + t * (u1 - u0));
    const bw = Math.max(10, 0.35 * (u1 - u0));
    const centerline = stations.map(su => {
      let wSum = 0, vSum = 0;
      for (const p of uv) {
        const w = Math.exp(-((su - p.u) ** 2) / (2 * bw * bw));
        wSum += w;
        vSum += w * p.v;
      }
      return wSum > 1e-12 ? vSum / wSum : 0;
    });
    const leftBank = stations.map((su, idx) => ({ u: su, v: centerline[idx] + halfW }));
    const rightBank = stations.map((su, idx) => ({ u: su, v: centerline[idx] - halfW })).reverse();
    const corridorUV = [...leftBank, ...rightBank];
    const corridorXY = corridorUV.map(p => ({ x: p.u, y: p.v }));
    if (!hasSelfIntersection(corridorXY) && Math.abs(signedArea(corridorXY)) > 1) {
      return { polygon: corridorUV.map(p => toWorld(p.u, p.v)), flowAngleDeg };
    }
    const rectUV = [
      { u: u0, v: vMax + halfW },
      { u: u1, v: vMax + halfW },
      { u: u1, v: vMin - halfW },
      { u: u0, v: vMin - halfW },
    ];
    return { polygon: rectUV.map(p => toWorld(p.u, p.v)), flowAngleDeg };
  }

  // Pond / lake mode: expand convex hull outward from centroid and ensure >= 6 draggable vertices
  const hull = convexHullXY(unique);
  const expand = Math.max(8, 0.25 * D);
  const expanded = hull.map(p => {
    const dx = p.x - pca.centroid.x;
    const dy = p.y - pca.centroid.y;
    const d = Math.hypot(dx, dy) || 1;
    return { x: p.x + (dx / d) * expand, y: p.y + (dy / d) * expand };
  });
  let vertices = expanded;
  while (vertices.length < 6) {
    let bestEdge = 0;
    let bestLen = -1;
    for (let i = 0; i < vertices.length; i++) {
      const a = vertices[i];
      const b = vertices[(i + 1) % vertices.length];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len > bestLen) { bestLen = len; bestEdge = i; }
    }
    const a = vertices[bestEdge];
    const b = vertices[(bestEdge + 1) % vertices.length];
    const mid = { x: 0.5 * (a.x + b.x), y: 0.5 * (a.y + b.y) };
    const dx = mid.x - pca.centroid.x;
    const dy = mid.y - pca.centroid.y;
    const d = Math.hypot(dx, dy) || 1;
    const pushed = { x: mid.x + (dx / d) * (0.08 * expand), y: mid.y + (dy / d) * (0.08 * expand) };
    vertices = [...vertices.slice(0, bestEdge + 1), pushed, ...vertices.slice(bestEdge + 1)];
  }
  return { polygon: vertices.map(v => toLatLng(v.x, v.y)), flowAngleDeg };
}

function clipSegmentToPolygon(a: XY, b: XY, poly: XY[]): [XY, XY][] {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.hypot(dx, dy) < 1e-9) return [];
  const ts = [0, 1];
  for (let i = 0; i < poly.length; i++) {
    const c = poly[i];
    const d = poly[(i + 1) % poly.length];
    const ex = d.x - c.x;
    const ey = d.y - c.y;
    const denom = dx * ey - dy * ex;
    if (Math.abs(denom) < 1e-12) continue;
    const acx = c.x - a.x;
    const acy = c.y - a.y;
    const t = (acx * ey - acy * ex) / denom;
    const u = (acx * dy - acy * dx) / denom;
    if (t > 1e-9 && t < 1 - 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) ts.push(t);
  }
  ts.sort((p, q) => p - q);
  const out: [XY, XY][] = [];
  for (let k = 0; k < ts.length - 1; k++) {
    const t0 = ts[k];
    const t1 = ts[k + 1];
    if (t1 - t0 < 1e-7) continue;
    const tm = 0.5 * (t0 + t1);
    const mid = { x: a.x + tm * dx, y: a.y + tm * dy };
    if (pointInPolygon(mid, poly)) {
      out.push([
        { x: a.x + t0 * dx, y: a.y + t0 * dy },
        { x: a.x + t1 * dx, y: a.y + t1 * dy },
      ]);
    }
  }
  return out;
}

function traceContourXY(corners: XY[], values: number[], contourValue: number): [XY, XY][] {
  const edges: XY[] = [];
  for (let i = 0; i < 4; i++) {
    const next = (i + 1) % 4;
    if ((values[i] >= contourValue) === (values[next] >= contourValue)) continue;
    const denom = values[next] - values[i];
    const t = Math.abs(denom) < 1e-15 ? 0.5 : (contourValue - values[i]) / denom;
    edges.push({
      x: corners[i].x + t * (corners[next].x - corners[i].x),
      y: corners[i].y + t * (corners[next].y - corners[i].y),
    });
  }
  if (edges.length === 2) return [[edges[0], edges[1]]];
  if (edges.length === 4) {
    const center = (values[0] + values[1] + values[2] + values[3]) / 4;
    if ((center >= contourValue) === (values[0] >= contourValue)) {
      return [[edges[0], edges[1]], [edges[2], edges[3]]];
    }
    return [[edges[0], edges[3]], [edges[1], edges[2]]];
  }
  return [];
}

export function buildMapLayers(records: SamplingRecord[], domain?: WaterDomainConfig): MapLayers {
  const hydro = normalizeHydrodynamics(domain?.hydrodynamics);
  const samples = records.flatMap(record => {
    const position = samplePosition(record);
    return position ? [{ record, position }] : [];
  });
  const valid = samples.filter(({ record }) => surfaceEligible(record));
  const variants = new Set(valid.map(({ record }) => surfaceVariantKey(record)));
  const values = valid.map(({ record }) => record.concentration!.value);
  const unit = valid.length ? normalizeUnit(valid[0].record.concentration!.unit) : "";
  const rawRange: Range | null = values.length && variants.size === 1
    ? { min: Math.min(...values), max: Math.max(...values), unit }
    : null;

  const analyte = valid.map(v => v.record.analyte.trim() || v.record.concentration?.curve?.name?.trim() || "").find(Boolean) ?? "";

  const basePoints = (
    rangeForColor: Range | null,
    snappedIds: Set<number>,
    excludedIds: Set<number>,
  ): MapPoint[] => samples.map(({ record, position }) => {
    const eligible = surfaceEligible(record);
    const simulated = record.source.metadata?.simulated ?? false;
    return {
      id: record.id,
      name: record.name,
      position,
      value: record.concentration ? record.concentration.value : null,
      unit: record.concentration ? normalizeUnit(record.concentration.unit) : "",
      color: rangeForColor && eligible ? color(record.concentration!.value, rangeForColor) : "#327da4",
      simulated,
      snappedToBoundary: snappedIds.has(record.id),
      excludedFromSurface: excludedIds.has(record.id) || (!eligible && !simulated),
    };
  });

  const rawPolygon = domain?.polygon ?? [];
  const allAnchors = [...rawPolygon, ...valid.map(v => v.position)];
  const empty = (polygon: Position[], message: string): MapLayers => ({
    points: basePoints(rawRange, new Set(), new Set()),
    range: rawRange,
    analyte,
    polygon,
    raster: null,
    surfaceField: null,
    contours: [],
    hydrodynamics: hydro,
    flowVector: null,
    backgroundValue: null,
    snappedCount: 0,
    excludedCount: 0,
    message,
  });

  if (variants.size > 1) return empty(rawPolygon, "选择污染物、单位和浓度来源一致的样本。");
  if (!rawRange || valid.length < 1) return empty(rawPolygon, "至少选取 1 个带有效浓度的实测点。");

  const allLngs = allAnchors.map(p => p.lng);
  if (Math.max(...allLngs) - Math.min(...allLngs) >= 180) {
    return empty(rawPolygon, "为同一水域选择样本。");
  }

  const anchors = rawPolygon.length ? rawPolygon : valid.map(v => v.position);
  const { lat0, lng0, sx, sy, toXY, toLatLng } = createProjection(anchors);
  const polygon = cleanPolygon(rawPolygon, toXY);
  if (polygon.length < 3) {
    return empty(polygon, "请先绘制水域边界，或点击“按采样点生成水域”。");
  }

  const polyXY = polygon.map(toXY);
  const area = signedArea(polyXY);
  if (hasSelfIntersection(polyXY)) {
    return empty(polygon, "水域边界存在自相交，请拖动顶点调整轮廓。");
  }
  if (Math.abs(area) < 0.25) {
    return empty(polygon, "水域面积过小，请扩大水域边界。");
  }
  const isCCW = area > 0;

  // Classify samples against polygon boundary (inside, <= 8m near-shore snap, > 8m excluded)
  const snappedIds = new Set<number>();
  const excludedIds = new Set<number>();
  const includedRaw: ObservationXY[] = [];

  for (const { record, position } of valid) {
    const p = toXY(position);
    if (pointInPolygon(p, polyXY)) {
      includedRaw.push({ ...p, value: record.concentration!.value, index: record.id });
    } else {
      const nearest = nearestBoundaryPoint(p, polyXY, isCCW);
      if (nearest.dist <= SNAP_TOLERANCE_METERS) {
        snappedIds.add(record.id);
        includedRaw.push({ ...nearest.point, value: record.concentration!.value, index: record.id });
      } else {
        excludedIds.add(record.id);
      }
    }
  }

  if (includedRaw.length === 0) {
    return {
      points: basePoints(rawRange, snappedIds, excludedIds),
      range: rawRange,
      analyte,
      polygon,
      raster: null,
      surfaceField: null,
      contours: [],
      hydrodynamics: hydro,
      flowVector: null,
      backgroundValue: null,
      snappedCount: snappedIds.size,
      excludedCount: excludedIds.size,
      message: "当前水域内无有效实测点，请调整水域边界或选择该水域样本。",
    };
  }

  // Merge colocated observations (< 0.05 m)
  const observations: (XY & { value: number; count: number })[] = [];
  for (const obs of includedRaw) {
    const existing = observations.find(o => Math.hypot(o.x - obs.x, o.y - obs.y) < 0.05);
    if (existing) {
      existing.count += 1;
      existing.value += (obs.value - existing.value) / existing.count;
    } else {
      observations.push({ x: obs.x, y: obs.y, value: obs.value, count: 1 });
    }
  }

  // Determine ambient background Cb
  const includedValues = observations.map(o => o.value);
  let cb: number;
  if (hydro.backgroundMode === "custom" && hydro.backgroundConcentration != null) {
    cb = hydro.backgroundConcentration;
  } else if (observations.length === 1) {
    cb = 0;
  } else {
    const sorted = includedValues.slice().sort((a, b) => a - b);
    cb = sorted[Math.floor(0.25 * (sorted.length - 1))];
  }

  const cMin = Math.min(cb, ...includedValues);
  const cMax = Math.max(cb, ...includedValues);
  const range: Range = { min: cMin, max: cMax, unit };
  const points = basePoints(range, snappedIds, excludedIds);

  // Build oriented coordinate frame (s = streamwise, n = cross-stream)
  let es: XY;
  if (hydro.regime === "river") {
    const beta = (hydro.flowAngleDeg * Math.PI) / 180;
    es = { x: Math.sin(beta), y: Math.cos(beta) };
  } else {
    es = pcaDirection(polyXY).axis;
  }
  const en: XY = { x: -es.y, y: es.x };

  const toSN = (p: XY) => ({ s: p.x * es.x + p.y * es.y, n: p.x * en.x + p.y * en.y });
  const toWorldXY = (s: number, n: number): XY => ({ x: s * es.x + n * en.x, y: s * es.y + n * en.y });

  const polySN = polyXY.map(toSN);
  const sMin = Math.min(...polySN.map(p => p.s));
  const sMax = Math.max(...polySN.map(p => p.s));
  const nMin = Math.min(...polySN.map(p => p.n));
  const nMax = Math.max(...polySN.map(p => p.n));
  const Ls = Math.max(1, sMax - sMin);
  const Ln = Math.max(1, nMax - nMin);
  const Lchar = Math.hypot(Ls, Ln);

  let h = Math.max(Math.sqrt((Ls * Ln) / 3600), Math.max(Ls, Ln) / 140);
  if (Math.min(Ls, Ln) / h < 16) {
    h = Math.max(Math.min(Ls, Ln) / 16, Math.max(Ls, Ln) / 160, Math.sqrt((Ls * Ln) / 6400));
  }

  const ns = Math.ceil(Ls / h) + 2;
  const nn = Math.ceil(Ln / h) + 2;
  const s0 = sMin - h;
  const n0 = nMin - h;
  const cellCount = ns * nn;
  const idx = (i: number, j: number) => j * ns + i;

  const active = new Uint8Array(cellCount);
  const cellS = new Float64Array(cellCount);
  const cellN = new Float64Array(cellCount);
  for (let j = 0; j < nn; j++) {
    const nc = n0 + (j + 0.5) * h;
    for (let i = 0; i < ns; i++) {
      const sc = s0 + (i + 0.5) * h;
      const r = idx(i, j);
      cellS[r] = sc;
      cellN[r] = nc;
      if (i > 0 && i < ns - 1 && j > 0 && j < nn - 1 && pointInPolygon(toWorldXY(sc, nc), polyXY)) {
        active[r] = 1;
      }
    }
  }

  // Ensure every observation maps to an active host cell
  const obsGrid = observations.map(obs => {
    const sn = toSN(obs);
    const ci = clamp(Math.floor((sn.s - s0) / h), 1, ns - 2);
    const cj = clamp(Math.floor((sn.n - n0) / h), 1, nn - 2);
    let hostIdx = idx(ci, cj);
    if (!active[hostIdx]) {
      let bestDist = Infinity;
      let bestR = -1;
      for (let dj = -2; dj <= 2; dj++) {
        for (let di = -2; di <= 2; di++) {
          const ii = ci + di, jj = cj + dj;
          if (ii < 1 || ii >= ns - 1 || jj < 1 || jj >= nn - 1) continue;
          const rr = idx(ii, jj);
          if (!active[rr]) continue;
          const d = Math.hypot(cellS[rr] - sn.s, cellN[rr] - sn.n);
          if (d < bestDist) { bestDist = d; bestR = rr; }
        }
      }
      if (bestR !== -1) hostIdx = bestR;
      else active[hostIdx] = 1;
    }
    return { ...obs, s: sn.s, n: sn.n, hostIdx };
  });

  // Step 2: Incompressible potential guiding flow (river mode)
  const DL = 1.0;
  const DT = hydro.regime === "lake" ? 1.0 : 1.0 / hydro.anisotropy;
  const ts = new Float64Array(cellCount).fill(1);
  const tn = new Float64Array(cellCount).fill(0);
  const fluxE = new Float64Array(cellCount); // flux from (i, j) -> (i+1, j) divided by h
  const fluxN = new Float64Array(cellCount); // flux from (i, j) -> (i, j+1) divided by h
  const inflowRate = new Float64Array(cellCount);
  const outflowRate = new Float64Array(cellCount);

  if (hydro.regime === "river" && hydro.peclet > 0) {
    let sActMin = Infinity;
    let sActMax = -Infinity;
    for (let r = 0; r < cellCount; r++) {
      if (!active[r]) continue;
      if (cellS[r] < sActMin) sActMin = cellS[r];
      if (cellS[r] > sActMax) sActMax = cellS[r];
    }
    const dS = Math.max(h, sActMax - sActMin);
    const isInflow = new Uint8Array(cellCount);
    const isOutflow = new Uint8Array(cellCount);
    let minSIdx = -1, minSVal = Infinity, maxSIdx = -1, maxSVal = -Infinity;
    let inflowCount = 0, outflowCount = 0;

    for (let j = 1; j < nn - 1; j++) {
      for (let i = 1; i < ns - 1; i++) {
        const r = idx(i, j);
        if (!active[r]) continue;
        if (cellS[r] < minSVal) { minSVal = cellS[r]; minSIdx = r; }
        if (cellS[r] > maxSVal) { maxSVal = cellS[r]; maxSIdx = r; }
        const onBoundary = !active[r - 1] || !active[r + 1] || !active[r - ns] || !active[r + ns];
        if (!onBoundary) continue;
        if (cellS[r] <= sActMin + 0.08 * dS) { isInflow[r] = 1; inflowCount++; }
        else if (cellS[r] >= sActMax - 0.08 * dS) { isOutflow[r] = 1; outflowCount++; }
      }
    }
    if (inflowCount === 0 && minSIdx >= 0) { isInflow[minSIdx] = 1; inflowCount = 1; }
    if (outflowCount === 0 && maxSIdx >= 0 && maxSIdx !== minSIdx) { isOutflow[maxSIdx] = 1; outflowCount = 1; }

    const phi = new Float64Array(cellCount);
    for (let r = 0; r < cellCount; r++) {
      if (!active[r]) continue;
      phi[r] = isInflow[r] ? 1 : isOutflow[r] ? 0 : 1 - (cellS[r] - sActMin) / dS;
    }

    if (inflowCount > 0 && outflowCount > 0) {
      const omegaPhi = 1.72;
      for (let iter = 0; iter < 240; iter++) {
        let maxDiff = 0;
        for (let j = 1; j < nn - 1; j++) {
          for (let i = 1; i < ns - 1; i++) {
            const r = idx(i, j);
            if (!active[r] || isInflow[r] || isOutflow[r]) continue;
            let sum = 0, deg = 0;
            if (active[r - 1]) { sum += phi[r - 1]; deg++; }
            if (active[r + 1]) { sum += phi[r + 1]; deg++; }
            if (active[r - ns]) { sum += phi[r - ns]; deg++; }
            if (active[r + ns]) { sum += phi[r + ns]; deg++; }
            if (deg === 0) continue;
            const target = sum / deg;
            const next = phi[r] + omegaPhi * (target - phi[r]);
            const diff = Math.abs(next - phi[r]);
            if (diff > maxDiff) maxDiff = diff;
            phi[r] = next;
          }
        }
        if (maxDiff < 1e-6) break;
      }
    }

    // Compute cell velocities & normalized divergence-free face fluxes
    let speedSum = 0;
    let activeTotal = 0;
    const rawUs = new Float64Array(cellCount);
    const rawUn = new Float64Array(cellCount);

    for (let j = 1; j < nn - 1; j++) {
      for (let i = 1; i < ns - 1; i++) {
        const r = idx(i, j);
        if (!active[r]) continue;
        let us = 0, un = 0, cs = 0, cn = 0;
        if (active[r - 1]) { us += (phi[r - 1] - phi[r]) / h; cs++; }
        if (active[r + 1]) { us += (phi[r] - phi[r + 1]) / h; cs++; }
        if (active[r - ns]) { un += (phi[r - ns] - phi[r]) / h; cn++; }
        if (active[r + ns]) { un += (phi[r] - phi[r + ns]) / h; cn++; }
        const vs = cs > 0 ? us / cs : 0;
        const vn = cn > 0 ? un / cn : 0;
        rawUs[r] = vs;
        rawUn[r] = vn;
        const mag = Math.hypot(vs, vn);
        if (mag > 1e-12) {
          ts[r] = vs / mag;
          tn[r] = vn / mag;
          speedSum += mag;
          activeTotal++;
        }
      }
    }

    const meanSpeed = activeTotal > 0 ? speedSum / activeTotal : 0;
    const uTarget = (hydro.peclet * DL) / Ls;
    if (meanSpeed > 1e-9) {
      const fluxScale = uTarget / meanSpeed;
      for (let j = 1; j < nn - 1; j++) {
        for (let i = 1; i < ns - 1; i++) {
          const r = idx(i, j);
          if (!active[r]) continue;
          if (active[r + 1]) fluxE[r] = (fluxScale * (phi[r] - phi[r + 1])) / (h * h);
          if (active[r + ns]) fluxN[r] = (fluxScale * (phi[r] - phi[r + ns])) / (h * h);
        }
      }
      // Balance inflow / outflow boundary fluxes so discrete div(u) = 0 everywhere
      for (let j = 1; j < nn - 1; j++) {
        for (let i = 1; i < ns - 1; i++) {
          const r = idx(i, j);
          if (!active[r]) continue;
          const div = (active[r + 1] ? fluxE[r] : 0)
            - (active[r - 1] ? fluxE[r - 1] : 0)
            + (active[r + ns] ? fluxN[r] : 0)
            - (active[r - ns] ? fluxN[r - ns] : 0);
          if (isInflow[r] && div > 0) inflowRate[r] = div;
          else if (isOutflow[r] && div < 0) outflowRate[r] = -div;
        }
      }
    } else {
      // Uniform fallback along es if potential solver has zero span
      const uH = uTarget / h;
      for (let j = 1; j < nn - 1; j++) {
        for (let i = 1; i < ns - 1; i++) {
          const r = idx(i, j);
          if (!active[r]) continue;
          if (active[r + 1]) fluxE[r] = uH;
          else outflowRate[r] = uH;
          if (!active[r - 1]) inflowRate[r] = uH;
        }
      }
    }
  }

  // Step 3: Non-negative anisotropic dispersion stencil
  const invH2 = 1 / (h * h);
  const ws = new Float64Array(cellCount);
  const wn = new Float64Array(cellCount);
  const wd1 = new Float64Array(cellCount); // (+1,+1) and (-1,-1)
  const wd2 = new Float64Array(cellCount); // (+1,-1) and (-1,+1)

  for (let r = 0; r < cellCount; r++) {
    if (!active[r]) continue;
    const tsi = ts[r], tni = tn[r];
    const Dss = DL * tsi * tsi + DT * tni * tni;
    const Dnn = DL * tni * tni + DT * tsi * tsi;
    const Dsn = (DL - DT) * tsi * tni;
    const dDiag = Math.min(Math.abs(Dsn), Dss, Dnn);
    ws[r] = (Dss - dDiag) * invH2;
    wn[r] = (Dnn - dDiag) * invH2;
    wd1[r] = (Dsn > 0 ? dDiag : 0) * invH2;
    wd2[r] = (Dsn < 0 ? dDiag : 0) * invH2;
  }

  // Step 4: Newtonian observation assimilation kernel & reaction decay
  let medianNearestDist = 0.25 * Math.min(Ls, Ln);
  if (obsGrid.length >= 2) {
    const nearestDists = obsGrid.map((a, ai) => {
      let best = Infinity;
      for (let bi = 0; bi < obsGrid.length; bi++) {
        if (ai === bi) continue;
        const d = Math.hypot(a.s - obsGrid[bi].s, a.n - obsGrid[bi].n);
        if (d < best) best = d;
      }
      return best;
    }).sort((a, b) => a - b);
    medianNearestDist = nearestDists[Math.floor(nearestDists.length / 2)];
  }
  const sigma0 = Math.max(1.35 * h, Math.min(0.14 * medianNearestDist, 0.08 * Math.max(Ls, Ln)));
  const sigmaCut2 = 9 * sigma0 * sigma0;
  const gamma = 65 * DL * invH2;

  const wSum = new Float64Array(cellCount);
  const wVal = new Float64Array(cellCount);
  const hostSeen = new Set<number>();

  for (const obs of obsGrid) {
    let anyAssigned = false;
    for (let j = 1; j < nn - 1; j++) {
      const dn = cellN[idx(1, j)] - obs.n;
      if (dn * dn > sigmaCut2) continue;
      for (let i = 1; i < ns - 1; i++) {
        const r = idx(i, j);
        if (!active[r]) continue;
        const ds = cellS[r] - obs.s;
        const d2 = ds * ds + dn * dn;
        if (d2 <= sigmaCut2) {
          const w = gamma * Math.exp(-d2 / (2 * sigma0 * sigma0));
          wSum[r] += w;
          wVal[r] += w * obs.value;
          if (r === obs.hostIdx) anyAssigned = true;
        }
      }
    }
    if (!anyAssigned && !hostSeen.has(obs.hostIdx)) {
      wSum[obs.hostIdx] += gamma;
      wVal[obs.hostIdx] += gamma * obs.value;
    }
    hostSeen.add(obs.hostIdx);
  }

  const kDecay = (hydro.decayRate * DL) / (Lchar * Lchar);

  // Step 5: Monotone M-matrix Finite Volume solver (SOR + pure GS polish)
  const C = new Float64Array(cellCount);
  for (let r = 0; r < cellCount; r++) {
    C[r] = active[r] ? cb : NaN;
  }

  const stepGrid = (omega: number): number => {
    let maxDiff = 0;
    for (let j = 1; j < nn - 1; j++) {
      for (let i = 1; i < ns - 1; i++) {
        const r = idx(i, j);
        if (!active[r]) continue;

        let diag = kDecay + wSum[r] + inflowRate[r] + outflowRate[r];
        let rhs = kDecay * cb + wVal[r] + inflowRate[r] * cb;

        // East (r + 1)
        if (active[r + 1]) {
          const disp = 0.5 * (ws[r] + ws[r + 1]);
          const fe = fluxE[r];
          const inFromE = fe < 0 ? -fe : 0;
          const outToE = fe > 0 ? fe : 0;
          diag += disp + outToE;
          rhs += (disp + inFromE) * C[r + 1];
        }
        // West (r - 1)
        if (active[r - 1]) {
          const disp = 0.5 * (ws[r] + ws[r - 1]);
          const fw = fluxE[r - 1];
          const inFromW = fw > 0 ? fw : 0;
          const outToW = fw < 0 ? -fw : 0;
          diag += disp + outToW;
          rhs += (disp + inFromW) * C[r - 1];
        }
        // North (r + ns)
        if (active[r + ns]) {
          const disp = 0.5 * (wn[r] + wn[r + ns]);
          const fn = fluxN[r];
          const inFromN = fn < 0 ? -fn : 0;
          const outToN = fn > 0 ? fn : 0;
          diag += disp + outToN;
          rhs += (disp + inFromN) * C[r + ns];
        }
        // South (r - ns)
        if (active[r - ns]) {
          const disp = 0.5 * (wn[r] + wn[r - ns]);
          const fs = fluxN[r - ns];
          const inFromS = fs > 0 ? fs : 0;
          const outToS = fs < 0 ? -fs : 0;
          diag += disp + outToS;
          rhs += (disp + inFromS) * C[r - ns];
        }

        // Diagonal cross-diffusion couplings (guarded so flux never jumps across dry corners)
        if (active[r + ns + 1] && (active[r + 1] || active[r + ns])) {
          const d = 0.25 * (wd1[r] + wd1[r + ns + 1]);
          if (d > 0) { diag += d; rhs += d * C[r + ns + 1]; }
        }
        if (active[r - ns - 1] && (active[r - 1] || active[r - ns])) {
          const d = 0.25 * (wd1[r] + wd1[r - ns - 1]);
          if (d > 0) { diag += d; rhs += d * C[r - ns - 1]; }
        }
        if (active[r - ns + 1] && (active[r + 1] || active[r - ns])) {
          const d = 0.25 * (wd2[r] + wd2[r - ns + 1]);
          if (d > 0) { diag += d; rhs += d * C[r - ns + 1]; }
        }
        if (active[r + ns - 1] && (active[r - 1] || active[r + ns])) {
          const d = 0.25 * (wd2[r] + wd2[r + ns - 1]);
          if (d > 0) { diag += d; rhs += d * C[r + ns - 1]; }
        }

        const target = rhs / diag;
        const next = omega === 1 ? target : C[r] + omega * (target - C[r]);
        const diff = Math.abs(next - C[r]);
        if (diff > maxDiff) maxDiff = diff;
        C[r] = next;
      }
    }
    return maxDiff;
  };

  const tol = 1e-7 * Math.max(1, cMax - cMin);
  for (let iter = 0; iter < 500; iter++) {
    if (stepGrid(1.78) < tol) break;
  }
  for (let iter = 0; iter < 12; iter++) {
    stepGrid(1.0);
  }

  // Clamp tiny floating-point rounding residuals strictly to discrete extremum bounds
  for (let r = 0; r < cellCount; r++) {
    if (active[r]) C[r] = clamp(C[r], cMin, cMax);
  }

  // Step 6: Boundary halo extrapolation for smooth sub-pixel rendering & marching squares
  let halo = Float64Array.from(C);
  for (let pass = 0; pass < 3; pass++) {
    const nextHalo = Float64Array.from(halo);
    for (let j = 0; j < nn; j++) {
      for (let i = 0; i < ns; i++) {
        const r = idx(i, j);
        if (Number.isFinite(halo[r])) continue;
        let sum = 0, count = 0;
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            if (di === 0 && dj === 0) continue;
            const ii = i + di, jj = j + dj;
            if (ii < 0 || ii >= ns || jj < 0 || jj >= nn) continue;
            const v = halo[idx(ii, jj)];
            if (Number.isFinite(v)) { sum += v; count++; }
          }
        }
        if (count > 0) nextHalo[r] = sum / count;
      }
    }
    halo = nextHalo;
  }
  for (let r = 0; r < cellCount; r++) {
    if (!Number.isFinite(halo[r])) halo[r] = cb;
  }

  // Sub-pixel bilinear rasterization
  const upsample = clamp(Math.floor(Math.sqrt(140_000 / cellCount)), 2, 4);
  const rw = ns * upsample;
  const rh = nn * upsample;
  const rgba = new Uint8ClampedArray(new ArrayBuffer(rw * rh * 4));

  for (let py = 0; py < rh; py++) {
    const fj = (py + 0.5) / upsample - 0.5;
    const j0 = clamp(Math.floor(fj), 0, nn - 1);
    const j1 = clamp(j0 + 1, 0, nn - 1);
    const ty = clamp(fj - j0, 0, 1);
    for (let px = 0; px < rw; px++) {
      const fi = (px + 0.5) / upsample - 0.5;
      const i0 = clamp(Math.floor(fi), 0, ns - 1);
      const i1 = clamp(i0 + 1, 0, ns - 1);
      const tx = clamp(fi - i0, 0, 1);
      const v00 = halo[idx(i0, j0)];
      const v10 = halo[idx(i1, j0)];
      const v01 = halo[idx(i0, j1)];
      const v11 = halo[idx(i1, j1)];
      const val = (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;
      const [red, green, blue] = rgbForValue(val, cMin, cMax);
      const offset = (py * rw + px) * 4;
      rgba[offset] = red;
      rgba[offset + 1] = green;
      rgba[offset + 2] = blue;
      rgba[offset + 3] = 255;
    }
  }

  const cornerPos = (s: number, n: number) => {
    const w = toWorldXY(s, n);
    return toLatLng(w.x, w.y);
  };
  const raster: SurfaceRaster = {
    width: rw,
    height: rh,
    data: rgba,
    origin: cornerPos(s0, n0),
    eastS: cornerPos(s0 + ns * h, n0),
    northN: cornerPos(s0, n0 + nn * h),
  };

  // Marching Squares isolines clipped precisely to polygon
  const contours: Contour[] = cMax - cMin <= 1e-9 ? [] : Array.from({ length: 5 }, (_, k) => {
    const value = cMin + ((cMax - cMin) * (k + 1)) / 6;
    return { value, color: color(value, range), segments: [] };
  });

  if (contours.length > 0) {
    for (let j = 0; j < nn - 1; j++) {
      for (let i = 0; i < ns - 1; i++) {
        const r00 = idx(i, j);
        const r10 = idx(i + 1, j);
        const r11 = idx(i + 1, j + 1);
        const r01 = idx(i, j + 1);
        if (!(active[r00] || active[r10] || active[r11] || active[r01])) continue;
        const corners = [
          toWorldXY(cellS[r00], cellN[r00]),
          toWorldXY(cellS[r10], cellN[r10]),
          toWorldXY(cellS[r11], cellN[r11]),
          toWorldXY(cellS[r01], cellN[r01]),
        ];
        const cornerVals = [halo[r00], halo[r10], halo[r11], halo[r01]];
        for (const contour of contours) {
          const rawSegments = traceContourXY(corners, cornerVals, contour.value);
          for (const [sa, sb] of rawSegments) {
            for (const [ca, cbPt] of clipSegmentToPolygon(sa, sb, polyXY)) {
              contour.segments.push([toLatLng(ca.x, ca.y), toLatLng(cbPt.x, cbPt.y)]);
            }
          }
        }
      }
    }
  }

  // Flow direction indicator arrow inside river centroid
  let flowVector: { start: Position; end: Position } | null = null;
  if (hydro.regime === "river") {
    let sxSum = 0, sySum = 0, actCount = 0;
    for (let r = 0; r < cellCount; r++) {
      if (!active[r]) continue;
      const w = toWorldXY(cellS[r], cellN[r]);
      sxSum += w.x;
      sySum += w.y;
      actCount++;
    }
    if (actCount > 0) {
      const cx = sxSum / actCount;
      const cy = sySum / actCount;
      const halfLen = clamp(0.16 * Ls, 4, 28);
      flowVector = {
        start: toLatLng(cx - halfLen * es.x, cy - halfLen * es.y),
        end: toLatLng(cx + halfLen * es.x, cy + halfLen * es.y),
      };
    }
  }

  return {
    points,
    range,
    analyte,
    polygon,
    raster,
    surfaceField: {
      ns,
      nn,
      s0,
      n0,
      h,
      es,
      en,
      lat0,
      lng0,
      sx,
      sy,
      polyXY,
      values: halo,
      min: cMin,
      max: cMax,
    },
    contours,
    hydrodynamics: hydro,
    flowVector,
    backgroundValue: cb,
    snappedCount: snappedIds.size,
    excludedCount: excludedIds.size,
    message: "",
  };
}

export function sampleSurfaceConcentration(layers: MapLayers, position: Position): number | null {
  const field = layers.surfaceField;
  if (!field) return null;
  const x = (position.lng - field.lng0) * field.sx;
  const y = (position.lat - field.lat0) * field.sy;
  if (!pointInPolygon({ x, y }, field.polyXY)) return null;
  const s = x * field.es.x + y * field.es.y;
  const n = x * field.en.x + y * field.en.y;
  const fi = (s - field.s0) / field.h - 0.5;
  const fj = (n - field.n0) / field.h - 0.5;
  const i0 = clamp(Math.floor(fi), 0, field.ns - 1);
  const i1 = clamp(i0 + 1, 0, field.ns - 1);
  const j0 = clamp(Math.floor(fj), 0, field.nn - 1);
  const j1 = clamp(j0 + 1, 0, field.nn - 1);
  const tx = clamp(fi - i0, 0, 1);
  const ty = clamp(fj - j0, 0, 1);
  const { ns, values } = field;
  const v00 = values[j0 * ns + i0];
  const v10 = values[j0 * ns + i1];
  const v01 = values[j1 * ns + i0];
  const v11 = values[j1 * ns + i1];
  const val = (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;
  return clamp(val, field.min, field.max);
}
