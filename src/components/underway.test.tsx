import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { ResultsTable } from "./ResultsTable";
import { SaveSampleDialog } from "./SaveSampleDialog";
import { UnderwaySettingsDialog } from "./UnderwaySettingsDialog";
import { SAMPLE_DROPLET_RESULT, SAMPLE_SUMMARY } from "../lib/sample";
import * as bridge from "../lib/bridge";
import type { AnalysisResponse } from "../types";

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

  it("renders intake time, interpolated WGS84 coordinates, and match status in ResultsTable", () => {
    const html = renderToStaticMarkup(
      <ResultsTable
        result={assocResult}
        exporting={null}
        onExportData={noop}
        onExportChart={noop}
        onExportWaveform={noop}
      />,
    );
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
