import { describe, expect, it } from "vitest";
import { DEFAULT_REQUEST, type SamplingRecord } from "../types";
import {
  buildMapLayers,
  formatConcentrationLabel,
  sampleSurfaceConcentration,
  suggestWaterDomain,
  type Position,
  type SurfaceRaster,
} from "./sample-surface";
import {
  createWaterRegion,
  loadWaterRegions,
  removeWaterRegion,
  saveWaterRegions,
  selectWaterRegion,
  updateWaterRegion,
} from "./water-regions";
import { readCoordinateDraft } from "./sampling";

function record(id: number, latitude: number, longitude: number, value: number): SamplingRecord {
  const sampleId = String(id);
  return {
    id, name: sampleId, analyte: "亚硝酸盐", savedAt: "2026-11-25T03:00:00Z",
    concentration: { value, unit: "mg/L", curve: null, notices: [] },
    source: {
      path: "raw.csv",
      fileName: "raw.csv",
      signalColumn: 3,
      timeColumn: 1,
      metadata: {
        key: sampleId,
        sampleId,
        missionId: "mission",
        sampleName: null,
        startedAt: null,
        latitude,
        longitude,
        positionSource: "gps",
        simulated: false,
        outcome: "succeeded",
        invalidPosition: false,
        rowCount: 200,
      },
    },
    response: 0.25,
    detectionCount: 4,
    pointCount: 200,
    parameters: DEFAULT_REQUEST,
    warnings: [],
  };
}

function rectPolygon(south: number, north: number, west: number, east: number): Position[] {
  return [
    { lat: south, lng: west },
    { lat: south, lng: east },
    { lat: north, lng: east },
    { lat: north, lng: west },
  ];
}

const STOPS = [[68, 34, 138], [44, 111, 172], [32, 163, 151], [126, 199, 94], [251, 221, 88]];

function decodeRampT(r: number, g: number, b: number): number {
  let bestT = 0;
  let bestErr = Infinity;
  for (let i = 0; i < STOPS.length - 1; i++) {
    const a = STOPS[i], c = STOPS[i + 1];
    const dr = c[0] - a[0], dg = c[1] - a[1], db = c[2] - a[2];
    const len2 = dr * dr + dg * dg + db * db;
    const f = Math.max(0, Math.min(1, ((r - a[0]) * dr + (g - a[1]) * dg + (b - a[2]) * db) / len2));
    const er = a[0] + f * dr - r;
    const eg = a[1] + f * dg - g;
    const eb = a[2] + f * db - b;
    const err = er * er + eg * eg + eb * eb;
    if (err < bestErr) {
      bestErr = err;
      bestT = (i + f) / (STOPS.length - 1);
    }
  }
  return bestT;
}

function sampleRasterValue(raster: SurfaceRaster, target: Position, min: number, max: number): number {
  const vx = raster.eastS.lng - raster.origin.lng;
  const vy = raster.eastS.lat - raster.origin.lat;
  const wx = raster.northN.lng - raster.origin.lng;
  const wy = raster.northN.lat - raster.origin.lat;
  const dx = target.lng - raster.origin.lng;
  const dy = target.lat - raster.origin.lat;
  const det = vx * wy - vy * wx;
  const u = (dx * wy - dy * wx) / det;
  const v = (vx * dy - vy * dx) / det;
  const px = Math.max(0, Math.min(raster.width - 1, Math.floor(u * raster.width)));
  const py = Math.max(0, Math.min(raster.height - 1, Math.floor(v * raster.height)));
  const offset = (py * raster.width + px) * 4;
  const t = decodeRampT(raster.data[offset], raster.data[offset + 1], raster.data[offset + 2]);
  return min + t * (max - min);
}

