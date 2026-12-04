import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { ResultsTable } from "./ResultsTable";
import { SaveSampleDialog, buildUnderwayCurvePayload } from "./SaveSampleDialog";
import { SampleMap } from "./SampleMap";
import { UnderwaySettingsDialog } from "./UnderwaySettingsDialog";
import { SAMPLE_DROPLET_RESULT, SAMPLE_SUMMARY } from "../lib/sample";
import { surfaceEligible } from "../lib/sampling";
import { buildMapLayers } from "../lib/sample-surface";
import * as bridge from "../lib/bridge";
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

  it("renders per-plateau batch save mode in SaveSampleDialog when underway associations exist", () => {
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
    expect(vi.mocked(bridge.saveUnderwaySamples)).toBeDefined();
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

  it("treats saved underway plateau records with non-failed original outcomes as surfaceEligible", () => {
    const underwayRecord: SamplingRecord = {
      id: 1,
      savedAt: "2026-12-04T00:00:00Z",
      name: "走航-#1",
      analyte: "COD",
      concentration: { value: 2.0, unit: "mg/L", curve: null, notices: [] },
      manualCoordinates: null,
      source: {
        path: "m.zip",
        fileName: "m.zip",
        signalColumn: 4,
        timeColumn: 1,
        underwayPlateauNumber: 1,
        metadata: {
          key: "k1",
          sampleId: "s1",
          missionId: "m1",
          sampleName: "survey",
          startedAt: null,
          latitude: 30.1,
          longitude: 120.2,
          positionSource: "gps",
          simulated: false,
          outcome: "cancelled",
          invalidPosition: false,
          rowCount: 100,
        },
      },
      response: 0.4,
      detectionCount: 1,
      pointCount: 1,
      parameters: DEFAULT_REQUEST,
      warnings: [],
    };
    expect(surfaceEligible(underwayRecord)).toBe(true);
    expect(surfaceEligible({
      ...underwayRecord,
      source: {
        ...underwayRecord.source,
        metadata: { ...underwayRecord.source.metadata!, outcome: "failed" },
      },
    })).toBe(false);
  });

  it("renders focusable keyboard-accessible canvas on SampleMap", () => {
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
  });

  it("renders persistent tau1/tau2 fields and track status in UnderwaySettingsDialog", () => {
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
  });
});
