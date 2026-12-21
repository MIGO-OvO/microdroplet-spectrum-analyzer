import { useEffect, useRef, useState } from "react";
import { MapPin, X } from "lucide-react";

import { saveSamplingRecord, saveUnderwaySamples } from "../lib/bridge";
import { analysisResponse, calculateConcentration, fitCalibration, sampleLookup, type CalibrationCurve } from "../lib/calibration";
import { errorMessage } from "../lib/format";
import { positionLabel } from "../lib/sampling";
import type { AnalysisResponse, DatasetSummary, SampleCoordinates, SamplingRecord, SaveSampleRequest, SaveUnderwayCurve } from "../types";

interface Props {
  summary: DatasetSummary;
  result: AnalysisResponse;
  manualCoordinates: SampleCoordinates | null;
  curves: CalibrationCurve[];
  onClose: () => void;
  onSaved: (record: SamplingRecord | SamplingRecord[]) => void;
}

export function buildUnderwayCurvePayload(
  curve: CalibrationCurve,
  result: AnalysisResponse,
  concentrationUnit: string,
): { concentration: SaveSampleRequest["concentration"]; underwayCurve: SaveUnderwayCurve } {
  const response = analysisResponse(result);
  if (response === null) throw new Error("当前分析没有可用于工作曲线的响应值。");
  const fit = fitCalibration(curve);
  const reading = calculateConcentration(fit, response);
  const baseNotices = [...sampleLookup(curve, response, result.mode).notices];
  const notices = [...baseNotices];
  if (reading.extrapolated) notices.push("超出标定范围");
  if (reading.value < 0) notices.push("负浓度");
  return {
    concentration: {
      value: reading.value,
      unit: concentrationUnit,
      notices,
      curve: { id: curve.id, name: curve.name, updatedAt: curve.updatedAt, slope: fit.slope, intercept: fit.intercept },
    },
    underwayCurve: {
      id: curve.id,
      name: curve.name,
      updatedAt: curve.updatedAt,
      slope: fit.slope,
      intercept: fit.intercept,
      unit: concentrationUnit,
      minConcentration: fit.min,
      maxConcentration: fit.max,
      baseNotices,
    },
  };
}

export function summarizeUnderwayBatch(
  measurements: AnalysisResponse["dropletMeasurements"],
  associations: NonNullable<AnalysisResponse["underwayAssociations"]>,
  curve: SaveUnderwayCurve | null,
  includeUnlocated: boolean,
): {
  targetCount: number;
  locatedCount: number;
  totalCount: number;
  outOfRangeCount: number;
  negativeCount: number;
  notices: string[];
} {
  const assocMap = new Map(associations.map((item) => [item.measurementNumber, item]));
  let locatedCount = 0;
  let targetCount = 0;
  let outOfRangeCount = 0;
  let negativeCount = 0;

  for (const m of measurements) {
    const assoc = assocMap.get(m.number);
    const hasCoords = assoc?.wgs84Lat != null && assoc?.wgs84Lng != null;
    if (hasCoords) locatedCount += 1;
    if (!hasCoords && !includeUnlocated) continue;
    targetCount += 1;
    if (curve && Number.isFinite(curve.slope) && curve.slope !== 0 && Number.isFinite(curve.intercept)) {
      const value = (m.correctedSignal - curve.intercept) / curve.slope;
      if (Number.isFinite(value)) {
        if (
          curve.minConcentration != null
          && curve.maxConcentration != null
          && Number.isFinite(curve.minConcentration)
          && Number.isFinite(curve.maxConcentration)
        ) {
          const low = Math.min(curve.minConcentration, curve.maxConcentration);
          const high = Math.max(curve.minConcentration, curve.maxConcentration);
          if (value < low || value > high) outOfRangeCount += 1;
        }
        if (value < 0) negativeCount += 1;
      }
    }
  }

  const notices: string[] = [...(curve?.baseNotices ?? [])];
  if (outOfRangeCount > 0) {
    notices.push(`有 ${outOfRangeCount} 个待保存高平台反算浓度超出标定范围`);
  }
  if (negativeCount > 0) {
    notices.push(`有 ${negativeCount} 个待保存高平台反算浓度为负值`);
  }
  return {
    targetCount,
    locatedCount,
    totalCount: measurements.length,
    outOfRangeCount,
    negativeCount,
    notices,
  };
}

