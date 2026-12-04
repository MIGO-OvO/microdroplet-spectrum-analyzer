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

export function UnderwaySettingsDialog({ trackSummary, onUpdated, onClose }: Props) {
  const [tau1, setTau1] = useState("0");
  const [tau2, setTau2] = useState("0");
  const [maxGap, setMaxGap] = useState("5");
  const [track, setTrack] = useState<TrackSummary | null>(trackSummary);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const tau1Field = useRef<HTMLInputElement>(null);

  useEffect(() => { tau1Field.current?.focus(); }, []);

  useEffect(() => {
    setTrack(trackSummary);
  }, [trackSummary]);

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
        if (!cancelled) setError(errorMessage(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, []);

  const t1 = Number(tau1);
  const t2 = Number(tau2);
  const gap = Number(maxGap);
  const totalLag = Number.isFinite(t1) && Number.isFinite(t2) ? t1 + t2 : NaN;
  const formValid =
    Number.isFinite(t1) && t1 >= 0 && t1 <= 86400
    && Number.isFinite(t2) && t2 >= 0 && t2 <= 86400
    && Number.isFinite(gap) && gap > 0 && gap <= 3600;

  const handleLoadTrack = async () => {
    setError("");
    try {
      const path = await chooseTrackFile();
      if (!path) return;
      setBusy(true);
      const [summary, nextResult] = await loadTrackFile(path);
      setTrack(summary);
      onUpdated(summary, nextResult);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleClearTrack = async () => {
    setError("");
    setBusy(true);
    try {
      const nextResult = await clearTrackFile();
      setTrack(null);
      onUpdated(null, nextResult);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async () => {
    if (!formValid || busy) return;
    setBusy(true);
    setError("");
    const payload: UnderwayLagSettings = {
      tau1IntakeToTeeS: t1,
      tau2TeeToDetectorS: t2,
      maxTrackGapS: gap,
    };
    try {
      const nextResult = await saveUnderwaySettings(payload);
      onUpdated(track, nextResult, payload);
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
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
        onKeyDown={(event) => { if (event.key === "Escape" && !busy) onClose(); }}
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

        <form onSubmit={(event) => { event.preventDefault(); void handleSave(); }}>
          <div className="dialog-body">
            <fieldset disabled={busy || loading} className="dialog-fields sample-fields">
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
                  min="0.1"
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

            <div className="sample-source-strip dialog-track-strip">
              <Navigation size={16} aria-hidden="true" />
              <div className="sample-source-info">
                <strong>{track ? track.fileName : "未加载 GNSS 轨迹"}</strong>
                <span>
                  {track
                    ? `共 ${track.pointCount} 点（有效 ${track.validPointCount} 点）`
                    : "无外部轨迹"}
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

            {error && <p className="field-error" role="alert">{error}</p>}
          </div>

          <div className="dialog-actions">
            <button className="button secondary" type="button" onClick={onClose} disabled={busy}>取消</button>
            <button className="button primary" type="submit" disabled={!formValid || busy || loading}>
              {busy ? "保存并重算中…" : "保存持久参数"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