function pointInLatLngPoly(pt: Position, poly: Position[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j], b = poly[i];
    if ((a.lat > pt.lat) !== (b.lat > pt.lat)
      && pt.lng < ((b.lng - a.lng) * (pt.lat - a.lat)) / (b.lat - a.lat) + a.lng) {
      inside = !inside;
    }
  }
  return inside;
}

describe("sample concentration layers with water-diffusion PDE", () => {
  it("uses manual positions for missing or invalid file coordinates and keeps simulation status", () => {
    const manualCoordinates = { latitude: 25.002, longitude: 110.002 };
    const manual = record(3, 25, 110.02, 3);
    manual.manualCoordinates = manualCoordinates;
    manual.source.metadata!.invalidPosition = true;
    const records = [record(1, 25, 110, 0), record(2, 25, 110.005, 5), manual];
    const polygon = rectPolygon(24.999, 25.004, 109.999, 110.006);

    const layers = buildMapLayers(records, { polygon });
    expect(layers.points[2].position).toEqual({ lat: 25.002, lng: 110.002 });
    expect(layers.raster).not.toBeNull();

    manual.source.metadata!.simulated = true;
    const withSim = buildMapLayers(records, { polygon });
    expect(withSim.points.every(p => p.id !== 3 || p.simulated)).toBe(true);
    manual.source.metadata = null;
    expect(buildMapLayers(records, { polygon }).points[2].position).toEqual({ lat: 25.002, lng: 110.002 });
  });

  it("requires a valid water domain polygon and rejects self-intersecting polygons", () => {
    const records = [record(1, 25, 110, 1), record(2, 25, 110.002, 4), record(3, 25.001, 110.001, 2)];

    const noDomain = buildMapLayers(records);
    expect(noDomain.raster).toBeNull();
    expect(noDomain.message).toContain("绘制水域边界");

    const bowtie: Position[] = [
      { lat: 24.999, lng: 109.999 },
      { lat: 25.002, lng: 110.003 },
      { lat: 25.002, lng: 109.999 },
      { lat: 24.999, lng: 110.003 },
    ];
    const selfIntersecting = buildMapLayers(records, { polygon: bowtie });
    expect(selfIntersecting.raster).toBeNull();
    expect(selfIntersecting.message).toContain("自相交");
  });

  it("supports single-point and collinear transects inside a user water domain", () => {
    const polygon = rectPolygon(25.0, 25.001, 110.0, 110.002);

    const single = buildMapLayers([record(1, 25.0005, 110.0008, 4)], {
      polygon,
      hydrodynamics: { regime: "river", flowAngleDeg: 90, peclet: 10 },
    });
    expect(single.message).toBe("");
    expect(single.raster).not.toBeNull();
    expect(single.range).toEqual({ min: 0, max: 4, unit: "mg/L" });
    expect(single.contours.some(c => c.segments.length > 0)).toBe(true);

    const collinear = buildMapLayers([
      record(1, 25.0005, 110.0004, 5),
      record(2, 25.0005, 110.0010, 2),
      record(3, 25.0005, 110.0016, 1),
    ], { polygon });
    expect(collinear.message).toBe("");
    expect(collinear.raster).not.toBeNull();
    expect(collinear.contours.some(c => c.segments.length > 0)).toBe(true);
  });

  it("snaps near-shore GPS drift (<= 8m) while excluding distant out-of-domain points (> 8m)", () => {
    const polygon = rectPolygon(25.0, 25.0004, 110.0, 110.001);
    const inside = record(1, 25.0002, 110.0004, 1.5);
    // ~4.4 m south of southern bank (0.00004 deg * 110540 ~ 4.42 m <= 8 m)
    const nearDrift = record(2, 24.99996, 110.0007, 4.0);
    // ~55 m north of northern bank (> 8 m)
    const farOutside = record(3, 25.0009, 110.0005, 9.9);

    const layers = buildMapLayers([inside, nearDrift, farOutside], { polygon });
    expect(layers.message).toBe("");
    expect(layers.snappedCount).toBe(1);
    expect(layers.excludedCount).toBe(1);
    expect(layers.points.find(p => p.id === 2)?.snappedToBoundary).toBe(true);
    expect(layers.points.find(p => p.id === 3)?.excludedFromSurface).toBe(true);
    expect(layers.range).toEqual({ min: 1.5, max: 4.0, unit: "mg/L" });

    const allOutside = buildMapLayers([farOutside], { polygon });
    expect(allOutside.raster).toBeNull();
    expect(allOutside.message).toContain("当前水域内无有效实测点");
  });

  it("produces asymmetric downstream advection plumes and clips isolines within the polygon", () => {
    // 110m long east-west river channel, 30m wide
    const polygon = rectPolygon(25.0, 25.00027, 110.0, 110.0011);
    const source = record(1, 25.000135, 110.00045, 10);
    const layers = buildMapLayers([source], {
      polygon,
      hydrodynamics: {
        regime: "river",
        flowAngleDeg: 90, // flowing East
        peclet: 14,
        anisotropy: 6,
        decayRate: 0.25,
        backgroundMode: "custom",
        backgroundConcentration: 0,
      },
    });
    expect(layers.raster).not.toBeNull();
    const raster = layers.raster!;
    const upstreamVal = sampleRasterValue(raster, { lat: 25.000135, lng: 110.00025 }, 0, 10);
    const downstreamVal = sampleRasterValue(raster, { lat: 25.000135, lng: 110.00065 }, 0, 10);
    expect(downstreamVal).toBeGreaterThan(upstreamVal * 1.4);
    expect(layers.analyte).toBe("亚硝酸盐");
    expect(layers.points[0].value).toBe(10);
    expect(formatConcentrationLabel(1.11126)).toBe("1.111");
    const sampledInside = sampleSurfaceConcentration(layers, { lat: 25.000135, lng: 110.00045 });
    expect(sampledInside).not.toBeNull();
    expect(sampledInside!).toBeGreaterThan(8);
    expect(sampleSurfaceConcentration(layers, { lat: 25.002, lng: 110.00045 })).toBeNull();

    // Every contour endpoint/midpoint must respect the polygon boundary (with small numerical tol)
    const paddedPoly = rectPolygon(24.999995, 25.000275, 109.999995, 110.001105);
    for (const contour of layers.contours) {
      for (const [a, b] of contour.segments) {
        const mid = { lat: 0.5 * (a.lat + b.lat), lng: 0.5 * (a.lng + b.lng) };
        expect(pointInLatLngPoly(mid, paddedPoly)).toBe(true);
      }
    }
  });

  it("blocks cross-bank leakage across dry land in a U-shaped river bend", () => {
    // U-shaped channel: West arm [110.0000..110.0003], East arm [110.0006..110.0009], joined only at North [25.0008..25.0010]
    // Separated by a 30m dry peninsula [110.0003..110.0006] x [25.0000..25.0008]
    const uPoly: Position[] = [
      { lat: 25.0000, lng: 110.0000 },
      { lat: 25.0000, lng: 110.0003 },
      { lat: 25.0008, lng: 110.0003 },
      { lat: 25.0008, lng: 110.0006 },
      { lat: 25.0000, lng: 110.0006 },
      { lat: 25.0000, lng: 110.0009 },
      { lat: 25.0010, lng: 110.0009 },
      { lat: 25.0010, lng: 110.0000 },
    ];
    const westHotspot = record(1, 25.00015, 110.00015, 10);
    const eastAnchor = record(2, 25.00015, 110.00075, 0);
    const layers = buildMapLayers([westHotspot, eastAnchor], {
      polygon: uPoly,
      hydrodynamics: { regime: "lake", decayRate: 0.5, backgroundMode: "custom", backgroundConcentration: 0 },
    });
    expect(layers.raster).not.toBeNull();
    const raster = layers.raster!;
    const westArmMid = sampleRasterValue(raster, { lat: 25.00045, lng: 110.00015 }, 0, 10);
    const eastArmOpposite = sampleRasterValue(raster, { lat: 25.00045, lng: 110.00075 }, 0, 10);
    expect(westArmMid).toBeGreaterThan(2.0);
    expect(eastArmOpposite).toBeLessThan(0.8);
  });

  it("suggests an enclosing non-self-intersecting water polygon from sample points", () => {
    const records = [
      record(1, 25.314905, 110.419958, 2.08),
      record(2, 25.314919, 110.420029, 1.27),
      record(3, 25.314998, 110.419996, 1.15),
      record(4, 25.315010, 110.420192, 1.20),
      record(5, 25.315064, 110.420237, 1.11),
    ];
    const suggested = suggestWaterDomain(records);
    expect(suggested).not.toBeNull();
    expect(suggested!.polygon.length).toBeGreaterThanOrEqual(4);
    const layers = buildMapLayers(records, {
      polygon: suggested!.polygon,
      hydrodynamics: { regime: "river", flowAngleDeg: suggested!.flowAngleDeg },
    });
    expect(layers.message).toBe("");
    expect(layers.raster).not.toBeNull();
    expect(layers.excludedCount).toBe(0);
  });

  it("allows curve-backed samples with the same curve equation even when optional analyte or updatedAt differs", () => {
    const curve = { id: "curve-1", name: "NO2-", updatedAt: "2026-11-16T05:22:43.753Z", slope: 0.01, intercept: 0.02 };
    const base = (id: number, lat: number, lng: number, value: number, analyte: string, updatedAt = curve.updatedAt): SamplingRecord => ({
      ...record(id, lat, lng, value),
      analyte,
      concentration: { value, unit: "μmol/L", curve: { ...curve, updatedAt }, notices: [] },
    });
    const layers = buildMapLayers([
      base(1, 25, 110, 1.1, "NO2"),
      base(2, 25, 110.002, 2.0, "NO2-", "2026-11-20T08:00:00.000Z"),
      base(3, 25.002, 110, 1.5, ""),
    ], { polygon: rectPolygon(24.999, 25.003, 109.999, 110.003) });
    expect(layers.message).toBe("");
    expect(layers.range).toEqual({ min: 1.1, max: 2.0, unit: "μmol/L" });
    expect(layers.raster).not.toBeNull();
    expect(layers.contours.some(contour => contour.segments.length > 0)).toBe(true);
  });

  it("blocks different curves, changed curve equations, mixed curve/manual sources, and different units", () => {
    const curve = { id: "curve-1", name: "NO2-", updatedAt: "2026-11-16T05:22:43.753Z", slope: 0.01, intercept: 0.02 };
    const polygon = rectPolygon(24.999, 25.003, 109.999, 110.003);
    const withCurve = (id: number, lat: number, lng: number, value: number, patch: Partial<typeof curve> = {}, unit = "μmol/L"): SamplingRecord => ({
      ...record(id, lat, lng, value),
      analyte: "NO2-",
      concentration: { value, unit, curve: { ...curve, ...patch }, notices: [] },
    });

    const diffId = buildMapLayers([withCurve(1, 25, 110, 1), withCurve(2, 25, 110.002, 2), withCurve(3, 25.002, 110, 3, { id: "curve-2" })], { polygon });
    expect(diffId.message).toBe("选择污染物、单位和浓度来源一致的样本。");
    expect(diffId.raster).toBeNull();

    const diffEq = buildMapLayers([withCurve(1, 25, 110, 1), withCurve(2, 25, 110.002, 2), withCurve(3, 25.002, 110, 3, { slope: 0.02 })], { polygon });
    expect(diffEq.message).toBe("选择污染物、单位和浓度来源一致的样本。");
    expect(diffEq.raster).toBeNull();

    const diffSource = buildMapLayers([withCurve(1, 25, 110, 1), withCurve(2, 25, 110.002, 2), {
      ...record(3, 25.002, 110, 3),
      analyte: "NO2-",
      concentration: { value: 3, unit: "μmol/L", curve: null, notices: [] },
    }], { polygon });
    expect(diffSource.message).toBe("选择污染物、单位和浓度来源一致的样本。");
    expect(diffSource.raster).toBeNull();

    const diffUnit = buildMapLayers([withCurve(1, 25, 110, 1), withCurve(2, 25, 110.002, 2), withCurve(3, 25.002, 110, 3, {}, "mg/L")], { polygon });
    expect(diffUnit.message).toBe("选择污染物、单位和浓度来源一致的样本。");
    expect(diffUnit.raster).toBeNull();
  });

  it("normalizes equivalent manual analytes and micro units while keeping different units distinct", () => {
    const manual = (id: number, lat: number, lng: number, value: number, analyte: string, unit: string): SamplingRecord => ({
      ...record(id, lat, lng, value),
      analyte,
      concentration: { value, unit, curve: null, notices: [] },
    });
    const layers = buildMapLayers([
      manual(1, 25, 110, 1, "NO2-", "μmol/L"),
      manual(2, 25, 110.002, 2, "no2−", "\u00b5mol/L"),
      manual(3, 25.002, 110, 1.5, "NO₂⁻", " μmol/L "),
    ], { polygon: rectPolygon(24.999, 25.003, 109.999, 110.003) });
    expect(layers.message).toBe("");
    expect(layers.range).toEqual({ min: 1, max: 2, unit: "μmol/L" });
    expect(layers.raster).not.toBeNull();
  });
});