export function SaveSampleDialog({ summary, result, manualCoordinates, curves, onClose, onSaved }: Props) {
  const sample = summary.sample;
  const underwayAssociations = result.underwayAssociations ?? [];
  const locatedAssociations = underwayAssociations.filter(
    (item) => item.wgs84Lat != null && item.wgs84Lng != null,
  );
  const canBatchUnderway = underwayAssociations.length > 0 && result.mode === "droplet";
  const [batchUnderway, setBatchUnderway] = useState(canBatchUnderway && (sample?.missionType === "underway_survey" || locatedAssociations.length > 0));
  const [includeUnlocated, setIncludeUnlocated] = useState(false);
  const [name, setName] = useState(sample?.sampleName ?? sample?.sampleId ?? summary.fileName.replace(/\.[^.]+$/, ""));
  const [analyte, setAnalyte] = useState("");
  const [source, setSource] = useState("");
  const [manualValue, setManualValue] = useState("");
  const [unit, setUnit] = useState("");
  const [saving, setSaving] = useState(false);
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [conflictDetected, setConflictDetected] = useState(false);
  const [error, setError] = useState("");
  const nameField = useRef<HTMLInputElement>(null);
  const curve = curves.find(item => item.id === source);

  useEffect(() => { nameField.current?.focus(); }, []);

  let concentration: SaveSampleRequest["concentration"] = null;
  let underwayCurve: SaveUnderwayCurve | null = null;
  let concentrationError = "";
  const curveUnit = curve?.unit.trim();
  const concentrationUnit = curveUnit || unit.trim();
  if (curve) {
    try {
      const built = buildUnderwayCurvePayload(curve, result, concentrationUnit);
      concentration = built.concentration;
      underwayCurve = built.underwayCurve;
    } catch (cause) { concentrationError = errorMessage(cause); }
  } else if (!batchUnderway && source === "manual" && manualValue.trim()) {
    const value = Number(manualValue);
    if (Number.isFinite(value) && value >= 0) concentration = { value, unit: concentrationUnit, notices: [], curve: null };
    else concentrationError = "请输入有限的非负浓度。";
  }

  const batchSummary = summarizeUnderwayBatch(
    result.dropletMeasurements,
    underwayAssociations,
    underwayCurve,
    includeUnlocated,
  );
  const displayedNotices = batchUnderway ? batchSummary.notices : (concentration?.notices ?? []);

  const canSave = batchUnderway
    ? !!name.trim() && (!source || (!!underwayCurve && !!concentrationUnit && !concentrationError)) && batchSummary.targetCount > 0
    : !!name.trim() && (!source || (!!concentration && !!concentrationUnit));
  const save = async () => {
    if (!canSave || saving) return;
    setSaving(true);
    setError("");
    try {
      if (batchUnderway) {
        const records = await saveUnderwaySamples({
          resultId: result.resultId,
          replaceExisting,
          namePrefix: name,
          analyte,
          curve: underwayCurve,
          includeUnlocated,
        });
        if (records.length === 0 && !replaceExisting) {
          setConflictDetected(true);
          setReplaceExisting(true);
          return;
        }
        onSaved(records);
        return;
      }
      const saved = await saveSamplingRecord({ resultId: result.resultId, name, analyte, concentration, manualCoordinates, replaceExisting });
      if (saved) onSaved(saved);
      else {
        setConflictDetected(true);
        setReplaceExisting(true);
      }
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setSaving(false); }
  };

  return <div className="dialog-backdrop" onMouseDown={saving ? undefined : onClose}>
    <section className="column-dialog" role="dialog" aria-modal="true" aria-labelledby="save-sample-title"
      onMouseDown={event => event.stopPropagation()} onKeyDown={event => { if (event.key === "Escape" && !saving) onClose(); }}>
      <div className="dialog-heading">
        <span className="dialog-icon"><MapPin size={20} aria-hidden="true" /></span>
        <div>
          <h2 id="save-sample-title">保存采样数据</h2>
          <p>
            {batchUnderway
              ? `走航逐高平台保存：已定位 ${batchSummary.locatedCount} / ${batchSummary.totalCount}，本次将保存 ${batchSummary.targetCount} 点`
              : positionLabel(sample, manualCoordinates)}
          </p>
        </div>
        <button className="icon-button" type="button" aria-label="关闭保存采样" disabled={saving} onClick={onClose}><X size={18} /></button>
      </div>
      <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <div className="dialog-body">
          <fieldset disabled={saving} className="dialog-fields sample-fields">
            {canBatchUnderway && (
              <label className="field-stack">
                <span>保存模式</span>
                <select value={batchUnderway ? "underway" : "single"} onChange={event => {
                  const nextUnderway = event.target.value === "underway";
                  setBatchUnderway(nextUnderway);
                  setReplaceExisting(false);
                  setConflictDetected(false);
                  setError("");
                  if (nextUnderway && source === "manual") setSource("");
                }}>
                  <option value="underway">
                    按走航高平台逐点保存（1 个高平台 = 1 个采样点，预计保存 {batchSummary.targetCount} / {batchSummary.totalCount} 点）
                  </option>
                  <option value="single">仅保存为单个汇总样本点</option>
                </select>
              </label>
            )}
            <label className="field-stack"><span>{batchUnderway ? "走航点位名称前缀" : "采样名称"}</span><input ref={nameField} value={name} onChange={event => setName(event.target.value)} required /></label>
            <label className="field-stack"><span>污染物（选填）</span><input value={analyte} onChange={event => setAnalyte(event.target.value)} /></label>
            <label className="field-stack"><span>浓度来源</span>
              <select value={source} onChange={event => setSource(event.target.value)}>
                <option value="">暂不填写</option>
                {!batchUnderway && <option value="manual">手动录入</option>}
                {curves.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            {batchUnderway && (
              <label className="checkbox-row">
                <input type="checkbox" checked={includeUnlocated} onChange={event => setIncludeUnlocated(event.target.checked)} />
                包含未匹配坐标的高平台点位
              </label>
            )}
            {batchUnderway && (
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={replaceExisting}
                  onChange={event => {
                    setReplaceExisting(event.target.checked);
                    if (!event.target.checked) setConflictDetected(false);
                  }}
                />
                若采样库中已存在该任务走航点位则整体替换
              </label>
            )}
            {!batchUnderway && source === "manual" && <label className="field-stack"><span>浓度</span>
              <input type="number" min="0" step="any" value={manualValue} onChange={event => setManualValue(event.target.value)} required />
            </label>}
            {source && !curveUnit && <label className="field-stack"><span>浓度单位</span>
              <input value={unit} placeholder="mg/L" onChange={event => setUnit(event.target.value)} required />
            </label>}
            {!batchUnderway && curve && concentration && <output className="sample-reading">{Number(concentration.value.toPrecision(6))} {concentrationUnit}</output>}
          </fieldset>
          {batchUnderway && locatedAssociations.length === 0 && !includeUnlocated && (
            <p className="sample-notice" role="status">
              当前没有成功匹配坐标的高平台点位；请载入对应 GNSS 轨迹、调整延迟参数，或勾选“包含未匹配坐标的高平台点位”后再保存。
            </p>
          )}
          {displayedNotices.map(notice => <p className="sample-notice" key={notice}>{notice}</p>)}
          {conflictDetected && (
            <p className="sample-notice" role="status">
              {batchUnderway
                ? "采样库中已存在该走航任务的点位。确认后将整体替换该任务的旧走航点位。"
                : "该样本已在采样库中。确认后将更新原记录。"}
            </p>
          )}
          {(error || concentrationError) && <p className="field-error" role="alert">{error || concentrationError}</p>}
        </div>
        <div className="dialog-actions">
          <button className="button secondary" type="button" onClick={onClose} disabled={saving}>取消</button>
          <button className="button primary" type="submit" disabled={!canSave || saving}>
            {saving
              ? "保存中…"
              : batchUnderway
                ? replaceExisting
                  ? `替换保存 (${batchSummary.targetCount} 点)`
                  : `保存到采样库 (${batchSummary.targetCount} 点)`
                : replaceExisting
                  ? "更新采样记录"
                  : "保存到采样库"}
          </button>
        </div>
      </form>
    </section>
  </div>;
}
