import type {
  AnalysisResponse,
  DatasetSummary,
  DropletMeasurement,
  DropletStatistics,
  StableSegment,
} from "../types";

function seededNoise(index: number) {
  const value = Math.sin(index * 12.9898 + 78.233) * 43758.5453;
  return (value - Math.floor(value) - 0.5) * 0.028;
}

const pointCount = 1800;
const x = Array.from({ length: pointCount }, (_, index) => index);
const levels = [
  { start: 175, end: 330, height: 0.31 },
  { start: 480, end: 650, height: 0.43 },
  { start: 805, end: 995, height: 0.37 },
  { start: 1180, end: 1355, height: 0.48 },
  { start: 1510, end: 1680, height: 0.34 },
];
const original = x.map((index) => {
  const plateau = levels.find((level) => index >= level.start && index <= level.end);
  const transition = plateau ? plateau.height : 0.018;
  return transition + seededNoise(index) + Math.sin(index / 29) * 0.006;
});
const processed = x.map((index) => {
  const from = Math.max(0, index - 4);
  const to = Math.min(pointCount, index + 5);
  const average = original.slice(from, to).reduce((sum, value) => sum + value, 0) / (to - from);
  return average;
});

export const SAMPLE_SUMMARY: DatasetSummary = {
  fileName: "合成演示数据（仅界面预览）",
  pointCount,
  droppedRows: 0,
  hasRealTime: false,
  columns: [
    { index: 0, name: "数据点" },
    { index: 1, name: "信号强度" },
  ],
};

export const SAMPLE_RESULT: AnalysisResponse = {
  mode: "plateau",
  resultId: 0,
  plot: { x, original, processed },
  plateauFeatures: levels.map((level, index) => ({
    number: index + 1,
    centerIndex: Math.floor((level.start + level.end) / 2),
    center: Math.floor((level.start + level.end) / 2),
    start: level.start,
    end: level.end,
    height: level.height,
    length: level.end - level.start + 1,
    standardDeviation: 0.006 + index * 0.0004,
  })),
  statistics: {
    featureCount: 5,
    meanHeight: 0.386,
    maxHeight: 0.48,
    minHeight: 0.31,
    standardDeviation: 0.0612,
    rsd: 15.85,
    meanLength: 172.2,
    lengthStandardDeviation: 11.6,
  },
  stableSegments: [],
  dropletMeasurements: [],
  dropletStatistics: {
    dropletCount: 0,
    meanCorrectedSignal: null,
    minCorrectedSignal: null,
    maxCorrectedSignal: null,
    standardDeviation: null,
    rsd: null,
    meanHigh: null,
    meanBaseline: null,
    meanLength: null,
    lengthStandardDeviation: null,
    lengthRsd: null,
    interpolatedCount: 0,
    singleSidedCount: 0,
    lowConfidenceCount: 0,
    unknownSegmentCount: 0,
  },
  usedCachedPreprocess: false,
  warnings: [],
};

// ------------------------------------------------------------- droplet demo
//
// A synthetic dual-state record for the browser preview: Platform and Bottom
// alternate while the whole baseline drifts, so the corrected Δ can only be
// recovered by a *local* reference. Every number below is derived from the same
// interpolation rule the backend uses, so the preview shows the real shape of the
// output rather than a decorative pastiche.

const TRUE_DELTA = 0.0339;
const dropletSections: Array<{ kind: "platform" | "bottom"; length: number }> = [];
for (let cycle = 0; cycle < 7; cycle += 1) {
  dropletSections.push({ kind: "platform", length: 150 });
  dropletSections.push({ kind: "bottom", length: 80 });
}
dropletSections.push({ kind: "platform", length: 75 });

const dropletPointCount = dropletSections.reduce((sum, section) => sum + section.length, 0);
const dropletDrift = (index: number) => 0.0305 + 0.004 * (index / (dropletPointCount - 1)) + Math.sin(index / 260) * 0.0009;

const dropletOriginal: number[] = [];
for (const section of dropletSections) {
  const sectionStart = dropletOriginal.length;
  for (let offset = 0; offset < section.length; offset += 1) {
    const index = sectionStart + offset;
    const platform = dropletDrift(index);
    const level = section.kind === "platform" ? platform : platform - TRUE_DELTA;
    dropletOriginal.push(level + seededNoise(index + 900));
  }
}

