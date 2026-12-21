use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::models::{DropletMeasurement, StableSegment};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct UnderwayLagSettings {
    pub tau1_intake_to_tee_s: f64,
    pub tau2_tee_to_detector_s: f64,
    pub max_track_gap_s: f64,
}

impl Default for UnderwayLagSettings {
    fn default() -> Self {
        Self {
            tau1_intake_to_tee_s: 0.0,
            tau2_tee_to_detector_s: 0.0,
            max_track_gap_s: 5.0,
        }
    }
}

impl UnderwayLagSettings {
    pub fn total_lag_s(&self) -> f64 {
        self.tau1_intake_to_tee_s + self.tau2_tee_to_detector_s
    }

    pub fn validate(&self) -> Result<(), String> {
        if !self.tau1_intake_to_tee_s.is_finite()
            || self.tau1_intake_to_tee_s < 0.0
            || self.tau1_intake_to_tee_s > 86_400.0
        {
            return Err("第一段延迟 τ1（进样口 → 四通）须为 0 ~ 86400 秒的有限数值。".into());
        }
        if !self.tau2_tee_to_detector_s.is_finite()
            || self.tau2_tee_to_detector_s < 0.0
            || self.tau2_tee_to_detector_s > 86_400.0
        {
            return Err("第二段延迟 τ2（四通 → 检测器）须为 0 ~ 86400 秒的有限数值。".into());
        }
        if !self.max_track_gap_s.is_finite()
            || self.max_track_gap_s <= 0.0
            || self.max_track_gap_s > 3_600.0
        {
            return Err("最大轨迹插值间隔须在 (0, 3600] 秒范围内。".into());
        }
        Ok(())
    }
}

pub fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("underway_settings.json"))
        .map_err(|error| format!("无法获取走航延迟配置目录：{error}"))
}

pub fn load_settings_from_path(path: &Path) -> Result<UnderwayLagSettings, String> {
    match fs::read_to_string(path) {
        Ok(raw) => {
            let parsed: UnderwayLagSettings = serde_json::from_str(&raw)
                .map_err(|error| format!("读取走航延迟配置失败：{error}"))?;
            parsed.validate()?;
            Ok(parsed)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(UnderwayLagSettings::default())
        }
        Err(error) => Err(format!("读取走航延迟配置失败：{error}")),
    }
}

pub fn save_settings_to_path(
    path: &Path,
    settings: &UnderwayLagSettings,
) -> Result<UnderwayLagSettings, String> {
    settings.validate()?;
    let parent = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|error| format!("创建走航配置目录失败：{error}"))?;
    let body = serde_json::to_string_pretty(settings)
        .map_err(|error| format!("序列化走航延迟配置失败：{error}"))?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|error| format!("创建走航临时配置文件失败：{error}"))?;
    temp.write_all(body.as_bytes())
        .map_err(|error| format!("写入走航延迟配置失败：{error}"))?;
    temp.as_file()
        .sync_all()
        .map_err(|error| format!("刷盘走航延迟配置失败：{error}"))?;
    temp.persist(path)
        .map_err(|error| format!("保存走航延迟配置失败：{}", error.error))?;
    Ok(settings.clone())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackPoint {
    pub timestamp_ms: f64,
    pub wgs84_lat: Option<f64>,
    pub wgs84_lng: Option<f64>,
    pub valid: bool,
    pub position_source: Option<String>,
    pub simulated: bool,
    pub preroll: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackSummary {
    pub file_name: String,
    pub point_count: usize,
    pub valid_point_count: usize,
    pub start_ms: Option<f64>,
    pub end_ms: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct TrackDataset {
    pub mission_id: Option<String>,
    pub file_name: String,
    pub points: Vec<TrackPoint>,
}

impl TrackDataset {
    pub fn matches_mission(&self, mission: Option<&str>) -> bool {
        self.mission_id.as_deref().zip(mission).is_none_or(|(a, b)| a == b)
    }

    pub fn summary(&self) -> TrackSummary {
        let valid_point_count = self.points.iter().filter(|pt| pt.valid).count();
        TrackSummary {
            file_name: self.file_name.clone(),
            point_count: self.points.len(),
            valid_point_count,
            start_ms: self.points.first().map(|pt| pt.timestamp_ms),
            end_ms: self.points.last().map(|pt| pt.timestamp_ms),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GeoAssociationStatus {
    Interpolated,
    Exact,
    Simulated,
    GpsLost,
    TrackGapExceeded,
    BeforeTrackStart,
    AfterTrackEnd,
    MissingDetectTimestamp,
    NoTrack,
}

impl GeoAssociationStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Interpolated => "interpolated",
            Self::Exact => "exact",
            Self::Simulated => "simulated",
            Self::GpsLost => "gps_lost",
            Self::TrackGapExceeded => "track_gap_exceeded",
            Self::BeforeTrackStart => "before_track_start",
            Self::AfterTrackEnd => "after_track_end",
            Self::MissingDetectTimestamp => "missing_detect_timestamp",
            Self::NoTrack => "no_track",
        }
    }

    pub fn zh_label(self) -> &'static str {
        match self {
            Self::Interpolated => "已轨迹插值",
            Self::Exact => "轨迹精确匹配",
            Self::Simulated => "模拟轨迹匹配",
            Self::GpsLost => "GPS丢失",
            Self::TrackGapExceeded => "轨迹间隔超限",
            Self::BeforeTrackStart => "早于轨迹起点",
            Self::AfterTrackEnd => "晚于轨迹终点",
            Self::MissingDetectTimestamp => "缺少检测时间戳",
            Self::NoTrack => "未加载轨迹",
        }
    }
}

impl std::fmt::Display for GeoAssociationStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DropletGeoAssociation {
    pub measurement_number: usize,
    pub high_segment: usize,
    pub loop_index: Option<i64>,
    pub detect_time_ms: Option<f64>,
    pub tee_mix_time_ms: Option<f64>,
    pub intake_time_ms: Option<f64>,
    pub total_lag_s: f64,
    pub wgs84_lat: Option<f64>,
    pub wgs84_lng: Option<f64>,
    pub interpolated: bool,
    pub simulated: bool,
    pub preroll_used: bool,
    pub track_gap_s: Option<f64>,
    pub status: GeoAssociationStatus,
}

fn find_header(headers: &csv::StringRecord, candidates: &[&str]) -> Option<usize> {
    let normalized: Vec<String> = headers
        .iter()
        .map(|h| h.trim_start_matches('\u{feff}').trim().to_ascii_lowercase())
        .collect();
    candidates
        .iter()
        .find_map(|cand| normalized.iter().position(|h| h == cand))
}

fn parse_optional_f64(row: &csv::StringRecord, col: Option<usize>) -> Option<f64> {
    col.and_then(|idx| row.get(idx))
        .and_then(|val| val.trim().parse::<f64>().ok())
        .filter(|val| val.is_finite())
}

fn parse_bool_flag(raw: Option<&str>, default_value: bool) -> bool {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("true" | "1" | "yes") => true,
        Some("false" | "0" | "no") => false,
        _ => default_value,
    }
}

