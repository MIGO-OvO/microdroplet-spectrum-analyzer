import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { ResultsTable } from "./ResultsTable";
import { SaveSampleDialog, buildUnderwayCurvePayload, summarizeUnderwayBatch } from "./SaveSampleDialog";
import { SampleMap, shouldCyclePointOnKeyDown } from "./SampleMap";
import {
  UnderwaySettingsDialog,
  applyUnderwayDefaultsRestore,
  validateUnderwayForm,
} from "./UnderwaySettingsDialog";
import { SAMPLE_DROPLET_RESULT, SAMPLE_SUMMARY } from "../lib/sample";
import { surfaceEligible } from "../lib/sampling";
import { buildMapLayers } from "../lib/sample-surface";
import { layoutPointLabels, renderScientificMapSvg } from "../lib/map-export";
import type { AnalysisResponse, SamplingRecord } from "../types";
import { DEFAULT_REQUEST } from "../types";
import type { CalibrationCurve } from "../lib/calibration";

vi.mock("../lib/bridge", async () => {
  const actual = await vi.importActual<typeof import("../lib/bridge")>("../lib/bridge");
  return {
    ...actual,
    getUnderwaySettings: vi.fn().mockResolvedValue({
      tau1IntakeToTeeS: 3.5,
      tau2TeeToDetectorS: 7.5,
      maxTrackGapS: 5,
    }),
    saveUnderwaySettings: vi.fn().mockResolvedValue(null),
    loadTrackFile: vi.fn(),
    clearTrackFile: vi.fn().mockResolvedValue(null),
    saveUnderwaySamples: vi.fn().mockResolvedValue([]),
  };
});

const noop = () => {};

