use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::models::DropletMeasurement;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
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
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("创建走航配置目录失败：{error}"))?;
    }
    let body = serde_json::to_string_pretty(settings)
        .map_err(|error| format!("序列化走航延迟配置失败：{error}"))?;
    fs::write(path, body).map_err(|error| format!("保存走航延迟配置失败：{error}"))?;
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
    pub file_name: String,
    pub points: Vec<TrackPoint>,
}

impl TrackDataset {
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
        .map(|h| h.trim().trim_start_matches('\u{feff}').to_ascii_lowercase())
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

pub fn load_track_from_reader<R: Read>(reader: R, file_name: String) -> Result<TrackDataset, String> {
    let mut csv_reader = csv::ReaderBuilder::new().flexible(true).from_reader(reader);
    let headers = csv_reader
        .headers()
        .map_err(|error| format!("无法读取轨迹 CSV 表头：{error}"))?
        .clone();

    let ts_ms_col = find_header(&headers, &["received_at_ms", "timestamp_ms", "time_ms"]);
    let ts_sec_col = find_header(&headers, &["received_at", "timestamp", "time"]);
    if ts_ms_col.is_none() && ts_sec_col.is_none() {
        return Err("轨迹 CSV 缺少时间戳列（received_at_ms 或 received_at）。".into());
    }
    let lat_col = find_header(&headers, &["wgs84_lat", "lat", "latitude", "纬度"])
        .ok_or("轨迹 CSV 缺少纬度列（wgs84_lat / lat）。")?;
    let lng_col = find_header(&headers, &["wgs84_lng", "lng", "lon", "longitude", "经度"])
        .ok_or("轨迹 CSV 缺少经度列（wgs84_lng / lng）。")?;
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
        let simulated = simulated_col
            .and_then(|idx| row.get(idx))
            .map(|raw| parse_bool_flag(Some(raw), false))
            .unwrap_or_else(|| position_source.as_deref() == Some("lab_sim"));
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
    Ok(TrackDataset { file_name, points })
}

pub fn load_track_from_path(path: &Path) -> Result<TrackDataset, String> {
    let file =
        fs::File::open(path).map_err(|error| format!("无法打开轨迹文件 {}：{error}", path.display()))?;
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("track.csv")
        .to_owned();
    load_track_from_reader(file, name)
}

pub fn associate_droplets(
    measurements: &[DropletMeasurement],
    detection_timestamps_ms: Option<&[f64]>,
    loop_indices: Option<&[Option<i64>]>,
    track: Option<&TrackDataset>,
    settings: &UnderwayLagSettings,
) -> Vec<DropletGeoAssociation> {
    let total_lag_s = settings.total_lag_s();
    measurements
        .iter()
        .map(|m| {
            let loop_index = loop_indices
                .and_then(|loops| loops.get(m.center_index).copied())
                .flatten();
            let detect_time_ms = detection_timestamps_ms.and_then(|ts| ts.get(m.center_index).copied());
            let Some(detect_ms) = detect_time_ms else {
                return DropletGeoAssociation {
                    measurement_number: m.number,
                    high_segment: m.high_segment,
                    loop_index,
                    detect_time_ms: None,
                    tee_mix_time_ms: None,
                    intake_time_ms: None,
                    total_lag_s,
                    wgs84_lat: None,
                    wgs84_lng: None,
                    interpolated: false,
                    simulated: false,
                    preroll_used: false,
                    track_gap_s: None,
                    status: GeoAssociationStatus::MissingDetectTimestamp,
                };
            };
            let tee_mix_ms = detect_ms - settings.tau2_tee_to_detector_s * 1000.0;
            let intake_ms = detect_ms - total_lag_s * 1000.0;
            let Some(track_data) = track.filter(|t| !t.points.is_empty()) else {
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
                    simulated: false,
                    preroll_used: false,
                    track_gap_s: None,
                    status: GeoAssociationStatus::NoTrack,
                };
            };

            let points = &track_data.points;
            if intake_ms < points[0].timestamp_ms - 1e-6 {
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
                    simulated: false,
                    preroll_used: false,
                    track_gap_s: None,
                    status: GeoAssociationStatus::BeforeTrackStart,
                };
            }
            if intake_ms > points[points.len() - 1].timestamp_ms + 1e-6 {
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
                    simulated: false,
                    preroll_used: false,
                    track_gap_s: None,
                    status: GeoAssociationStatus::AfterTrackEnd,
                };
            }

            let idx = points.partition_point(|pt| pt.timestamp_ms <= intake_ms);
            if idx > 0 && (points[idx - 1].timestamp_ms - intake_ms).abs() <= 1e-6 {
                let pt = &points[idx - 1];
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

            let left = &points[idx.saturating_sub(1)];
            let right = &points[idx.min(points.len() - 1)];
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
                .map(|(a, b)| a + alpha * (b - a));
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
        let timestamps = vec![105_000.0, 111_000.0, 113_500.0, 120_000.0, 140_000.0];
        let measurements = vec![
            dummy_measurement(1, 1, 0),
            dummy_measurement(2, 3, 1),
            dummy_measurement(3, 5, 2),
            dummy_measurement(4, 7, 3),
            dummy_measurement(5, 9, 4),
        ];

        let loops = vec![Some(1), Some(2), Some(2), Some(3), Some(4)];
        let assocs = associate_droplets(&measurements, Some(&timestamps), Some(&loops), Some(&track), &settings);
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
        let wide_assocs = associate_droplets(&measurements[..1], Some(&timestamps), Some(&loops), Some(&track), &wide);
        assert_eq!(wide_assocs[0].status, GeoAssociationStatus::Interpolated);
        assert_eq!(wide_assocs[0].loop_index, Some(1));
        assert!(wide_assocs[0].preroll_used);
        assert!((wide_assocs[0].wgs84_lat.unwrap() - 30.0005).abs() < 1e-9);
    }
}
