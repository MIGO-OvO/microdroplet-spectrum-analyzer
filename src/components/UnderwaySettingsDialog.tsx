import { useEffect, useRef, useState } from "react";
import { Clock3, Navigation, Trash2, Upload, X } from "lucide-react";

import {
  chooseTrackFile,
  clearTrackFile,
  getUnderwaySettings,
  loadTrackFile,
  saveUnderwaySettings,
} from "../lib/bridge";
import { errorMessage } from "../lib/format";
import type { AnalysisResponse, TrackSummary, UnderwayLagSettings } from "../types";

interface Props {
  trackSummary: TrackSummary | null;
  onUpdated: (nextTrack: TrackSummary | null, nextResult: AnalysisResponse | null, savedSettings?: UnderwayLagSettings) => void;
  onClose: () => void;
}

export function validateUnderwayForm(tau1Raw: string, tau2Raw: string, maxGapRaw: string): {
  valid: boolean;
  tau1: number;
  tau2: number;
  maxGap: number;
  totalLag: number;
} {
  const parseField = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return NaN;
    return Number(trimmed);
  };
  const tau1 = parseField(tau1Raw);
  const tau2 = parseField(tau2Raw);
  const maxGap = parseField(maxGapRaw);
  const totalLag = Number.isFinite(tau1) && Number.isFinite(tau2) ? tau1 + tau2 : NaN;
  const valid =
    Number.isFinite(tau1) && tau1 >= 0 && tau1 <= 86400
    && Number.isFinite(tau2) && tau2 >= 0 && tau2 <= 86400
    && Number.isFinite(maxGap) && maxGap > 0 && maxGap <= 3600;
  return { valid, tau1, tau2, maxGap, totalLag };
}

export const DEFAULT_UNDERWAY_FORM = {
  tau1: "0",
  tau2: "0",
  maxGap: "5",
} as const;

export function applyUnderwayDefaultsRestore() {
  return {
    ...DEFAULT_UNDERWAY_FORM,
    loadFailed: false,
    settingsError: "",
  };
}

