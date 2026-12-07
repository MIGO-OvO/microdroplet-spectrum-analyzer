import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, Compass, Download, Layers3, MapPin, Pencil, SlidersHorizontal, Sparkles, Tag, Trash2 } from "lucide-react";
import { listSamplingRecords } from "../lib/bridge";
import { errorMessage } from "../lib/format";
import { saveScientificMapFigure, type ExportFormat, type ExportPpi } from "../lib/map-export";
import { SAMPLE_MAP_RECORDS } from "../lib/sample";
import {
  DEFAULT_HYDRODYNAMICS,
  buildMapLayers,
  concentrationGradient,
  suggestWaterDomain,
  type LayerMode,
  type Position,
  type WaterHydrodynamics,
} from "../lib/sample-surface";
import {
  createWaterRegion,
  loadWaterRegions,
  removeWaterRegion,
  saveWaterRegions,
  selectWaterRegion,
  updateWaterRegion,
  type WaterRegionState,
} from "../lib/water-regions";
import { positionLabel, samplePosition } from "../lib/sampling";
import type { SamplingRecord } from "../types";
import { SampleMap, type MapEditMode } from "./SampleMap";

const MODES = { points: "实测点", heat: "热力图", contours: "等浓度线" } as const;
const measurement = (value: number) => Number(value.toPrecision(6)).toString();

interface Props {
  desktop: boolean;
  busy: boolean;
  selected: number[];
  onSelect: (ids: number[]) => void;
  onReload: (record: SamplingRecord) => void;
}

function recordConcentration(record: SamplingRecord) {
  return record.concentration ? `${measurement(record.concentration.value)} ${record.concentration.unit}` : "未填写浓度";
}

function isPreviewSampleMode(desktop: boolean): boolean {
  if (desktop || typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).has("previewSamples");
}