describe("underway sampling desktop views", () => {
  const assocResult: AnalysisResponse = {
    ...SAMPLE_DROPLET_RESULT,
    underwayAssociations: SAMPLE_DROPLET_RESULT.dropletMeasurements.map((m, idx) => ({
      measurementNumber: m.number,
      highSegment: m.highSegment,
      loopIndex: idx + 1,
      detectTimeMs: 110_000 + idx * 5_000,
      teeMixTimeMs: 102_500 + idx * 5_000,
      intakeTimeMs: 99_000 + idx * 5_000,
      totalLagS: 11.0,
      wgs84Lat: idx === 0 ? 30.123456 : null,
      wgs84Lng: idx === 0 ? 120.654321 : null,
      interpolated: idx === 0,
      simulated: false,
      prerollUsed: idx === 0,
      trackGapS: idx === 0 ? 1.0 : null,
      status: idx === 0 ? "interpolated" : "gps_lost",
    })),
    trackSummary: {
      fileName: "track.csv",
      pointCount: 120,
      validPointCount: 118,
    },
  };

  it("renders loop index, intake time, interpolated WGS84 coordinates, and match status in ResultsTable", () => {
    const html = renderToStaticMarkup(
      <ResultsTable
        result={assocResult}
        exporting={null}
        onExportData={noop}
        onExportChart={noop}
        onExportWaveform={noop}
      />,
    );
    expect(html).toContain("循环轮次");
    expect(html).toContain("推算进样时间 (ms)");
    expect(html).toContain("推算坐标 (WGS84)");
    expect(html).toContain("轨迹状态");
    expect(html).toContain("30.123456, 120.654321");
    expect(html).toContain("已轨迹插值");
    expect(html).toContain("GPS丢失");
  });

  it("renders per-plateau batch save mode and validates underway batch & form rules", () => {
    const html = renderToStaticMarkup(
      <SaveSampleDialog
        summary={{ ...SAMPLE_SUMMARY, trackSummary: assocResult.trackSummary }}
        result={assocResult}
        manualCoordinates={null}
        curves={[]}
        onClose={noop}
        onSaved={noop}
      />,
    );
    expect(html).toContain("按走航高平台逐点保存（1 个高平台 = 1 个采样点");
    expect(html).toContain("走航点位名称前缀");
    expect(html).toContain("包含未匹配坐标的高平台点位");
    expect(html).toContain("若采样库中已存在该任务走航点位则整体替换");

    expect(validateUnderwayForm("", "5", "5").valid).toBe(false);
    expect(validateUnderwayForm("2", "3", "0").valid).toBe(false);
    expect(validateUnderwayForm("2", "3", "3601").valid).toBe(false);
    expect(validateUnderwayForm("2", "3", "0.05").valid).toBe(true);

    const summaryOnlyLocated = summarizeUnderwayBatch(
      assocResult.dropletMeasurements,
      assocResult.underwayAssociations ?? [],
      {
        id: "c1",
        name: "curve",
        updatedAt: "2026-12-04T00:00:00Z",
        slope: 2.0,
        intercept: 1.0,
        unit: "mg/L",
        minConcentration: 0.1,
        maxConcentration: 0.5,
        baseNotices: ["仅作快速参考"],
      },
      false,
    );
    expect(summaryOnlyLocated.locatedCount).toBe(1);
    expect(summaryOnlyLocated.targetCount).toBe(1);
    expect(summaryOnlyLocated.negativeCount).toBe(1);
    expect(summaryOnlyLocated.outOfRangeCount).toBe(1);
    expect(summaryOnlyLocated.notices.some(n => n.includes("超出标定范围"))).toBe(true);
    expect(summaryOnlyLocated.notices.some(n => n.includes("负值"))).toBe(true);
  });

  it("builds underway curve payload with concentration bounds and cross-definition notices", () => {
    const plateauCurve: CalibrationCurve = {
      id: "curve-p",
      name: "平台测试曲线",
      unit: "mg/L",
      weighting: "ols",
      updatedAt: "2026-12-04T00:00:00Z",
      points: [
        { id: "p1", concentration: 1.0, response: 2.1, weight: 1, source: "s1", capturedAt: "", parameters: null },
        { id: "p2", concentration: 3.0, response: 6.1, weight: 1, source: "s2", capturedAt: "", parameters: null },
      ],
    };
    const { underwayCurve } = buildUnderwayCurvePayload(plateauCurve, assocResult, "mg/L");
    expect(underwayCurve.slope).toBeCloseTo(2.0);
    expect(underwayCurve.intercept).toBeCloseTo(0.1);
    expect(underwayCurve.minConcentration).toBe(1.0);
    expect(underwayCurve.maxConcentration).toBe(3.0);
    expect(underwayCurve.baseNotices?.some(n => n.includes("快速参考"))).toBe(true);
  });

  it("applies explicit outcome allowlist for surfaceEligible and flags excluded points", async () => {
    const makeRecord = (id: number, overrides: Partial<NonNullable<SamplingRecord["source"]["metadata"]>>, plateau?: number): SamplingRecord => ({
      id,
      savedAt: "2026-12-04T00:00:00Z",
      name: `P-${id}`,
      analyte: "COD",
      concentration: { value: 1.5 + id * 0.2, unit: "mg/L", curve: null, notices: [] },
      manualCoordinates: null,
      source: {
        path: "m.zip",
        fileName: "m.zip",
        signalColumn: 4,
        timeColumn: 1,
        underwayPlateauNumber: plateau,
        metadata: {
          key: `k${id}`,
          sampleId: `s${id}`,
          missionId: "m1",
          sampleName: "survey",
          startedAt: null,
          latitude: 30.1 + id * 0.0001,
          longitude: 120.2 + id * 0.0001,
          positionSource: "gps",
          simulated: false,
          outcome: "succeeded",
          invalidPosition: false,
          rowCount: 100,
          ...overrides,
        },
      },
      response: 0.4,
      detectionCount: 1,
      pointCount: 1,
      parameters: DEFAULT_REQUEST,
      warnings: [],
    });

    expect(surfaceEligible(makeRecord(1, { outcome: "cancelled" }, 1))).toBe(false);
    expect(surfaceEligible(makeRecord(1, { outcome: "running" }, 1))).toBe(false);
    expect(surfaceEligible(makeRecord(1, { outcome: "stopped" }, 1))).toBe(true);
    expect(surfaceEligible(makeRecord(1, { outcome: "unknown" }, 1))).toBe(true);
    expect(surfaceEligible(makeRecord(1, { outcome: "failed" }, 1))).toBe(false);
    expect(surfaceEligible(makeRecord(1, { outcome: "aborted" }, 1))).toBe(false);
    expect(surfaceEligible(makeRecord(1, { outcome: "interrupted" }, 1))).toBe(false);
    expect(surfaceEligible(makeRecord(1, { outcome: "error" }, 1))).toBe(false);
    expect(surfaceEligible(makeRecord(1, { outcome: "stopped" }))).toBe(false);
    expect(surfaceEligible(makeRecord(1, { simulated: true }, 1))).toBe(false);

    const eligibleRec = makeRecord(1, { outcome: "succeeded" }, 1);
    const failedRec = makeRecord(2, { outcome: "failed" }, 2);
    const simRec = makeRecord(3, { simulated: true }, 3);
    const layers = buildMapLayers([eligibleRec, failedRec, simRec], { polygon: [] });
    expect(layers.points.find(p => p.id === 1)?.excludedFromSurface).toBe(false);
    expect(layers.points.find(p => p.id === 2)?.excludedFromSurface).toBe(true);
    expect(layers.points.find(p => p.id === 3)?.simulated).toBe(true);

    const svg = await renderScientificMapSvg({
      layers,
      mode: "points",
      ppi: 600,
      format: "svg",
      includeSatellite: false,
      includeContours: false,
      showValues: false,
    });
    expect(svg).toContain("参与计算实测点 n=1");
    expect(svg).toContain("◆ 模拟(1)");
    expect(svg).toContain("⊗ 未参与(1)");

    const avoided = layoutPointLabels(
      [{ id: 1, x: 100, y: 100, text: "1.50", width: 50, height: 24 }],
      { left: 0, top: 0, right: 300, bottom: 300 },
      8,
      5,
      [{ x: 105, y: 65, width: 80, height: 40 }],
    );
    expect(avoided).toHaveLength(1);
    const lbl = avoided[0];
    const overlapObsX = Math.max(0, Math.min(lbl.boxX + lbl.width, 185) - Math.max(lbl.boxX, 105));
    const overlapObsY = Math.max(0, Math.min(lbl.boxY + lbl.height, 105) - Math.max(lbl.boxY, 65));
    expect(overlapObsX * overlapObsY).toBe(0);
  });

  it("renders focusable keyboard-accessible map container with live region on SampleMap", () => {
    const layers = buildMapLayers([], { polygon: [] });
    const html = renderToStaticMarkup(
      <SampleMap
        desktop={false}
        layers={layers}
        mode="points"
        focused={null}
        showValues={true}
        editMode="none"
        draftPolygon={[]}
        activeRegionId={null}
        onFocus={noop}
        onDraftChange={noop}
        onDraftCommit={noop}
        onDraftCancel={noop}
        onPolygonChange={noop}
      />,
    );
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('role="application"');
    expect(html).toContain('aria-label="采样点与水体扩散图层"');
    expect(html).toContain('aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight ArrowLeft ArrowRight"');
    expect(html).toContain('aria-live="polite"');

    const containerToken = { name: "container" } as unknown as EventTarget;
    const childCanvasToken = { name: "maplibre-canvas" } as unknown as EventTarget;
    expect(
      shouldCyclePointOnKeyDown(
        { altKey: false, defaultPrevented: false, key: "ArrowRight", target: childCanvasToken },
        "none",
        containerToken,
        3,
      ),
    ).toBe(0);
    expect(
      shouldCyclePointOnKeyDown(
        { altKey: true, defaultPrevented: false, key: "ArrowRight", target: childCanvasToken },
        "none",
        containerToken,
        3,
      ),
    ).toBe(1);
    expect(
      shouldCyclePointOnKeyDown(
        { altKey: false, defaultPrevented: false, key: "ArrowLeft", target: containerToken },
        "none",
        containerToken,
        3,
      ),
    ).toBe(-1);
    expect(
      shouldCyclePointOnKeyDown(
        { altKey: true, defaultPrevented: true, key: "ArrowRight", target: childCanvasToken },
        "none",
        containerToken,
        3,
      ),
    ).toBe(0);
  });

  it("renders persistent tau1/tau2 fields, track status, and default restore recovery in UnderwaySettingsDialog", () => {
    const html = renderToStaticMarkup(
      <UnderwaySettingsDialog
        trackSummary={assocResult.trackSummary ?? null}
        onUpdated={noop}
        onClose={noop}
      />,
    );
    expect(html).toContain("第一段延迟 τ1（进样口 → 四通混合，秒）");
    expect(html).toContain("第二段延迟 τ2（四通 → 检测器，秒）");
    expect(html).toContain("最大允许轨迹插值间隔（秒）");
    expect(html).toContain("track.csv");
    expect(html).toContain("共 120 点（有效 118 点）");

    const restored = applyUnderwayDefaultsRestore();
    expect(restored).toEqual({
      tau1: "0",
      tau2: "0",
      maxGap: "5",
      loadFailed: false,
      settingsError: "",
    });
    expect(validateUnderwayForm(restored.tau1, restored.tau2, restored.maxGap).valid).toBe(true);
  });
});
