use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::Duration,
};

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::{
    csv_samples::{SampleCoordinates, SampleMetadata},
    models::{AnalysisMode, AnalysisRequest, FullAnalysisResult},
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SampleSource {
    pub path: String,
    pub file_name: String,
    pub signal_column: usize,
    pub time_column: Option<usize>,
    pub metadata: Option<SampleMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub underway_plateau_number: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurveSnapshot {
    pub id: String,
    pub name: String,
    pub updated_at: String,
    pub slope: f64,
    pub intercept: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Concentration {
    pub value: f64,
    pub unit: String,
    pub curve: Option<CurveSnapshot>,
    pub notices: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSampleRequest {
    pub result_id: u64,
    #[serde(default)]
    pub replace_existing: bool,
    name: String,
    analyte: String,
    concentration: Option<Concentration>,
    manual_coordinates: Option<SampleCoordinates>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SampleDetails {
    name: String,
    analyte: String,
    source: SampleSource,
    concentration: Option<Concentration>,
    #[serde(skip_serializing_if = "Option::is_none")]
    manual_coordinates: Option<SampleCoordinates>,
    response: Option<f64>,
    detection_count: usize,
    point_count: usize,
    parameters: AnalysisRequest,
    warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SamplingRecord {
    id: i64,
    saved_at: String,
    #[serde(flatten)]
    details: SampleDetails,
}

impl SampleDetails {
    pub fn from_analysis(
        request: SaveSampleRequest,
        source: SampleSource,
        result: &FullAnalysisResult,
    ) -> Result<Self, String> {
        let name = request.name.trim();
        if name.is_empty() {
            return Err("请输入采样名称。".into());
        }
        if request
            .manual_coordinates
            .is_some_and(|value| !value.is_valid())
        {
            return Err("纬度须在 −90° 到 90°，经度须在 −180° 到 180°。".into());
        }
        let mut concentration = request.concentration;
        if let Some(value) = &mut concentration {
            value.unit = value.unit.trim().to_owned();
            if !value.value.is_finite() || value.unit.is_empty() {
                return Err("请填写有限的浓度值和单位。".into());
            }
        }
        let (response, detection_count) = match result.request.mode {
            AnalysisMode::Droplet => (
                result.droplet_statistics.mean_corrected_signal,
                result.droplet_statistics.droplet_count,
            ),
            AnalysisMode::Plateau => (
                result.statistics.mean_height,
                result.statistics.feature_count,
            ),
        };
        Ok(Self {
            name: name.to_owned(),
            analyte: request.analyte.trim().to_owned(),
            source,
            concentration,
            manual_coordinates: request.manual_coordinates,
            response,
            detection_count,
            point_count: result.x.len(),
            parameters: result.request.clone(),
            warnings: result.warnings.clone(),
        })
    }
}

fn database_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("samples.sqlite3"))
        .map_err(database_error)
}

fn database_error(error: impl std::fmt::Display) -> String {
    format!("采样数据库操作失败：{error}")
}

fn connect(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(database_error)?;
    }
    let conn = Connection::open(path).map_err(database_error)?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(database_error)?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sampling_records (
            id INTEGER PRIMARY KEY,
            source_key TEXT NOT NULL UNIQUE,
            saved_at TEXT NOT NULL,
            details TEXT NOT NULL
        );",
    )
    .map_err(database_error)?;
    Ok(conn)
}

fn base_source_key(source: &SampleSource) -> serde_json::Value {
    match &source.metadata {
        Some(metadata) if metadata.mission_id.is_some() && metadata.sample_id.is_some() => {
            serde_json::json!(["mission", metadata.mission_id, metadata.sample_id])
        }
        metadata => serde_json::json!([
            "file",
            source.path,
            metadata.as_ref().and_then(|value| value.sample_id.as_ref())
        ]),
    }
}

fn source_key(source: &SampleSource) -> serde_json::Value {
    let base = base_source_key(source);
    if let Some(plateau) = source.underway_plateau_number {
        serde_json::json!(["underway", base, plateau])
    } else {
        base
    }
}

fn underway_key_prefix(source: &SampleSource) -> Option<String> {
    source
        .underway_plateau_number
        .map(|_| format!(r#"["underway",{},"#, base_source_key(source)))
}

fn save_at(
    path: &Path,
    details: SampleDetails,
    replace: bool,
) -> Result<Option<SamplingRecord>, String> {
    let key = source_key(&details.source);
    let data = serde_json::to_string(&details).map_err(database_error)?;
    let conn = connect(path)?;
    let row = conn
        .query_row(
            "INSERT INTO sampling_records (source_key, saved_at, details)
         VALUES (?1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?2)
         ON CONFLICT(source_key) DO UPDATE SET saved_at=excluded.saved_at, details=excluded.details WHERE ?3
         RETURNING id, saved_at",
            params![key.to_string(), data, replace],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional().map_err(database_error)?;
    Ok(row.map(|(id, saved_at)| SamplingRecord {
        id,
        saved_at,
        details,
    }))
}

fn list_at(path: &Path) -> Result<Vec<SamplingRecord>, String> {
    let conn = connect(path)?;
    let mut statement = conn
        .prepare(
            "SELECT id, saved_at, details FROM sampling_records ORDER BY saved_at DESC, id DESC",
        )
        .map_err(database_error)?;
    let mut rows = statement.query([]).map_err(database_error)?;
    let mut records = Vec::new();
    while let Some(row) = rows.next().map_err(database_error)? {
        let details: String = row.get(2).map_err(database_error)?;
        records.push(SamplingRecord {
            id: row.get(0).map_err(database_error)?,
            saved_at: row.get(1).map_err(database_error)?,
            details: serde_json::from_str(&details).map_err(database_error)?,
        });
    }
    Ok(records)
}

pub async fn save(
    app: AppHandle,
    details: SampleDetails,
    replace: bool,
) -> Result<Option<SamplingRecord>, String> {
    let path = database_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || save_at(&path, details, replace))
        .await
        .map_err(database_error)?
}

pub fn build_underway_detail(
    name: String,
    analyte: String,
    mut source: SampleSource,
    plateau_number: usize,
    lat_lng: Option<(f64, f64)>,
    position_source: Option<&str>,
    simulated: bool,
    point_count: usize,
    corrected_signal: f64,
    concentration: Option<Concentration>,
    parameters: AnalysisRequest,
    mut warnings: Vec<String>,
) -> SampleDetails {
    source.underway_plateau_number = Some(plateau_number);
    let mut meta = source.metadata.clone().unwrap_or_default();
    if let Some(orig) = meta.outcome.as_deref()
        && orig != "succeeded"
    {
        warnings.push(format!("原采集窗口状态：{orig}"));
    }
    if let Some((lat, lng)) = lat_lng {
        meta.latitude = Some(lat);
        meta.longitude = Some(lng);
        meta.invalid_position = false;
    } else {
        meta.latitude = None;
        meta.longitude = None;
        meta.invalid_position = false;
    }
    if let Some(src) = position_source {
        meta.position_source = Some(src.to_owned());
    }
    meta.simulated |= simulated;
    source.metadata = Some(meta);
    SampleDetails {
        name,
        analyte,
        source,
        concentration,
        manual_coordinates: None,
        response: Some(corrected_signal),
        detection_count: 1,
        point_count: point_count.max(1),
        parameters,
        warnings,
    }
}

pub fn save_batch_at(
    path: &Path,
    batch: Vec<SampleDetails>,
    replace: bool,
) -> Result<Vec<SamplingRecord>, String> {
    if batch.is_empty() {
        return Ok(Vec::new());
    }
    let mut conn = connect(path)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(database_error)?;
    let mut underway_prefixes: HashSet<String> = HashSet::new();
    let mut exact_keys: Vec<String> = Vec::with_capacity(batch.len());
    for details in &batch {
        if let Some(prefix) = underway_key_prefix(&details.source) {
            underway_prefixes.insert(prefix);
        }
        exact_keys.push(source_key(&details.source).to_string());
    }
    if !replace {
        for prefix in &underway_prefixes {
            let exists: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM sampling_records WHERE substr(source_key, 1, length(?1)) = ?1 LIMIT 1",
                    params![prefix],
                    |row| row.get(0),
                )
                .optional()
                .map_err(database_error)?;
            if exists.is_some() {
                return Ok(Vec::new());
            }
        }
        for key in &exact_keys {
            let exists: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM sampling_records WHERE source_key = ?1 LIMIT 1",
                    params![key],
                    |row| row.get(0),
                )
                .optional()
                .map_err(database_error)?;
            if exists.is_some() {
                return Ok(Vec::new());
            }
        }
    } else {
        for prefix in &underway_prefixes {
            tx.execute(
                "DELETE FROM sampling_records WHERE substr(source_key, 1, length(?1)) = ?1",
                params![prefix],
            )
            .map_err(database_error)?;
        }
    }

    let mut saved = Vec::new();
    for (details, key) in batch.into_iter().zip(exact_keys) {
        let data = serde_json::to_string(&details).map_err(database_error)?;
        let row = tx
            .query_row(
                "INSERT INTO sampling_records (source_key, saved_at, details)
                 VALUES (?1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?2)
                 ON CONFLICT(source_key) DO UPDATE SET saved_at=excluded.saved_at, details=excluded.details WHERE ?3
                 RETURNING id, saved_at",
                params![key, data, replace],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(database_error)?;
        if let Some((id, saved_at)) = row {
            saved.push(SamplingRecord { id, saved_at, details });
        }
    }
    tx.commit().map_err(database_error)?;
    Ok(saved)
}

pub async fn save_batch(
    app: AppHandle,
    batch: Vec<SampleDetails>,
    replace: bool,
) -> Result<Vec<SamplingRecord>, String> {
    let path = database_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || save_batch_at(&path, batch, replace))
        .await
        .map_err(database_error)?
}

#[tauri::command]
pub async fn list_samples(app: AppHandle) -> Result<Vec<SamplingRecord>, String> {
    let path = database_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || list_at(&path))
        .await
        .map_err(database_error)?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detail(name: &str, path: &str, sample_id: &str) -> SampleDetails {
        SampleDetails {
            name: name.into(),
            analyte: "nitrite".into(),
            source: SampleSource {
                path: path.into(),
                file_name: "raw.csv".into(),
                signal_column: 3,
                time_column: Some(1),
                underway_plateau_number: None,
                metadata: Some(SampleMetadata {
                    sample_id: Some(sample_id.into()),
                    mission_id: Some("mission".into()),
                    latitude: Some(25.1),
                    longitude: Some(110.2),
                    ..SampleMetadata::default()
                }),
            },
            concentration: Some(Concentration {
                value: 1.25,
                unit: "mg/L".into(),
                curve: None,
                notices: Vec::new(),
            }),
            manual_coordinates: None,
            response: Some(0.5),
            detection_count: 12,
            point_count: 180,
            parameters: AnalysisRequest::default(),
            warnings: Vec::new(),
        }
    }

    #[test]
    fn sample_database_keeps_per_window_identity_and_requires_explicit_replacement() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("samples.sqlite3");
        let first = save_at(&path, detail("湖心", "raw.csv", "a"), false)
            .unwrap()
            .unwrap();
        assert!(
            save_at(&path, detail("修改", "renamed.csv", "a"), false)
                .unwrap()
                .is_none()
        );
        assert_eq!(list_at(&path).unwrap()[0].details.name, "湖心");
        let coordinates = SampleCoordinates {
            latitude: 24.3,
            longitude: 110.5,
        };
        let mut corrected = detail("更新", "renamed.csv", "a");
        corrected.manual_coordinates = Some(coordinates);
        let updated = save_at(&path, corrected, true).unwrap().unwrap();
        assert_eq!(first.id, updated.id);
        let second = save_at(&path, detail("岸边", "raw.csv", "b"), false)
            .unwrap()
            .unwrap();
        assert_ne!(first.id, second.id);
        let records = list_at(&path).unwrap();
        assert_eq!(records.len(), 2);
        let updated = records.iter().find(|record| record.id == first.id).unwrap();
        assert_eq!(updated.details.name, "更新");
        assert_eq!(updated.details.manual_coordinates, Some(coordinates));
        assert_eq!(
            updated.details.source.metadata.as_ref().unwrap().latitude,
            Some(25.1)
        );
        assert_eq!(updated.details.concentration.as_ref().unwrap().value, 1.25);
        assert_eq!(
            records
                .iter()
                .find(|record| record.id == second.id)
                .unwrap()
                .details
                .manual_coordinates,
            None
        );
    }

    #[test]
    fn save_batch_at_stores_one_record_per_high_plateau() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("samples.sqlite3");
        let base_source = SampleSource {
            path: "survey.zip".into(),
            file_name: "survey.zip".into(),
            signal_column: 4,
            time_column: Some(1),
            underway_plateau_number: None,
            metadata: Some(SampleMetadata {
                sample_id: Some("survey_1".into()),
                mission_id: Some("m_survey".into()),
                ..SampleMetadata::default()
            }),
        };
        let d1 = build_underway_detail(
            "走航-#1".into(),
            "COD".into(),
            base_source.clone(),
            1,
            Some((30.001, 120.001)),
            Some("track_interpolated"),
            false,
            150,
            0.35,
            None,
            AnalysisRequest::default(),
            Vec::new(),
        );
        let d2 = build_underway_detail(
            "走航-#2".into(),
            "COD".into(),
            base_source.clone(),
            2,
            Some((30.002, 120.002)),
            Some("track_exact"),
            false,
            160,
            0.55,
            None,
            AnalysisRequest::default(),
            Vec::new(),
        );
        let saved = save_batch_at(&path, vec![d1, d2], false).unwrap();
        assert_eq!(saved.len(), 2);
        let listed = list_at(&path).unwrap();
        assert_eq!(listed.len(), 2);
        let lats: Vec<Option<f64>> = listed
            .iter()
            .map(|r| r.details.source.metadata.as_ref().and_then(|m| m.latitude))
            .collect();
        assert!(lats.contains(&Some(30.001)));
        assert!(lats.contains(&Some(30.002)));

        // Partial conflict with replace = false must reject the whole batch cleanly
        let d2_mod = build_underway_detail(
            "走航-#2-新".into(),
            "COD".into(),
            base_source.clone(),
            2,
            Some((30.009, 120.009)),
            Some("track_interpolated"),
            false,
            155,
            0.60,
            None,
            AnalysisRequest::default(),
            Vec::new(),
        );
        let d3_new = build_underway_detail(
            "走航-#3".into(),
            "COD".into(),
            base_source.clone(),
            3,
            Some((30.003, 120.003)),
            Some("track_interpolated"),
            false,
            170,
            0.65,
            None,
            AnalysisRequest::default(),
            Vec::new(),
        );
        let rejected = save_batch_at(&path, vec![d2_mod, d3_new], false).unwrap();
        assert!(rejected.is_empty());
        assert_eq!(list_at(&path).unwrap().len(), 2);

        // replace = true deletes stale orphaned tail plateaus from the same mission source
        let d1_replaced = build_underway_detail(
            "走航重算-#1".into(),
            "COD".into(),
            base_source,
            1,
            Some((30.010, 120.010)),
            Some("track_interpolated"),
            false,
            180,
            0.40,
            None,
            AnalysisRequest::default(),
            Vec::new(),
        );
        let replaced = save_batch_at(&path, vec![d1_replaced], true).unwrap();
        assert_eq!(replaced.len(), 1);
        let after_replace = list_at(&path).unwrap();
        assert_eq!(after_replace.len(), 1);
        assert_eq!(after_replace[0].details.name, "走航重算-#1");
        assert_eq!(after_replace[0].details.point_count, 180);
    }

    #[test]
    fn build_underway_detail_preserves_outcome_and_simulated_truth() {
        let mut source = SampleSource {
            path: "archive.zip".into(),
            file_name: "archive.zip".into(),
            signal_column: 1,
            time_column: Some(0),
            underway_plateau_number: None,
            metadata: Some(SampleMetadata {
                key: "k1".into(),
                simulated: true,
                outcome: Some("failed".into()),
                position_source: Some("lab_sim".into()),
                ..SampleMetadata::default()
            }),
        };
        let detail = build_underway_detail(
            "run-#1".into(),
            "COD".into(),
            source.clone(),
            1,
            Some((30.1, 120.2)),
            Some("track_interpolated"),
            false,
            210,
            0.33,
            None,
            AnalysisRequest::default(),
            Vec::new(),
        );
        let meta = detail.source.metadata.unwrap();
        assert!(meta.simulated);
        assert_eq!(meta.outcome.as_deref(), Some("failed"));
        assert_eq!(meta.position_source.as_deref(), Some("track_interpolated"));
        assert_eq!(detail.point_count, 210);
        assert!(detail.warnings.iter().any(|w| w.contains("failed")));

        source.metadata.as_mut().unwrap().simulated = false;
        source.metadata.as_mut().unwrap().outcome = Some("cancelled".into());
        let unlocated = build_underway_detail(
            "run-#2".into(),
            "COD".into(),
            source,
            2,
            None,
            Some("track_unlocated"),
            true,
            195,
            0.25,
            None,
            AnalysisRequest::default(),
            Vec::new(),
        );
        let unlocated_meta = unlocated.source.metadata.unwrap();
        assert!(unlocated_meta.simulated);
        assert_eq!(unlocated_meta.outcome.as_deref(), Some("cancelled"));
        assert!(!unlocated_meta.invalid_position);
        assert!(unlocated.warnings.iter().any(|w| w.contains("cancelled")));
    }
}