export function SampleWorkspace({ desktop, busy, selected, onSelect, onReload }: Props) {
  const previewMode = isPreviewSampleMode(desktop);
  const [records, setRecords] = useState<SamplingRecord[] | null>(() => (previewMode ? SAMPLE_MAP_RECORDS : null));
  const [focused, setFocused] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const [layer, setLayer] = useState<LayerMode>(previewMode ? "heat" : "points");
  const [loadError, setLoadError] = useState("");
  const [regionState, setRegionState] = useState<WaterRegionState>(() => loadWaterRegions());
  const [editMode, setEditMode] = useState<MapEditMode>("none");
  const [draftPolygon, setDraftPolygon] = useState<Position[]>([]);
  const [showHydroParams, setShowHydroParams] = useState(false);
  const [showValues, setShowValues] = useState(true);
  const [showExportBar, setShowExportBar] = useState(false);
  const [exportPpi, setExportPpi] = useState<ExportPpi>(600);
  const [exportFormat, setExportFormat] = useState<ExportFormat>("png");
  const [exportSatellite, setExportSatellite] = useState(desktop);
  const [exportContours, setExportContours] = useState(false);
  const [exportShowValues, setExportShowValues] = useState(true);
  const [exportingFigure, setExportingFigure] = useState(false);
  const [exportStatus, setExportStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const previewSeeded = useRef(false);

  useEffect(() => {
    if (!previewMode || previewSeeded.current) return;
    previewSeeded.current = true;
    if (!selected.length) onSelect(SAMPLE_MAP_RECORDS.map(r => r.id));
  }, [previewMode, selected.length, onSelect]);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void listSamplingRecords().then(values => { if (active) setRecords(values); })
      .catch(cause => { if (active) setLoadError(errorMessage(cause)); });
    return () => { active = false; };
  }, [desktop]);

  useEffect(() => {
    saveWaterRegions(regionState);
  }, [regionState]);

  const activeRegion = useMemo(
    () => regionState.regions.find(region => region.id === regionState.activeId) ?? null,
    [regionState],
  );

  const selectedRecords = useMemo(
    () => (records ?? []).filter(record => selected.includes(record.id)),
    [records, selected],
  );

  const layers = useMemo(() => buildMapLayers(
    selectedRecords,
    activeRegion
      ? { polygon: activeRegion.polygon, hydrodynamics: activeRegion.hydrodynamics }
      : undefined,
  ), [selectedRecords, activeRegion]);

  const query = search.trim().toLocaleLowerCase();
  const shown = (records ?? []).filter(record => [record.name, record.analyte, record.source.metadata?.sampleId]
    .some(text => text?.toLocaleLowerCase().includes(query)));
  const inspected = records?.find(record => record.id === focused);

  const toggle = (record: SamplingRecord) => {
    const exists = selected.includes(record.id);
    onSelect(exists ? selected.filter(id => id !== record.id) : [...selected, record.id]);
    setFocused(exists ? null : record.id);
  };

  const updateActiveHydro = (patch: Partial<WaterHydrodynamics>) => {
    if (!activeRegion) return;
    setRegionState(prev => updateWaterRegion(prev, activeRegion.id, { hydrodynamics: patch }));
  };

  const handleStartDraw = () => {
    if (editMode === "draw") {
      setEditMode("none");
      setDraftPolygon([]);
      return;
    }
    setDraftPolygon([]);
    setEditMode("draw");
  };

  const handleCommitDraft = (points: Position[]) => {
    if (points.length < 3) return;
    const baseHydro = activeRegion?.hydrodynamics ?? DEFAULT_HYDRODYNAMICS;
    setRegionState(prev => createWaterRegion(prev, { polygon: points, hydrodynamics: baseHydro }));
    setDraftPolygon([]);
    setEditMode("none");
    if (layer === "points") setLayer("heat");
  };

  const handleSuggestRegion = () => {
    const suggestion = suggestWaterDomain(selectedRecords);
    if (!suggestion) return;
    setEditMode("none");
    setDraftPolygon([]);
    setRegionState(prev => createWaterRegion(prev, {
      polygon: suggestion.polygon,
      hydrodynamics: {
        ...(activeRegion?.hydrodynamics ?? DEFAULT_HYDRODYNAMICS),
        flowAngleDeg: Math.round(suggestion.flowAngleDeg),
      },
    }));
    if (layer === "points") setLayer("heat");
  };

  const handleDeleteRegion = () => {
    if (!activeRegion) return;
    setEditMode("none");
    setRegionState(prev => removeWaterRegion(prev, activeRegion.id));
  };

  const handleExportFigure = async () => {
    if (exportingFigure || !layers.points.length) return;
    setExportingFigure(true);
    setExportStatus(null);
    try {
      const stem = activeRegion?.name || layers.analyte || "water_distribution";
      const res = await saveScientificMapFigure({
        layers,
        mode: layer,
        ppi: exportPpi,
        format: exportFormat,
        includeSatellite: desktop && exportSatellite,
        includeContours: exportContours,
        showValues: exportShowValues,
        focusedId: focused,
      }, stem, desktop);
      if (res.saved) {
        setExportStatus({
          kind: "ok",
          text: res.path ? `已导出 ${exportPpi} PPI 科研图：${res.path}` : `已导出 ${exportPpi} PPI 科研图`,
        });
      }
    } catch (cause) {
      setExportStatus({ kind: "error", text: `导出失败：${errorMessage(cause)}` });
    } finally {
      setExportingFigure(false);
    }
  };

  const hydro = activeRegion?.hydrodynamics ?? layers.hydrodynamics;
  const hasCoordSelection = selectedRecords.some(record => samplePosition(record) !== null);

  return (
    <section className="sampling-workspace" aria-label="采样地图">
      <aside className="sampling-library" aria-label="采样库">
        <div className="sampling-library-heading"><h2>采样库</h2><span>{records?.length ?? 0} 条</span></div>
        <label className="field-stack sampling-search"><span className="visually-hidden">搜索采样</span>
          <input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索采样名称或编号" />
        </label>
        <div className="sampling-records" aria-label="采样记录">
          {loadError && <p className="field-error" role="alert">{loadError}</p>}
          {!desktop && !previewMode && <p className="sampling-empty">在桌面应用中保存采样数据。</p>}
          {desktop && !loadError && !records && <p className="sampling-empty" role="status">正在读取采样库…</p>}
          {records?.length === 0 && <p className="sampling-empty">分析完成后，点击“保存采样数据”。</p>}
          {records && records.length > 0 && !shown.length && <p className="sampling-empty">没有匹配的采样记录。</p>}
          {shown.map(record => {
            const plotted = selected.includes(record.id);
            return (
              <div className="sampling-row" data-focused={focused === record.id} key={record.id}>
                <button type="button" className="sampling-row-summary" onClick={() => setFocused(record.id)} aria-pressed={focused === record.id}>
                  <strong>{record.name}</strong><span>{recordConcentration(record)}</span>
                  <small>{positionLabel(record.source.metadata, record.manualCoordinates)}</small>
                </button>
                <button
                  type="button"
                  className="button quiet compact-button sampling-toggle"
                  disabled={!samplePosition(record)}
                  title={samplePosition(record) ? undefined : positionLabel(record.source.metadata)}
                  aria-label={`${plotted ? "移除" : "添加"}${record.name}${plotted ? "的地图点" : "到地图"}`}
                  onClick={() => toggle(record)}
                >
                  {plotted ? "移出" : "上图"}
                </button>
              </div>
            );
          })}
        </div>
        {inspected && (
          <section className="sampling-detail" aria-label="采样详情">
            <h3>{inspected.name}</h3>
            <dl>
              <dt>原始文件</dt><dd title={inspected.source.path}>{inspected.source.fileName}</dd>
              {inspected.source.metadata?.sampleId && <><dt>样本编号</dt><dd>{inspected.source.metadata.sampleId}</dd></>}
              {inspected.source.metadata?.startedAt && <><dt>采样时间</dt><dd>{inspected.source.metadata.startedAt}</dd></>}
              <dt>位置</dt><dd>{positionLabel(inspected.source.metadata, inspected.manualCoordinates)}</dd>
              <dt>浓度</dt><dd>{recordConcentration(inspected)}{inspected.analyte && ` · ${inspected.analyte}`}</dd>
              {inspected.concentration?.curve && <><dt>工作曲线</dt><dd>{inspected.concentration.curve.name}</dd></>}
              <dt>响应值</dt><dd>{inspected.response == null ? "—" : measurement(inspected.response)} · {inspected.detectionCount} 项检测</dd>
            </dl>
            {inspected.concentration?.notices.map(notice => <p className="sample-notice" key={notice}>{notice}</p>)}
            <button className="button secondary compact-button" type="button" disabled={busy} onClick={() => onReload(inspected)}>用原文件重新分析</button>
          </section>
        )}
      </aside>

      <div className="sampling-map-panel">
        <div className="sampling-map-toolbar">
          <div className="sampling-layers" role="group" aria-label="地图图层">
            <Layers3 size={16} aria-hidden="true" />
            {(Object.keys(MODES) as LayerMode[]).map(mode => (
              <button
                className="button quiet compact-button"
                type="button"
                key={mode}
                aria-pressed={layer === mode}
                onClick={() => setLayer(mode)}
              >
                {MODES[mode]}
              </button>
            ))}
          </div>

          <div className="sampling-region-controls" role="group" aria-label="水域边界与扩散设置">
            {regionState.regions.length > 0 && (
              <select
                className="sampling-region-select"
                aria-label="选择已保存水域"
                value={activeRegion?.id ?? ""}
                onChange={event => {
                  setEditMode("none");
                  setDraftPolygon([]);
                  setRegionState(prev => selectWaterRegion(prev, event.target.value || null));
                }}
              >
                {regionState.regions.map(region => (
                  <option key={region.id} value={region.id}>{region.name}</option>
                ))}
              </select>
            )}

            <button
              type="button"
              className="button quiet compact-button"
              aria-pressed={editMode === "draw"}
              onClick={handleStartDraw}
            >
              {editMode === "draw" ? "取消绘制" : "绘制水域"}
            </button>

            {editMode === "draw" && draftPolygon.length >= 3 && (
              <button
                type="button"
                className="button secondary compact-button"
                onClick={() => handleCommitDraft(draftPolygon)}
              >
                完成闭合
              </button>
            )}

            <button
              type="button"
              className="button quiet compact-button"
              disabled={!hasCoordSelection}
              title="按当前已选采样点走向生成可编辑初始水域"
              onClick={handleSuggestRegion}
            >
              <Sparkles size={14} aria-hidden="true" />
              按采样点生成
            </button>

            {activeRegion && editMode !== "draw" && (
              <>
                <button
                  type="button"
                  className="button quiet compact-button"
                  aria-pressed={editMode === "edit"}
                  onClick={() => setEditMode(prev => (prev === "edit" ? "none" : "edit"))}
                >
                  <Pencil size={14} aria-hidden="true" />
                  {editMode === "edit" ? "完成调整" : "调整边界"}
                </button>
                <button
                  type="button"
                  className="icon-button sampling-icon-btn"
                  aria-label="删除当前水域"
                  title="删除当前水域"
                  onClick={handleDeleteRegion}
                >
                  <Trash2 size={15} aria-hidden="true" />
                </button>
              </>
            )}

            {activeRegion && editMode !== "draw" && (
              <>
                <div className="sampling-regime-switch" role="group" aria-label="水体动力学类型">
                  <button
                    type="button"
                    aria-pressed={hydro.regime === "river"}
                    onClick={() => updateActiveHydro({ regime: "river" })}
                  >
                    流动河道
                  </button>
                  <button
                    type="button"
                    aria-pressed={hydro.regime === "lake"}
                    onClick={() => updateActiveHydro({ regime: "lake" })}
                  >
                    静水湖库
                  </button>
                </div>

                {hydro.regime === "river" && (
                  <div className="sampling-flow-angle">
                    <Compass size={14} aria-hidden="true" />
                    <label>
                      <span className="visually-hidden">水流方向角（度）</span>
                      <input
                        type="number"
                        min={0}
                        max={359}
                        step={5}
                        value={Math.round(hydro.flowAngleDeg)}
                        onChange={event => {
                          const v = Number(event.target.value);
                          if (Number.isFinite(v)) updateActiveHydro({ flowAngleDeg: v });
                        }}
                      />
                      <span className="sampling-unit">°</span>
                    </label>
                    <button
                      type="button"
                      className="button quiet compact-button"
                      title="翻转上下游方向"
                      onClick={() => updateActiveHydro({ flowAngleDeg: (hydro.flowAngleDeg + 180) % 360 })}
                    >
                      <ArrowLeftRight size={14} aria-hidden="true" />
                      翻转
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  className="button quiet compact-button"
                  aria-expanded={showHydroParams}
                  aria-pressed={showHydroParams}
                  onClick={() => setShowHydroParams(prev => !prev)}
                >
                  <SlidersHorizontal size={14} aria-hidden="true" />
                  扩散参数
                </button>
              </>
            )}

            {editMode !== "draw" && (
              <>
                <button
                  type="button"
                  className="button quiet compact-button"
                  aria-pressed={showValues}
                  title="开启或关闭地图上的浓度数值标注与悬停读数"
                  onClick={() => {
                    const next = !showValues;
                    setShowValues(next);
                    setExportShowValues(next);
                  }}
                >
                  <Tag size={14} aria-hidden="true" />
                  显示浓度
                </button>
                <button
                  type="button"
                  className="button quiet compact-button"
                  disabled={!layers.points.length}
                  aria-expanded={showExportBar}
                  aria-pressed={showExportBar}
                  onClick={() => {
                    setShowExportBar(prev => !prev);
                    setExportStatus(null);
                  }}
                >
                  <Download size={14} aria-hidden="true" />
                  导出科研图
                </button>
              </>
            )}
          </div>

          <span className="sampling-count"><MapPin size={15} aria-hidden="true" />{layers.points.length} 个点</span>
        </div>

        {activeRegion && showHydroParams && editMode !== "draw" && (
          <div className="sampling-domain-params" role="region" aria-label="水动力扩散参数">
            <label>
              <span>水域名称</span>
              <input
                type="text"
                value={activeRegion.name}
                onChange={event => setRegionState(prev => updateWaterRegion(prev, activeRegion.id, { name: event.target.value }))}
              />
            </label>
            {hydro.regime === "river" && (
              <>
                <label title="对流输运与扩散的比值（Pe 越大顺流羽流越明显）">
                  <span>对流强度 Pe</span>
                  <input
                    type="number"
                    min={0}
                    max={60}
                    step={0.5}
                    value={hydro.peclet}
                    onChange={event => {
                      const v = Number(event.target.value);
                      if (Number.isFinite(v)) updateActiveHydro({ peclet: v });
                    }}
                  />
                </label>
                <label title="顺流纵向弥散与横岸扩散的比值（Fischer 剪切弥散）">
                  <span>纵横弥散比</span>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    step={0.5}
                    value={hydro.anisotropy}
                    onChange={event => {
                      const v = Number(event.target.value);
                      if (Number.isFinite(v)) updateActiveHydro({ anisotropy: v });
                    }}
                  />
                </label>
              </>
            )}
            <label title="无量纲生化降解与远场稀释弛豫速率">
              <span>衰减系数 Da</span>
              <input
                type="number"
                min={0.01}
                max={5}
                step={0.05}
                value={hydro.decayRate}
                onChange={event => {
                  const v = Number(event.target.value);
                  if (Number.isFinite(v)) updateActiveHydro({ decayRate: v });
                }}
              />
            </label>
            <label>
              <span>本底浓度</span>
              <select
                value={hydro.backgroundMode}
                onChange={event => {
                  const mode = event.target.value === "custom" ? "custom" : "auto";
                  updateActiveHydro({
                    backgroundMode: mode,
                    backgroundConcentration: mode === "custom"
                      ? (hydro.backgroundConcentration ?? layers.backgroundValue ?? 0)
                      : hydro.backgroundConcentration,
                  });
                }}
              >
                <option value="auto">自动估算</option>
                <option value="custom">手动指定</option>
              </select>
            </label>
            {hydro.backgroundMode === "custom" && (
              <label>
                <span>本底值</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={hydro.backgroundConcentration ?? 0}
                  onChange={event => {
                    const v = Number(event.target.value);
                    if (Number.isFinite(v) && v >= 0) updateActiveHydro({ backgroundConcentration: v });
                  }}
                />
              </label>
            )}
          </div>
        )}

        {showExportBar && editMode !== "draw" && (
          <div className="sampling-export-bar" role="region" aria-label="科研绘图导出设置">
            <label>
              <span>分辨率</span>
              <select
                value={exportPpi}
                onChange={event => setExportPpi(Number(event.target.value) === 400 ? 400 : 600)}
              >
                <option value={600}>600 PPI (4800×3360)</option>
                <option value={400}>400 PPI (3200×2240)</option>
              </select>
            </label>
            <label>
              <span>格式</span>
              <select
                value={exportFormat}
                onChange={event => setExportFormat(event.target.value === "svg" ? "svg" : "png")}
              >
                <option value="png">PNG 高清图</option>
                <option value="svg">SVG 矢量图</option>
              </select>
            </label>
            <label className="sampling-export-check">
              <input
                type="checkbox"
                checked={desktop && exportSatellite}
                disabled={!desktop}
                onChange={event => setExportSatellite(event.target.checked)}
              />
              <span>包含卫星底图</span>
            </label>
            <label className="sampling-export-check">
              <input
                type="checkbox"
                checked={exportContours}
                onChange={event => setExportContours(event.target.checked)}
              />
              <span>叠加等浓度线</span>
            </label>
            <label className="sampling-export-check">
              <input
                type="checkbox"
                checked={exportShowValues}
                onChange={event => setExportShowValues(event.target.checked)}
              />
              <span>标注实测浓度</span>
            </label>
            <button
              type="button"
              className="button primary compact-button"
              disabled={exportingFigure || !layers.points.length}
              onClick={() => void handleExportFigure()}
            >
              {exportingFigure ? "导出中…" : "保存科研图"}
            </button>
            {exportStatus && (
              <span className={exportStatus.kind === "error" ? "sampling-export-error" : "sampling-export-ok"} role="status">
                {exportStatus.text}
              </span>
            )}
          </div>
        )}

        <SampleMap
          desktop={desktop}
          mode={layer}
          layers={layers}
          focused={focused}
          showValues={showValues}
          editMode={editMode}
          draftPolygon={draftPolygon}
          activeRegionId={activeRegion?.id ?? null}
          onFocus={setFocused}
          onDraftChange={setDraftPolygon}
          onDraftCommit={handleCommitDraft}
          onDraftCancel={() => {
            setEditMode("none");
            setDraftPolygon([]);
          }}
          onPolygonChange={points => {
            if (activeRegion) setRegionState(prev => updateWaterRegion(prev, activeRegion.id, { polygon: points }));
          }}
        />

        {layers.range && (
          <div className="sampling-legend" aria-label="浓度色标与图例">
            <span>浓度 <strong>{layers.range.unit}</strong></span>
            <span>{measurement(layers.range.min)}</span>
            <span className="sampling-color-ramp" style={{ background: concentrationGradient }} />
            <span>{measurement(layers.range.max)}</span>
            <small>● 实测点</small>
            {layers.points.some(p => p.simulated) && <small>◆ 模拟数据</small>}
            {layers.points.some(p => p.excludedFromSurface) && <small>⊗ 未参与计算</small>}
            {layers.backgroundValue !== null && (
              <small>本底 {measurement(layers.backgroundValue)}</small>
            )}
            {layers.snappedCount > 0 && (
              <small>◌ 近岸吸附 {layers.snappedCount} 点</small>
            )}
            {layers.excludedCount > 0 && (
              <small className="sampling-legend-warn">{layers.excludedCount} 个区域外点位未参与计算</small>
            )}
            {layer === "contours" && layers.contours.length > 0 && (
              <small>等值线 {layers.contours.map(item => measurement(item.value)).join(" / ")}</small>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
