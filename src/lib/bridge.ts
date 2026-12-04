import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";

import type {
  AnalysisRequest,
  AnalysisResponse,
  DatasetSummary,
  FileInspection,
  PlotSeries,
  SamplingRecord,
  SaveSampleRequest,
} from "../types";

export const isTauriRuntime = () => "__TAURI_INTERNALS__" in window;

export async function chooseDataFile(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    directory: false,
    title: "选择实验数据文件",
    filters: [{ name: "实验数据", extensions: ["csv", "xlsx", "xls"] }],
  });
  return typeof selected === "string" ? selected : null;
}

export function inspectDataFile(path: string): Promise<FileInspection> {
  return invoke<FileInspection>("inspect_data_file", { request: { path } });
}

export function loadDataFile(
  path: string,
  dataColumnIndex: number,
  timeColumnIndex: number | null,
  sampleKey: string | null = null,
): Promise<DatasetSummary> {
  return invoke<DatasetSummary>("load_data_file", {
    request: { path, dataColumnIndex, timeColumnIndex, sampleKey },
  });
}

export function saveSamplingRecord(request: SaveSampleRequest): Promise<SamplingRecord | null> {
  return invoke("save_sample", { request });
}

export function listSamplingRecords(): Promise<SamplingRecord[]> {
  return invoke("list_samples");
}

export function readSatelliteTile(z: number, x: number, y: number): Promise<ArrayBuffer> {
  return invoke("satellite_tile", { z, x, y });
}

export function runAnalysis(request: AnalysisRequest): Promise<AnalysisResponse> {
  return invoke<AnalysisResponse>("analyze_signal", { request });
}

function safeStem(fileName: string) {
  return fileName.replace(/\.[^.]+$/, "").replace(/[\\/:*?"<>|]+/g, "_") || "analysis";
}

export async function chooseResultsPath(fileName: string): Promise<string | null> {
  return save({
    title: "导出分析数据",
    defaultPath: `${safeStem(fileName)}_results.xlsx`,
    filters: [{ name: "Excel 工作簿", extensions: ["xlsx"] }],
  });
}

export async function chooseChartPath(fileName: string): Promise<string | null> {
  return save({
    title: "导出分析图表",
    defaultPath: `${safeStem(fileName)}_chart.png`,
    filters: [
      { name: "PNG 图像", extensions: ["png"] },
      { name: "SVG 矢量图", extensions: ["svg"] },
    ],
  });
}

export async function chooseWaveformPath(fileName: string): Promise<string | null> {
  return save({
    title: "导出处理后波形",
    defaultPath: `${safeStem(fileName)}_processed.csv`,
    filters: [{ name: "CSV 波形数据", extensions: ["csv"] }],
  });
}

export function exportWaveform(path: string, resultId: number): Promise<{ path: string }> {
  return invoke("export_waveform", { request: { path }, resultId });
}

export function exportResults(path: string): Promise<{ path: string }> {
  return invoke("export_results", { request: { path } });
}

export function exportChart(path: string): Promise<{ path: string }> {
  return invoke("export_chart", { request: { path } });
}

export async function chooseMapFigurePath(
  stem: string,
  format: "png" | "svg",
): Promise<string | null> {
  const ext = format === "svg" ? "svg" : "png";
  const filterName = format === "svg" ? "SVG 矢量科研图" : "PNG 高清科研图";
  return save({
    title: "导出科研采样分布图",
    defaultPath: `${safeStem(stem)}_map.${ext}`,
    filters: [{ name: filterName, extensions: [ext] }],
  });
}

export function writeMapExport(path: string, bytes: Uint8Array): Promise<{ path: string }> {
  return invoke("write_map_export", bytes, {
    headers: { "x-export-path": encodeURIComponent(path) },
  });
}

export function loadPlotView(resultId: number, xMin: number, xMax: number): Promise<PlotSeries> {
  return invoke("plot_view", { resultId, xMin, xMax });
}