const dropletBounds: Array<{ kind: "platform" | "bottom"; start: number; end: number }> = [];
{
  let cursor = 0;
  for (const section of dropletSections) {
    // The detector loses a few samples at every boundary, so the reported ranges
    // are slightly inside the drawn sections — exactly as in the Rust engine.
    dropletBounds.push({
      kind: section.kind,
      start: cursor + 4,
      end: cursor + section.length - 5,
    });
    cursor += section.length;
  }
}

function sectionLevel(start: number, end: number) {
  let total = 0;
  for (let index = start; index <= end; index += 1) total += dropletOriginal[index];
  return total / (end - start + 1);
}

const dropletStableSegments: StableSegment[] = dropletBounds.map((bounds, index) => ({
  number: index + 1,
  startIndex: bounds.start,
  endIndex: bounds.end,
  centerIndex: Math.floor((bounds.start + bounds.end) / 2),
  start: bounds.start,
  end: bounds.end,
  center: Math.floor((bounds.start + bounds.end) / 2),
  level: sectionLevel(bounds.start, bounds.end),
  standardDeviation: 0.009 + index * 0.0001,
  mad: 0.011,
  slope: (index % 2 === 0 ? -1 : 1) * 2.2e-5,
  length: bounds.end - bounds.start + 1,
  effectiveLength: bounds.end - bounds.start - 7,
  kind: bounds.kind,
  confidence: 0.38,
}));

const dropletMeasurements: DropletMeasurement[] = [];
for (let index = 0; index < dropletStableSegments.length; index += 1) {
  const segment = dropletStableSegments[index];
  if (segment.kind !== "platform") continue;
  const left = dropletStableSegments[index - 1] ?? null;
  const right = dropletStableSegments[index + 1] ?? null;
  if (!left && !right) continue;
  const reference = left && right
    ? left.level + (right.level - left.level) * ((segment.center - left.center) / (right.center - left.center))
    : (left ?? right)!.level;
  dropletMeasurements.push({
    number: dropletMeasurements.length + 1,
    highSegment: segment.number,
    leftLowSegment: left?.number ?? null,
    rightLowSegment: right?.number ?? null,
    centerIndex: segment.centerIndex,
    center: segment.center,
    highLevel: segment.level,
    leftLowLevel: left?.level ?? null,
    rightLowLevel: right?.level ?? null,
    baselineReference: reference,
    correctedSignal: segment.level - reference,
    referenceMode: left && right ? "interpolated" : left ? "leftOnly" : "rightOnly",
    confidence: left && right ? 0.38 : 0.23,
    qualityFlags: left && right
      ? ["lowClassificationConfidence"]
      : ["singleSidedReference", "lowClassificationConfidence"],
  });
}

const correctedValues = dropletMeasurements.map((measurement) => measurement.correctedSignal);
const meanCorrected = correctedValues.reduce((sum, value) => sum + value, 0) / correctedValues.length;
const correctedDeviation = Math.sqrt(
  correctedValues.reduce((sum, value) => sum + (value - meanCorrected) ** 2, 0) / correctedValues.length,
);

const highLengths = dropletStableSegments.filter(segment => segment.kind === "platform").map(segment => segment.length);
const meanLength = highLengths.reduce((sum, value) => sum + value, 0) / highLengths.length;
const lengthDeviation = Math.sqrt(highLengths.reduce((sum, value) => sum + (value - meanLength) ** 2, 0) / highLengths.length);

const dropletStatistics: DropletStatistics = {
  dropletCount: dropletMeasurements.length,
  meanCorrectedSignal: meanCorrected,
  minCorrectedSignal: Math.min(...correctedValues),
  maxCorrectedSignal: Math.max(...correctedValues),
  standardDeviation: correctedDeviation,
  rsd: (correctedDeviation / meanCorrected) * 100,
  meanHigh:
    dropletMeasurements.reduce((sum, measurement) => sum + measurement.highLevel, 0) /
    dropletMeasurements.length,
  meanBaseline:
    dropletMeasurements.reduce((sum, measurement) => sum + measurement.baselineReference, 0) /
    dropletMeasurements.length,
  meanLength,
  lengthStandardDeviation: lengthDeviation,
  lengthRsd: lengthDeviation / meanLength * 100,
  interpolatedCount: dropletMeasurements.filter((measurement) => measurement.referenceMode === "interpolated").length,
  singleSidedCount: dropletMeasurements.filter((measurement) => measurement.referenceMode !== "interpolated").length,
  lowConfidenceCount: dropletMeasurements.filter((measurement) => measurement.confidence < 0.5).length,
  unknownSegmentCount: 0,
};