pub(crate) const MAX_TRACK_CSV_BYTES: u64 = 128 * 1024 * 1024;

pub(crate) struct BoundedReader<R> {
    inner: R,
    remaining: u64,
    limit: u64,
    label: &'static str,
}

impl<R> BoundedReader<R> {
    pub(crate) fn new(inner: R, limit: u64, label: &'static str) -> Self {
        Self {
            inner,
            remaining: limit,
            limit,
            label,
        }
    }
}

impl<R: Read> Read for BoundedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let cap = (self.remaining.saturating_add(1) as usize).min(buf.len());
        if cap == 0 {
            return Ok(0);
        }
        let n = self.inner.read(&mut buf[..cap])?;
        if (n as u64) > self.remaining {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("{}超出安全大小上限 ({} 字节)", self.label, self.limit),
            ));
        }
        self.remaining -= n as u64;
        Ok(n)
    }
}

fn is_gps_lost(pt: &TrackPoint) -> bool {
    !pt.valid && pt.position_source.as_deref() == Some("gps_lost")
}

pub fn load_track_from_reader<R: Read>(reader: R, file_name: String) -> Result<TrackDataset, String> {
    let mut csv_reader = csv::ReaderBuilder::new().flexible(true).from_reader(reader);
    let headers = csv_reader
        .headers()
        .map_err(|error| format!("无法读取轨迹 CSV 表头：{error}"))?
        .clone();

    if find_header(
        &headers,
        &[
            "voltage",
            "absorbance",
            "intensity",
            "wavelength",
            "sample_id",
            "frame_index",
            "spectrum",
        ],
    )
    .is_some()
    {
        return Err("检测到原始光谱或采样数据表头，请选择 GNSS 轨迹 CSV（track.csv）而非 raw.csv。".into());
    }

    let ts_ms_col = find_header(&headers, &["received_at_ms", "timestamp_ms", "time_ms"]);
    let ts_sec_col = find_header(&headers, &["received_at", "timestamp", "time"]);
    if ts_ms_col.is_none() && ts_sec_col.is_none() {
        return Err("轨迹 CSV 缺少时间戳列（received_at_ms 或 received_at）。".into());
    }
    let lat_col = find_header(&headers, &["wgs84_lat", "lat", "latitude", "纬度"])
        .ok_or("轨迹 CSV 缺少纬度列（wgs84_lat / lat）。")?;
    let lng_col = find_header(&headers, &["wgs84_lng", "lng", "lon", "longitude", "经度"])
        .ok_or("轨迹 CSV 缺少经度列（wgs84_lng / lng）。")?;
    let mission_col = find_header(&headers, &["mission_id"]);
    let mut mission_id: Option<String> = None;
    let valid_col = find_header(&headers, &["valid"]);
    let source_col = find_header(&headers, &["position_source"]);
    let simulated_col = find_header(&headers, &["simulated"]);
    let preroll_col = find_header(&headers, &["preroll"]);

    let mut points = Vec::new();
    let mut row = csv::StringRecord::new();
    while csv_reader
        .read_record(&mut row)
        .map_err(|error| format!("轨迹 CSV 数据行格式错误：{error}"))?
    {
        if let Some(id) = mission_col.and_then(|i| row.get(i)).map(str::trim).filter(|s| !s.is_empty()) {
            if mission_id.as_deref().is_some_and(|old| old != id) {
                return Err("轨迹包含多个任务，请选择单个任务的轨迹。".into());
            }
            mission_id.get_or_insert_with(|| id.to_owned());
        }
        let timestamp_ms = parse_optional_f64(&row, ts_ms_col)
            .or_else(|| parse_optional_f64(&row, ts_sec_col).map(|sec| sec * 1000.0));
        let Some(timestamp_ms) = timestamp_ms else {
            continue;
        };
        let lat = parse_optional_f64(&row, Some(lat_col)).filter(|v| (-90.0..=90.0).contains(v));
        let lng =
            parse_optional_f64(&row, Some(lng_col)).filter(|v| (-180.0..=180.0).contains(v));
        let explicit_valid = valid_col
            .and_then(|idx| row.get(idx))
            .map(|raw| parse_bool_flag(Some(raw), true))
            .unwrap_or(true);
        let valid = explicit_valid && lat.is_some() && lng.is_some();
        let position_source = source_col
            .and_then(|idx| row.get(idx))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let explicit_simulated = simulated_col
            .and_then(|idx| row.get(idx))
            .map(|raw| parse_bool_flag(Some(raw), false))
            .unwrap_or(false);
        let simulated = explicit_simulated || position_source.as_deref() == Some("lab_sim");
        let preroll = preroll_col
            .and_then(|idx| row.get(idx))
            .map(|raw| parse_bool_flag(Some(raw), false))
            .unwrap_or(false);
        points.push(TrackPoint {
            timestamp_ms,
            wgs84_lat: if valid { lat } else { None },
            wgs84_lng: if valid { lng } else { None },
            valid,
            position_source,
            simulated,
            preroll,
        });
    }

    if points.is_empty() {
        return Err("轨迹 CSV 中没有有效的轨迹记录。".into());
    }
    points.sort_by(|a, b| a.timestamp_ms.total_cmp(&b.timestamp_ms));
    let mut deduped: Vec<TrackPoint> = Vec::with_capacity(points.len());
    for pt in points {
        if let Some(prev) = deduped.last_mut()
            && (prev.timestamp_ms - pt.timestamp_ms).abs() <= 1e-9
        {
            if is_gps_lost(prev) || is_gps_lost(&pt) {
                let pt_is_lost = is_gps_lost(&pt);
                if !is_gps_lost(prev) || pt_is_lost {
                    prev.wgs84_lat = None;
                    prev.wgs84_lng = None;
                    prev.valid = false;
                    prev.position_source = Some("gps_lost".to_owned());
                    prev.preroll = if is_gps_lost(prev) && pt_is_lost {
                        prev.preroll && pt.preroll
                    } else {
                        pt.preroll
                    };
                }
            } else {
                let prefer_incoming = (!prev.valid && pt.valid)
                    || (prev.valid && pt.valid && (prev.preroll || !pt.preroll));
                if prefer_incoming {
                    prev.wgs84_lat = pt.wgs84_lat;
                    prev.wgs84_lng = pt.wgs84_lng;
                    prev.valid = pt.valid;
                    if pt.position_source.is_some() {
                        prev.position_source = pt.position_source;
                    }
                    prev.preroll = pt.preroll;
                } else if prev.valid && pt.valid {
                    prev.preroll = prev.preroll && pt.preroll;
                }
            }
            prev.simulated = prev.simulated || pt.simulated;
            continue;
        }
        deduped.push(pt);
    }
    Ok(TrackDataset {
        mission_id,
        file_name,
        points: deduped,
    })
}

