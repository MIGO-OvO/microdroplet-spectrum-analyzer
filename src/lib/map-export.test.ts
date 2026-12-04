import { describe, expect, it } from "vitest";
import { DEFAULT_REQUEST, type SamplingRecord } from "../types";
import {
  computeExportViewport,
  layoutPointLabels,
  niceGeographicTicks,
  niceMetricScaleBar,
  readPngPpi,
  renderScientificMapSvg,
  setPngPpi,
} from "./map-export";
import { buildMapLayers, type Position } from "./sample-surface";

function makeMinimalPng(width = 4800, height = 3360): Uint8Array {
  const bytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // signature
    0x00, 0x00, 0x00, 0x0d, // IHDR length 13
    0x49, 0x48, 0x44, 0x52, // IHDR
    (width >>> 24) & 0xff, (width >>> 16) & 0xff, (width >>> 8) & 0xff, width & 0xff,
    (height >>> 24) & 0xff, (height >>> 16) & 0xff, (height >>> 8) & 0xff, height & 0xff,
    8, 6, 0, 0, 0, // RGBA
    0x00, 0x00, 0x00, 0x00, // placeholder CRC
    0x00, 0x00, 0x00, 0x00, // IEND length 0
    0x49, 0x45, 0x4e, 0x44, // IEND
    0xae, 0x42, 0x60, 0x82,
  ]);
  return bytes;
}

function sampleRecord(id: number, lat: number, lng: number, value: number): SamplingRecord {
  return {
    id,
    name: `S-${id}`,
    analyte: "NO2-",
    savedAt: "2026-11-30T00:00:00Z",
    concentration: { value, unit: "μmol/L", curve: null, notices: [] },
    source: {
      path: "raw.csv",
      fileName: "raw.csv",
      signalColumn: 2,
      timeColumn: 1,
      metadata: {
        key: String(id),
        sampleId: String(id),
        missionId: "m1",
        sampleName: null,
        startedAt: null,
        latitude: lat,
        longitude: lng,
        positionSource: "gps",
        simulated: false,
        outcome: "succeeded",
        invalidPosition: false,
        rowCount: 200,
      },
    },
    response: 0.2,
    detectionCount: 5,
    pointCount: 200,
    parameters: DEFAULT_REQUEST,
    warnings: [],
  };
}

const poly: Position[] = [
  { lat: 25.3148, lng: 110.4198 },
  { lat: 25.3148, lng: 110.4204 },
  { lat: 25.3152, lng: 110.4204 },
  { lat: 25.3152, lng: 110.4198 },
];

describe("scientific map export utilities", () => {
  it("writes and replaces standard PNG pHYs chunk at 600 and 400 PPI without duplicates", () => {
    const raw = makeMinimalPng(4800, 3360);
    const tagged600 = setPngPpi(raw, 600);
    expect(readPngPpi(tagged600)).toEqual({ width: 4800, height: 3360, ppiX: 600, ppiY: 600 });

    const tagged400 = setPngPpi(tagged600, 400);
    expect(readPngPpi(tagged400)).toEqual({ width: 4800, height: 3360, ppiX: 400, ppiY: 400 });
    expect(tagged400.length).toBe(tagged600.length);
  });

  it("computes conformal 1:1 Web Mercator viewport, geographic ticks, and metric scale bar", () => {
    const layers = buildMapLayers([
      sampleRecord(1, 25.3149, 110.4199, 1.12),
      sampleRecord(2, 25.3151, 110.4203, 2.08),
    ], { polygon: poly });

    const plotW = 3600;
    const plotH = 2800;
    const vp = computeExportViewport(layers, plotW, plotH);
    const aspectRatio = (vp.mxMax - vp.mxMin) / (vp.myMax - vp.myMin);
    expect(aspectRatio).toBeCloseTo(plotW / plotH, 5);

    const lonTicks = niceGeographicTicks(vp.west, vp.east, "lng", 4);
    const latTicks = niceGeographicTicks(vp.south, vp.north, "lat", 4);
    expect(lonTicks.length).toBeGreaterThanOrEqual(2);
    expect(latTicks.length).toBeGreaterThanOrEqual(2);
    expect(lonTicks[0].label).toMatch(/°E$/);
    expect(latTicks[0].label).toMatch(/°N$/);

    const scale = niceMetricScaleBar(25.315, vp.east - vp.west, plotW);
    expect(scale.widthPx).toBeGreaterThan(plotW * 0.08);
    expect(scale.widthPx).toBeLessThan(plotW * 0.35);
    expect(scale.label).toMatch(/(m|km)$/);
  });

  it("places clustered point concentration labels without overlapping boxes", () => {
    const candidates = [
      { id: 1, x: 120, y: 120, text: "2.08", width: 44, height: 20 },
      { id: 2, x: 126, y: 124, text: "1.273", width: 50, height: 20 },
      { id: 3, x: 118, y: 130, text: "1.149", width: 50, height: 20 },
    ];
    const placed = layoutPointLabels(candidates, { left: 0, top: 0, right: 400, bottom: 400 }, 7, 5);
    expect(placed).toHaveLength(3);
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        const a = placed[i];
        const b = placed[j];
        const overlapX = Math.max(0, Math.min(a.boxX + a.width, b.boxX + b.width) - Math.max(a.boxX, b.boxX));
        const overlapY = Math.max(0, Math.min(a.boxY + a.height, b.boxY + b.height) - Math.max(a.boxY, b.boxY));
        expect(overlapX * overlapY).toBe(0);
      }
    }
  });

  it("renders scientific SVG with 8x5.6in dimensions, vector cartographic elements, and toggled labels", async () => {
    const layers = buildMapLayers([
      sampleRecord(1, 25.3149, 110.4199, 1.11126),
      sampleRecord(2, 25.3150, 110.4201, 1.6234),
      sampleRecord(3, 25.3151, 110.4203, 2.07958),
    ], { polygon: poly, hydrodynamics: { regime: "river", flowAngleDeg: 60 } });

    const svgWithValues = await renderScientificMapSvg({
      layers,
      mode: "heat",
      ppi: 600,
      format: "svg",
      includeSatellite: false,
      includeContours: true,
      showValues: true,
    });
    expect(svgWithValues).toContain('width="8in"');
    expect(svgWithValues).toContain('height="5.6in"');
    expect(svgWithValues).toContain('viewBox="0 0 4800 3360"');
    expect(svgWithValues).toContain("NO2- (μmol/L)");
    expect(svgWithValues).toContain(">N</text>");
    expect(svgWithValues).toContain(">1.623</text>");
    expect(svgWithValues).toContain(">2.08</text>");

    const svgWithoutValues = await renderScientificMapSvg({
      layers,
      mode: "heat",
      ppi: 600,
      format: "svg",
      includeSatellite: false,
      includeContours: false,
      showValues: false,
    });
    expect(svgWithoutValues).not.toContain(">1.623</text>");
  });
});