export function UnderwaySettingsDialog({ trackSummary, onUpdated, onClose }: Props) {
  const [tau1, setTau1] = useState<string>(DEFAULT_UNDERWAY_FORM.tau1);
  const [tau2, setTau2] = useState<string>(DEFAULT_UNDERWAY_FORM.tau2);
  const [maxGap, setMaxGap] = useState<string>(DEFAULT_UNDERWAY_FORM.maxGap);
  const [track, setTrack] = useState<TrackSummary | null>(trackSummary);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [settingsError, setSettingsError] = useState("");
  const [trackError, setTrackError] = useState("");
  const tau1Field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!loading && !loadFailed) {
      tau1Field.current?.focus();
    }
  }, [loading, loadFailed]);

  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [busy, onClose]);

  useEffect(() => {
    setTrack(trackSummary);
  }, [trackSummary]);

  const loadSettings = () => {
    setLoading(true);
    setLoadFailed(false);
    setSettingsError("");
    return getUnderwaySettings()
      .then((settings) => {
        setTau1(String(settings.tau1IntakeToTeeS));
        setTau2(String(settings.tau2TeeToDetectorS));
        setMaxGap(String(settings.maxTrackGapS));
      })
      .catch((cause) => {
        setLoadFailed(true);
        setSettingsError(errorMessage(cause));
      })
      .finally(() => {
        setLoading(false);
      });
  };

  useEffect(() => {
    let cancelled = false;
    void getUnderwaySettings()
      .then((settings) => {
        if (cancelled) return;
        setTau1(String(settings.tau1IntakeToTeeS));
        setTau2(String(settings.tau2TeeToDetectorS));
        setMaxGap(String(settings.maxTrackGapS));
      })
      .catch((cause) => {
        if (!cancelled) {
          setLoadFailed(true);
          setSettingsError(errorMessage(cause));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, []);

  const { valid: formValid, tau1: t1, tau2: t2, maxGap: gap, totalLag } = validateUnderwayForm(tau1, tau2, maxGap);

  const handleRestoreDefaults = () => {
    if (busy) return;
    const restored = applyUnderwayDefaultsRestore();
    setTau1(restored.tau1);
    setTau2(restored.tau2);
    setMaxGap(restored.maxGap);
    setLoadFailed(restored.loadFailed);
    setSettingsError(restored.settingsError);
  };

  const handleLoadTrack = async () => {
    if (busy) return;
    setTrackError("");
    setBusy(true);
    try {
      const path = await chooseTrackFile();
      if (!path) return;
      const [summary, nextResult] = await loadTrackFile(path);
      setTrack(summary);
      onUpdated(summary, nextResult);
    } catch (cause) {
      setTrackError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleClearTrack = async () => {
    if (busy) return;
    setTrackError("");
    setBusy(true);
    try {
      const nextResult = await clearTrackFile();
      setTrack(null);
      onUpdated(null, nextResult);
    } catch (cause) {
      setTrackError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async () => {
    if (!formValid || busy || loading || loadFailed) return;
    setBusy(true);
    setSettingsError("");
    const payload: UnderwayLagSettings = {
      tau1IntakeToTeeS: t1,
      tau2TeeToDetectorS: t2,
      maxTrackGapS: gap,
    };
    try {
      const nextResult = await saveUnderwaySettings(payload);
      onUpdated(nextResult ? (nextResult.trackSummary ?? null) : track, nextResult, payload);
      onClose();
    } catch (cause) {
      setSettingsError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-backdrop" onMouseDown={busy ? undefined : onClose}>
      <section
        className="column-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="underway-settings-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="dialog-heading">
          <span className="dialog-icon"><Clock3 size={20} aria-hidden="true" /></span>
          <div>
            <h2 id="underway-settings-title">走航延迟与轨迹关联</h2>
          </div>
          <button className="icon-button" type="button" aria-label="关闭走航设置" disabled={busy} onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <form noValidate onSubmit={(event) => { event.preventDefault(); void handleSave(); }}>
          <div className="dialog-body">
            <fieldset disabled={busy || loading || loadFailed} className="dialog-fields sample-fields">
              <label className="field-stack">
                <span>第一段延迟 τ1（进样口 → 四通混合，秒）</span>
                <input
                  ref={tau1Field}
                  type="number"
                  min="0"
                  max="86400"
                  step="any"
                  value={tau1}
                  onChange={(event) => setTau1(event.target.value)}
                  required
                />
              </label>
              <label className="field-stack">
                <span>第二段延迟 τ2（四通 → 检测器，秒）</span>
                <input
                  type="number"
                  min="0"
                  max="86400"
                  step="any"
                  value={tau2}
                  onChange={(event) => setTau2(event.target.value)}
                  required
                />
              </label>
              <label className="field-stack">
                <span>最大允许轨迹插值间隔（秒）</span>
                <input
                  type="number"
                  min="0.001"
                  max="3600"
                  step="any"
                  value={maxGap}
                  onChange={(event) => setMaxGap(event.target.value)}
                  required
                />
              </label>
              <output className="sample-reading">
                总流体延迟 τ1 + τ2：{Number.isFinite(totalLag) ? `${totalLag.toFixed(2)} 秒` : "—"}
              </output>
            </fieldset>

            {!loading && !loadFailed && !formValid && (
              <p className="field-error" role="status">
                请填写有限数值：τ1、τ2 须在 0 ~ 86400 秒，最大轨迹间隔须在 (0, 3600] 秒。
              </p>
            )}

            <div className="sample-source-strip dialog-track-strip">
              <Navigation size={16} aria-hidden="true" />
              <div className="sample-source-info">
                <strong>{track ? track.fileName : "未加载 GNSS 轨迹"}</strong>
                <span>
                  {track
                    ? `共 ${track.pointCount} 点（有效 ${track.validPointCount} 点）· 载入或清除立即生效`
                    : "无外部轨迹 · 载入后立即生效"}
                </span>
              </div>
              <button className="button secondary compact-button" type="button" disabled={busy} onClick={() => void handleLoadTrack()}>
                <Upload size={14} aria-hidden="true" />载入轨迹
              </button>
              {track && (
                <button className="button quiet compact-button" type="button" disabled={busy} onClick={() => void handleClearTrack()}>
                  <Trash2 size={14} aria-hidden="true" />清除
                </button>
              )}
            </div>

            {trackError && (
              <div className="field-error" role="alert">
                {trackError}
              </div>
            )}

            {settingsError && (
              <div className="field-error" role="alert">
                {settingsError}
                {loadFailed && (
                  <>
                    <button
                      className="button quiet compact-button"
                      type="button"
                      disabled={busy || loading}
                      onClick={() => void loadSettings()}
                      style={{ marginLeft: 8 }}
                    >
                      重试读取
                    </button>
                    <button
                      className="button secondary compact-button"
                      type="button"
                      disabled={busy || loading}
                      onClick={handleRestoreDefaults}
                      style={{ marginLeft: 8 }}
                    >
                      恢复默认参数
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="dialog-actions">
            <button className="button secondary" type="button" onClick={onClose} disabled={busy}>关闭</button>
            <button className="button primary" type="submit" disabled={!formValid || busy || loading || loadFailed}>
              {busy ? "保存并重算中…" : "保存持久参数"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