pub fn load_track_from_path(path: &Path) -> Result<TrackDataset, String> {
    let file =
        fs::File::open(path).map_err(|error| format!("无法打开轨迹文件 {}：{error}", path.display()))?;
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("track.csv")
        .to_owned();
    load_track_from_reader(BoundedReader::new(file, MAX_TRACK_CSV_BYTES, "轨迹文件"), name)
}

fn time_tol_ms(t: f64) -> f64 {
    (t.abs() * 1e-14).max(1e-2)
}

fn interpolate_longitude(a: f64, b: f64, alpha: f64) -> f64 {
    let mut delta = b - a;
    if delta > 180.0 {
        delta -= 360.0;
    } else if delta < -180.0 {
        delta += 360.0;
    }
    let mut lng = a + alpha * delta;
    if lng > 180.0 {
        lng -= 360.0;
    } else if lng < -180.0 {
        lng += 360.0;
    }
    lng
}

fn segment_detect_time_ms(
    m: &DropletMeasurement,
    segment: Option<&StableSegment>,
    timestamps: Option<&[Option<f64>]>,
) -> Option<f64> {
    let ts = timestamps?;
    let center_ts = ts
        .get(m.center_index)
        .copied()
        .flatten()
        .filter(|v| v.is_finite());
    if let Some(seg) = segment
        && seg.start_index < ts.len()
        && seg.start_index <= seg.end_index
    {
        let end = seg.end_index.min(ts.len() - 1);
        let slice = &ts[seg.start_index..=end];
        let first = slice.iter().flatten().copied().find(|v| v.is_finite());
        let last = slice.iter().rev().flatten().copied().find(|v| v.is_finite());
        if let (Some(a), Some(b)) = (first, last) {
            if b >= a {
                return Some(a + 0.5 * (b - a));
            }
            if let Some(center) = center_ts {
                return Some(center);
            }
            return Some(a + 0.5 * (b - a));
        }
    }
    center_ts
}