export const SAMPLE_DROPLET_RESULT: AnalysisResponse = {
  mode: "droplet",
  resultId: 0,
  plot: {
    x: Array.from({ length: dropletPointCount }, (_, index) => index),
    original: dropletOriginal,
    processed: dropletOriginal,
  },
  plateauFeatures: [],
  statistics: {
    featureCount: 0,
    meanHeight: null,
    maxHeight: null,
    minHeight: null,
    standardDeviation: null,
    rsd: null,
    meanLength: null,
    lengthStandardDeviation: null,
  },
  stableSegments: dropletStableSegments,
  dropletMeasurements,
  dropletStatistics,
  usedCachedPreprocess: false,
  warnings: [],
};

// ------------------------------------------------------------- sampling map demo
// Synthetic river sampling points for ?previewSamples=1 browser verification.
const previewCurve = {
  id: "preview-no2",
  name: "NO2-",
  updatedAt: "2026-11-29T10:00:00.000Z",
  slope: 0.025,
  intercept: 0.001,
};

function previewSample(
  id: number,
  name: string,
  latitude: number,
  longitude: number,
  value: number,
  startedAt: string,
): import("../types").SamplingRecord {
  return {
    id,
    name,
    analyte: "NO2-",
    savedAt: startedAt,
    concentration: { value, unit: "μmol/L", curve: previewCurve, notices: [] },
    source: {
      path: `${name}.csv`,
      fileName: `${name}-20261129.csv`,
      signalColumn: 3,
      timeColumn: 1,
      metadata: {
        key: name,
        sampleId: name,
        missionId: "preview-mission",
        sampleName: null,
        startedAt,
        latitude,
        longitude,
        positionSource: "gps",
        simulated: false,
        outcome: "succeeded",
        invalidPosition: false,
        rowCount: 1800,
      },
    },
    response: value * previewCurve.slope + previewCurve.intercept,
    detectionCount: 24,
    pointCount: 1800,
    parameters: {
      mode: "droplet",
      preprocess: {
        filterMode: "clip_smooth",
        medianWindow: 5,
        smoothWindow: 51,
        smoothOrder: 3,
        clippingPercentile: 98,
        manualBaseline: 0,
      },
      plateau: {
        thresholdLow: 0.1,
        thresholdHigh: 0.5,
        minLength: 5,
        maxLength: 1000,
        deviationThreshold: 20,
      },
      droplet: {
        amplitudeBands: { lowMin: -0.07, lowMax: 0.01, highMin: 0.1, highMax: 0.5 },
        minSegmentLength: 150,
        maxSegmentLength: 0,
        stabilityWindow: 15,
        edgeTrimFraction: 0.08,
        outlierSigma: 3,
        allowSingleSidedReference: true,
        despikeWindow: 5,
        despikeSigma: 3,
        noiseFactor: 6,
        slopeFactor: 3,
        clusterSeparationFactor: 2.5,
        referenceGapFactor: 3,
      },
    },
    warnings: [],
  };
}

export const SAMPLE_MAP_RECORDS = [
  previewSample(101, "hj261129-7", 25.315064, 110.420237, 1.11126, "2026-11-29T11:40:33Z"),
  previewSample(102, "hj261129-5", 25.314998, 110.419996, 1.14853, "2026-11-29T11:32:10Z"),
  previewSample(103, "hj261129-4", 25.315010, 110.420192, 1.20449, "2026-11-29T11:25:42Z"),
  previewSample(104, "hj261129-3", 25.314919, 110.420029, 1.27322, "2026-11-29T11:18:05Z"),
  previewSample(105, "hj261129-1", 25.314905, 110.419958, 2.07958, "2026-11-29T11:05:19Z"),
];