describe("water region persistence", () => {
  it("creates, updates, selects, removes, and safely reloads regions from storage", () => {
    const mem = new Map<string, string>();
    const storage = {
      getItem: (key: string) => mem.get(key) ?? null,
      setItem: (key: string, value: string) => { mem.set(key, value); },
    };
    const poly = rectPolygon(25.0, 25.001, 110.0, 110.001);
    let state = loadWaterRegions(storage);
    expect(state.regions).toHaveLength(0);

    state = createWaterRegion(state, { name: "漓江断面", polygon: poly, hydrodynamics: { regime: "river", flowAngleDeg: 135 } });
    const id1 = state.activeId!;
    state = createWaterRegion(state, { polygon: poly, hydrodynamics: { regime: "lake" } });
    const id2 = state.activeId!;
    expect(state.regions).toHaveLength(2);
    expect(state.regions[1].name).toBe("水域 2");

    state = updateWaterRegion(state, id1, { hydrodynamics: { peclet: 20 } });
    state = selectWaterRegion(state, id1);
    expect(saveWaterRegions(state, storage)).toBe(true);

    const reloaded = loadWaterRegions(storage);
    expect(reloaded.activeId).toBe(id1);
    expect(reloaded.regions[0].hydrodynamics.peclet).toBe(20);

    state = removeWaterRegion(reloaded, id1);
    expect(state.activeId).toBe(id2);
    expect(state.regions).toHaveLength(1);

    storage.setItem("microdroplet.water-regions.v1", "{bad json");
    expect(loadWaterRegions(storage).regions).toEqual([]);
  });
});

it("reads a complete manual coordinate pair and rejects partial, malformed or out-of-range input", () => {
  expect(readCoordinateDraft({ latitude: "", longitude: " " })).toBeNull();
  expect(readCoordinateDraft({ latitude: "0", longitude: "-180" })).toEqual({ latitude: 0, longitude: -180 });
  for (const input of ["", "0x10", "91", "NaN"]) {
    expect(typeof readCoordinateDraft({ latitude: input, longitude: "110.1" })).toBe("string");
  }
  expect(typeof readCoordinateDraft({ latitude: "25", longitude: "180.1" })).toBe("string");
});