fn segment_loop_index(
    m: &DropletMeasurement,
    segment: Option<&StableSegment>,
    loop_indices: Option<&[Option<i64>]>,
) -> Option<i64> {
    let loops = loop_indices?;
    let center_loop = loops.get(m.center_index).copied().flatten();
    if let Some(seg) = segment
        && seg.start_index < loops.len()
        && seg.start_index <= seg.end_index
    {
        let end = seg.end_index.min(loops.len() - 1);
        let mut counts: HashMap<i64, usize> = HashMap::new();
        for item in &loops[seg.start_index..=end] {
            if let Some(v) = item {
                *counts.entry(*v).or_insert(0) += 1;
            }
        }
        if let Some((&best_loop, _)) = counts.iter().max_by(|&(&la, &ca), &(&lb, &cb)| {
            ca.cmp(&cb)
                .then_with(|| (Some(la) == center_loop).cmp(&(Some(lb) == center_loop)))
                .then_with(|| lb.cmp(&la))
        }) {
            return Some(best_loop);
        }
    }
    center_loop
}

fn unlocated_assoc(
    m: &DropletMeasurement,
    loop_index: Option<i64>,
    detect_time_ms: Option<f64>,
    tee_mix_time_ms: Option<f64>,
    intake_time_ms: Option<f64>,
    total_lag_s: f64,
    status: GeoAssociationStatus,
) -> DropletGeoAssociation {
    DropletGeoAssociation {
        measurement_number: m.number,
        high_segment: m.high_segment,
        loop_index,
        detect_time_ms,
        tee_mix_time_ms,
        intake_time_ms,
        total_lag_s,
        wgs84_lat: None,
        wgs84_lng: None,
        interpolated: false,
        simulated: false,
        preroll_used: false,
        track_gap_s: None,
        status,
    }
}

pub fn associate_droplets(
    measurements: &[DropletMeasurement],
    segments: &[StableSegment],
    detection_timestamps_ms: Option<&[Option<f64>]>,
    loop_indices: Option<&[Option<i64>]>,
    track: Option<&TrackDataset>,
    settings: &UnderwayLagSettings,
) -> Vec<DropletGeoAssociation> {
    let settings_valid = settings.validate().is_ok();
    let total_lag_s = if settings_valid {
        settings.total_lag_s()
    } else {
        0.0
    };
    let segment_map: HashMap<usize, &StableSegment> =
        segments.iter().map(|s| (s.number, s)).collect();

    measurements
        .iter()
        .map(|m| {
            let segment = segment_map.get(&m.high_segment).copied();
            let loop_index = segment_loop_index(m, segment, loop_indices);
            let detect_time_ms = segment_detect_time_ms(m, segment, detection_timestamps_ms);
            let Some(detect_ms) = detect_time_ms else {
                return unlocated_assoc(
                    m,
                    loop_index,
                    None,
                    None,
                    None,
                    total_lag_s,
                    GeoAssociationStatus::MissingDetectTimestamp,
                );
            };
            if !settings_valid {
                return unlocated_assoc(
                    m,
                    loop_index,
                    Some(detect_ms),
                    None,
                    None,
                    total_lag_s,
                    GeoAssociationStatus::NoTrack,
                );
            }
            let tee_mix_ms = detect_ms - settings.tau2_tee_to_detector_s * 1000.0;
            let intake_ms = detect_ms - total_lag_s * 1000.0;
            if !tee_mix_ms.is_finite() || !intake_ms.is_finite() {
                return unlocated_assoc(
                    m,
                    loop_index,
                    Some(detect_ms),
                    None,
                    None,
                    total_lag_s,
                    GeoAssociationStatus::MissingDetectTimestamp,
                );
            }
            let Some(track_data) = track.filter(|t| !t.points.is_empty()) else {
                return unlocated_assoc(
                    m,
                    loop_index,
                    Some(detect_ms),
                    Some(tee_mix_ms),
                    Some(intake_ms),
                    total_lag_s,
                    GeoAssociationStatus::NoTrack,
                );
            };

            let points = &track_data.points;
            let start_tol = time_tol_ms(points[0].timestamp_ms);
            if intake_ms < points[0].timestamp_ms - start_tol {
                return unlocated_assoc(
                    m,
                    loop_index,
                    Some(detect_ms),
                    Some(tee_mix_ms),
                    Some(intake_ms),
                    total_lag_s,
                    GeoAssociationStatus::BeforeTrackStart,
                );
            }
            let end_tol = time_tol_ms(points[points.len() - 1].timestamp_ms);
            if intake_ms > points[points.len() - 1].timestamp_ms + end_tol {
                return unlocated_assoc(
                    m,
                    loop_index,
                    Some(detect_ms),
                    Some(tee_mix_ms),
                    Some(intake_ms),
                    total_lag_s,
                    GeoAssociationStatus::AfterTrackEnd,
                );
            }

            let idx = points.partition_point(|pt| pt.timestamp_ms <= intake_ms);
            let tol = time_tol_ms(intake_ms);
            let exact_candidate = [idx.checked_sub(1), (idx < points.len()).then_some(idx)]
                .into_iter()
                .flatten()
                .filter_map(|i| {
                    let diff = (points[i].timestamp_ms - intake_ms).abs();
                    (diff <= tol).then_some((i, diff))
                })
                .min_by(|a, b| a.1.total_cmp(&b.1));
            if let Some((exact_idx, _)) = exact_candidate {
                let pt = &points[exact_idx];
                if !pt.valid {
                    return DropletGeoAssociation {
                        measurement_number: m.number,
                        high_segment: m.high_segment,
                        loop_index,
                        detect_time_ms: Some(detect_ms),
                        tee_mix_time_ms: Some(tee_mix_ms),
                        intake_time_ms: Some(intake_ms),
                        total_lag_s,
                        wgs84_lat: None,
                        wgs84_lng: None,
                        interpolated: false,
                        simulated: pt.simulated,
                        preroll_used: pt.preroll,
                        track_gap_s: Some(0.0),
                        status: GeoAssociationStatus::GpsLost,
                    };
                }
                return DropletGeoAssociation {
                    measurement_number: m.number,
                    high_segment: m.high_segment,
                    loop_index,
                    detect_time_ms: Some(detect_ms),
                    tee_mix_time_ms: Some(tee_mix_ms),
                    intake_time_ms: Some(intake_ms),
                    total_lag_s,
                    wgs84_lat: pt.wgs84_lat,
                    wgs84_lng: pt.wgs84_lng,
                    interpolated: false,
                    simulated: pt.simulated,
                    preroll_used: pt.preroll,
                    track_gap_s: Some(0.0),
                    status: if pt.simulated {
                        GeoAssociationStatus::Simulated
                    } else {
                        GeoAssociationStatus::Exact
                    },
                };
            }

            if idx == 0 {
                return unlocated_assoc(
                    m,
                    loop_index,
                    Some(detect_ms),
                    Some(tee_mix_ms),
                    Some(intake_ms),
                    total_lag_s,
                    GeoAssociationStatus::BeforeTrackStart,
                );
            }
            if idx >= points.len() {
                return unlocated_assoc(
                    m,
                    loop_index,
                    Some(detect_ms),
                    Some(tee_mix_ms),
                    Some(intake_ms),
                    total_lag_s,
                    GeoAssociationStatus::AfterTrackEnd,
                );
            }

            let left = &points[idx - 1];
            let right = &points[idx];
            let gap_ms = (right.timestamp_ms - left.timestamp_ms).max(0.0);
            let gap_s = gap_ms / 1000.0;
            if !left.valid || !right.valid {
                return DropletGeoAssociation {
                    measurement_number: m.number,
                    high_segment: m.high_segment,
                    loop_index,
                    detect_time_ms: Some(detect_ms),
                    tee_mix_time_ms: Some(tee_mix_ms),
                    intake_time_ms: Some(intake_ms),
                    total_lag_s,
                    wgs84_lat: None,
                    wgs84_lng: None,
                    interpolated: false,
                    simulated: left.simulated || right.simulated,
                    preroll_used: left.preroll || right.preroll,
                    track_gap_s: Some(gap_s),
                    status: GeoAssociationStatus::GpsLost,
                };
            }
            if gap_s > settings.max_track_gap_s {
                return DropletGeoAssociation {
                    measurement_number: m.number,
                    high_segment: m.high_segment,
                    loop_index,
                    detect_time_ms: Some(detect_ms),
                    tee_mix_time_ms: Some(tee_mix_ms),
                    intake_time_ms: Some(intake_ms),
                    total_lag_s,
                    wgs84_lat: None,
                    wgs84_lng: None,
                    interpolated: false,
                    simulated: left.simulated || right.simulated,
                    preroll_used: left.preroll || right.preroll,
                    track_gap_s: Some(gap_s),
                    status: GeoAssociationStatus::TrackGapExceeded,
                };
            }

            let alpha = if gap_ms > 0.0 {
                ((intake_ms - left.timestamp_ms) / gap_ms).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let lat = left
                .wgs84_lat
                .zip(right.wgs84_lat)
                .map(|(a, b)| a + alpha * (b - a));
            let lng = left
                .wgs84_lng
                .zip(right.wgs84_lng)
                .map(|(a, b)| interpolate_longitude(a, b, alpha));
            let simulated = left.simulated || right.simulated;
            let preroll_used = left.preroll || right.preroll;
            DropletGeoAssociation {
                measurement_number: m.number,
                high_segment: m.high_segment,
                loop_index,
                detect_time_ms: Some(detect_ms),
                tee_mix_time_ms: Some(tee_mix_ms),
                intake_time_ms: Some(intake_ms),
                total_lag_s,
                wgs84_lat: lat,
                wgs84_lng: lng,
                interpolated: true,
                simulated,
                preroll_used,
                track_gap_s: Some(gap_s),
                status: if simulated {
                    GeoAssociationStatus::Simulated
                } else {
                    GeoAssociationStatus::Interpolated
                },
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{QualityFlag, ReferenceMode};

    fn dummy_measurement(number: usize, high_segment: usize, center_index: usize) -> DropletMeasurement {
        DropletMeasurement {
            number,
            high_segment,
            left_low_segment: None,
            right_low_segment: None,
            center: center_index as f64,
            center_index,
            high_level: 0.42,
            left_low_level: Some(0.02),
            right_low_level: Some(0.02),
            baseline_reference: 0.02,
            corrected_signal: 0.40,
            reference_mode: ReferenceMode::Interpolated,
            confidence: 1.0,
            quality_flags: Vec::<QualityFlag>::new(),
        }
    }

    #[test]
    fn ros_download_tracks_match_optical_frames_after_lag() {
        use crate::{data, models::LoadDataRequest};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("survey.csv");
        std::fs::write(&path, concat!(
            "sample_id,mission_id,mission_type,received_at_ms,absorbance,loop_index,track_received_at_ms,track_wgs84_lat,track_wgs84_lng,track_valid,track_simulated,track_preroll\n",
            "s1,m1,underway_survey,100000,0,1,100000,30,120,1,0,0\n",
            "s1,m1,underway_survey,101000,0.1,2,100000,30,120,1,0,0\n",
            "s1,m1,underway_survey,102000,0.2,3,102000,30.002,120,1,0,0\n",
            "s1,m1,underway_survey,103000,0.3,4,103000,,,0,0,0\n",
            "s1,m1,underway_survey,106000,0.4,5,,,,,,\n",
        )).unwrap();
        std::fs::write(dir.path().join("track.csv"),
            "mission_id,received_at_ms,wgs84_lat,wgs84_lng\nother,101000,20,110\n").unwrap();
        let load = |path: &Path| {
            let path = path.display().to_string();
            let inspection = data::inspect(&path).unwrap();
            data::load_with_track(&LoadDataRequest { path, data_column_index: inspection.suggested_signal_column.unwrap(),
                time_column_index: None, sample_key: None }, 1).unwrap()
        };
        let (ds, _, _) = load(&path);
        assert!(ds.track_load_warning.as_deref().unwrap().contains("任务编号"));
        let check = |path: &Path, count: usize| {
            let (ds, meta, track) = load(path);
            assert_eq!(ds.underway, Some(true));
            assert_eq!(meta.unwrap().mission_type.as_deref(), Some("underway_survey"));
            let track = track.unwrap();
            assert_eq!(track.points.len(), count);
            let result = associate_droplets(&[dummy_measurement(1, 1, 2)], &[],
                ds.detection_timestamps_ms.as_deref().map(Vec::as_slice), ds.loop_indices.as_deref().map(Vec::as_slice),
                Some(&track), &UnderwayLagSettings { tau1_intake_to_tee_s: 0.4, tau2_tee_to_detector_s: 0.6, max_track_gap_s: 5.0 });
            assert_eq!(result[0].intake_time_ms, Some(101000.0));
            assert_eq!(result[0].loop_index, Some(3));
            assert!((result[0].wgs84_lat.unwrap() - 30.001).abs() < 1e-9);
            assert!(!track.points.last().unwrap().valid);
        };
        check(&path, 3);
        if let Ok(folder) = std::env::var("USV_TEST_ROS_DOWNLOADS") {
            check(&Path::new(&folder).join("fixture.csv"), 3);
            check(&Path::new(&folder).join("fixture.zip"), 4);
        }
        let fixed = std::fs::read_to_string(&path).unwrap().replace("underway_survey", "waypoint_sampling");
        std::fs::write(&path, fixed).unwrap();
        let (ds, _, track) = load(&path);
        assert_eq!(ds.underway, Some(false));
        assert!(track.is_none());
    }

    #[test]
    fn settings_persistence_round_trip_and_validation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("underway_settings.json");
        assert_eq!(load_settings_from_path(&path).unwrap(), UnderwayLagSettings::default());

        let custom = UnderwayLagSettings {
            tau1_intake_to_tee_s: 14.5,
            tau2_tee_to_detector_s: 28.0,
            max_track_gap_s: 8.0,
        };
        save_settings_to_path(&path, &custom).unwrap();
        assert_eq!(load_settings_from_path(&path).unwrap(), custom);

        let invalid = UnderwayLagSettings {
            tau1_intake_to_tee_s: -1.0,
            tau2_tee_to_detector_s: 5.0,
            max_track_gap_s: 5.0,
        };
        assert!(save_settings_to_path(&path, &invalid).is_err());
    }

    #[test]
    fn linear_interpolation_preroll_gps_lost_and_gap_rejection() {
        let csv_data = "\
track_index,received_at_ms,wgs84_lat,wgs84_lng,valid,preroll,position_source
0,90000,30.0000,120.0000,true,true,real
1,100000,30.0010,120.0010,true,false,real
2,102000,30.0020,120.0020,true,false,real
3,103000,,,false,false,gps_lost
4,104000,30.0030,120.0030,true,false,real
5,120000,30.0040,120.0040,true,false,real
";
        let track = load_track_from_reader(csv_data.as_bytes(), "track.csv".into()).unwrap();
        let settings = UnderwayLagSettings {
            tau1_intake_to_tee_s: 3.0,
            tau2_tee_to_detector_s: 7.0,
            max_track_gap_s: 5.0,
        };
        // total lag = 10_000 ms
        // m1 detect=105000 -> intake=95000 -> halfway between preroll(90000) & (100000), wait gap=10s > 5s unless max_track_gap=15; test preroll with max_gap=12s too!
        // m2 detect=111000 -> intake=101000 -> midpoint between 100000 and 102000 (gap 2s <= 5s)
        // m3 detect=113500 -> intake=103500 -> touches gps_lost at 103000
        // m4 detect=120000 -> intake=110000 -> gap between 104000 and 120000 is 16s > 5s
        // m5 detect=140000 -> intake=130000 -> after track end
        let timestamps = vec![
            Some(105_000.0),
            Some(111_000.0),
            Some(113_500.0),
            Some(120_000.0),
            Some(140_000.0),
        ];
        let measurements = vec![
            dummy_measurement(1, 1, 0),
            dummy_measurement(2, 3, 1),
            dummy_measurement(3, 5, 2),
            dummy_measurement(4, 7, 3),
            dummy_measurement(5, 9, 4),
        ];

        let loops = vec![Some(1), Some(2), Some(2), Some(3), Some(4)];
        let assocs = associate_droplets(&measurements, &[], Some(&timestamps), Some(&loops), Some(&track), &settings);
        assert_eq!(assocs[0].status, GeoAssociationStatus::TrackGapExceeded);
        assert_eq!(assocs[0].loop_index, Some(1));
        assert!(assocs[0].preroll_used);

        assert_eq!(assocs[1].status, GeoAssociationStatus::Interpolated);
        assert_eq!(assocs[1].loop_index, Some(2));
        assert!((assocs[1].wgs84_lat.unwrap() - 30.0015).abs() < 1e-9);
        assert!((assocs[1].wgs84_lng.unwrap() - 120.0015).abs() < 1e-9);
        assert_eq!(assocs[1].tee_mix_time_ms, Some(104_000.0));
        assert_eq!(assocs[1].intake_time_ms, Some(101_000.0));

        assert_eq!(assocs[2].status, GeoAssociationStatus::GpsLost);
        assert!(assocs[2].wgs84_lat.is_none());

        assert_eq!(assocs[3].status, GeoAssociationStatus::TrackGapExceeded);
        assert_eq!(assocs[4].status, GeoAssociationStatus::AfterTrackEnd);

        // With larger gap threshold, preroll point is interpolated cleanly
        let wide = UnderwayLagSettings {
            max_track_gap_s: 15.0,
            ..settings
        };
        let wide_assocs = associate_droplets(&measurements[..1], &[], Some(&timestamps), Some(&loops), Some(&track), &wide);
        assert_eq!(wide_assocs[0].status, GeoAssociationStatus::Interpolated);
        assert_eq!(wide_assocs[0].loop_index, Some(1));
        assert!(wide_assocs[0].preroll_used);
        assert!((wide_assocs[0].wgs84_lat.unwrap() - 30.0005).abs() < 1e-9);
    }

    #[test]
    fn covers_all_statuses_ulp_epoch_duplicates_lab_sim_and_antimeridian() {
        // Partial JSON serde(default)
        let partial: UnderwayLagSettings = serde_json::from_str(r#"{"tau1IntakeToTeeS": 2.5}"#).unwrap();
        assert_eq!(partial.tau1_intake_to_tee_s, 2.5);
        assert_eq!(partial.tau2_tee_to_detector_s, 0.0);
        assert_eq!(partial.max_track_gap_s, 5.0);

        // BOM + whitespace header, duplicate timestamps, blank simulated masked by lab_sim, antimeridian
        let base_ms: f64 = 1_770_000_000_000.0;
        let csv_data = format!(
            "\u{feff} received_at_ms,wgs84_lat,wgs84_lng,valid,position_source,simulated,preroll\n\
             {t2},10.0,-179.9,true,gps,false,false\n\
             {t0},10.0,179.9,true,gps,,true\n\
             {t0},,,false,,false,false\n\
             {t1},20.0,179.95,true,lab_sim,,false\n\
             {t3},30.0,180.0,true,gps,false,false\n",
            t0 = base_ms as i64,
            t1 = (base_ms + 1_000.0) as i64,
            t2 = (base_ms + 2_000.0) as i64,
            t3 = (base_ms + 10_000.0) as i64,
        );
        let track = load_track_from_reader(csv_data.as_bytes(), "track.csv".into()).unwrap();
        assert_eq!(track.points.len(), 4);
        assert!(track.points[0].valid);
        assert!(track.points[0].preroll);
        assert!(track.points[1].simulated);

        let settings = UnderwayLagSettings {
            tau1_intake_to_tee_s: 1.5,
            tau2_tee_to_detector_s: 2.5,
            max_track_gap_s: 5.0,
        };
        // total lag = 4000 ms
        // idx 0: missing detect ts (NaN) -> MissingDetectTimestamp
        // idx 1: left tolerance match on t0 + 0.002 ms -> Exact
        // idx 2: right-edge match within tol (t2 - 0.002 ms) -> Exact on t2 even though idx-1 is t1
        // idx 3: t1 exact -> Simulated
        // idx 4: t0 - 1.0 -> BeforeTrackStart
        // idx 5: antimeridian midpoint between t0 (179.9) and t2 (-179.9): test separately with clean 2-pt track
        let timestamps = vec![
            Some(f64::NAN),
            Some(base_ms + 4_000.0 + 0.002),
            Some(base_ms + 6_000.0 - 0.002),
            Some(base_ms + 5_000.0),
            Some(base_ms + 3_990.0),
        ];
        let measurements: Vec<_> = (0..5).map(|i| dummy_measurement(i + 1, i + 1, i)).collect();
        let assocs = associate_droplets(&measurements, &[], Some(&timestamps), None, Some(&track), &settings);
        assert_eq!(assocs[0].status, GeoAssociationStatus::MissingDetectTimestamp);
        assert_eq!(assocs[1].status, GeoAssociationStatus::Exact);
        assert_eq!(assocs[2].status, GeoAssociationStatus::Exact);
        assert_eq!(assocs[2].wgs84_lng, Some(-179.9));
        assert_eq!(assocs[3].status, GeoAssociationStatus::Simulated);
        assert_eq!(assocs[4].status, GeoAssociationStatus::BeforeTrackStart);

        // NoTrack
        let no_track = associate_droplets(&measurements[1..2], &[], Some(&timestamps), None, None, &settings);
        assert_eq!(no_track[0].status, GeoAssociationStatus::NoTrack);

        // Antimeridian 179.9 <-> -179.9 midpoint = +/-180.0
        let anti_csv = format!(
            "received_at_ms,wgs84_lat,wgs84_lng,valid\n{t0},10.0,179.9,true\n{t1},10.0,-179.9,true\n",
            t0 = base_ms as i64,
            t1 = (base_ms + 2_000.0) as i64,
        );
        let anti_track = load_track_from_reader(anti_csv.as_bytes(), "anti.csv".into()).unwrap();
        let anti_ts = vec![Some(base_ms + 5_000.0)];
        let anti_assoc = associate_droplets(
            &[dummy_measurement(1, 1, 0)],
            &[],
            Some(&anti_ts),
            None,
            Some(&anti_track),
            &settings,
        );
        assert_eq!(anti_assoc[0].status, GeoAssociationStatus::Interpolated);
        assert!((anti_assoc[0].wgs84_lng.unwrap().abs() - 180.0).abs() < 1e-6);

        // Segment temporal midpoint & modal loop_index when center_index lacks ts and is minority loop
        let seg = StableSegment {
            number: 1,
            start_index: 0,
            end_index: 4,
            center_index: 2,
            start: 0.0,
            end: 4.0,
            center: 2.0,
            level: 0.4,
            standard_deviation: 0.0,
            mad: 0.0,
            slope: 0.0,
            length: 5,
            effective_length: 5,
            kind: crate::models::SegmentKind::Platform,
            confidence: 1.0,
        };
        let seg_ts = vec![Some(base_ms + 4_000.0), Some(base_ms + 4_500.0), None, Some(base_ms + 5_500.0), Some(base_ms + 6_000.0)];
        let seg_loops = vec![Some(7), Some(7), Some(6), Some(7), Some(7)];
        let seg_assoc = associate_droplets(
            &[dummy_measurement(1, 1, 2)],
            &[seg.clone()],
            Some(&seg_ts),
            Some(&seg_loops),
            Some(&anti_track),
            &settings,
        );
        // midpoint of first (base+4000) and last (base+6000) = base+5000 -> intake = base+1000
        assert_eq!(seg_assoc[0].detect_time_ms, Some(base_ms + 5_000.0));
        assert_eq!(seg_assoc[0].loop_index, Some(7));
        assert_eq!(seg_assoc[0].status, GeoAssociationStatus::Interpolated);

        // Same-ms dedup preserves gps_lost (fail-closed) regardless of row order,
        // and preserves preroll=true when invalid row at same ts lacks valid coords.
        let dedup_csv = "\
received_at_ms,wgs84_lat,wgs84_lng,valid,position_source,preroll
1000,10.0,120.0,true,gps,false
1000,,,false,gps_lost,false
2000,,,false,gps_lost,true
2000,10.1,120.1,true,gps,false
3000,,,false,,false
3000,10.2,120.2,true,gps,true
";
        let dedup_track = load_track_from_reader(dedup_csv.as_bytes(), "track.csv".into()).unwrap();
        assert_eq!(dedup_track.points.len(), 3);
        assert!(!dedup_track.points[0].valid);
        assert_eq!(dedup_track.points[0].position_source.as_deref(), Some("gps_lost"));
        assert!(!dedup_track.points[1].valid);
        assert_eq!(dedup_track.points[1].position_source.as_deref(), Some("gps_lost"));
        assert!(dedup_track.points[1].preroll);
        assert!(dedup_track.points[2].valid);
        assert!(dedup_track.points[2].preroll);

        // Reject spectrometer raw.csv headers when passed to load_track_from_reader
        let raw_err = load_track_from_reader(
            "received_at_ms,voltage,wgs84_lat,wgs84_lng\n1000,0.5,30.0,120.0\n".as_bytes(),
            "raw.csv".into(),
        )
        .unwrap_err();
        assert!(raw_err.contains("raw.csv"));

        // Reversed segment bounds & skewed plateau timestamps fall back safely to center_index
        let malformed_seg = StableSegment {
            start_index: 3,
            end_index: 1,
            center_index: 2,
            ..seg.clone()
        };
        assert_eq!(
            segment_detect_time_ms(&dummy_measurement(1, 1, 2), Some(&malformed_seg), Some(&[Some(10.0), Some(20.0), Some(35.0), Some(40.0)])),
            Some(35.0)
        );
        let skewed_ts = vec![Some(base_ms + 9_000.0), Some(base_ms + 5_000.0), Some(base_ms + 4_500.0)];
        let skewed_seg = StableSegment {
            start_index: 0,
            end_index: 2,
            center_index: 1,
            ..seg
        };
        assert_eq!(
            segment_detect_time_ms(&dummy_measurement(1, 1, 1), Some(&skewed_seg), Some(&skewed_ts)),
            Some(base_ms + 5_000.0)
        );
    }
}
