use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use tauri::{AppHandle, State};

use crate::analyzer;
use crate::data;
use crate::export;
use crate::models::{
    AnalysisRequest, AnalysisResponse, Dataset, DatasetSummary, ExportRequest, ExportResponse,
    FileInspection, FullAnalysisResult, InspectFileRequest, LoadDataRequest, ParameterSuggestion,
    PreprocessCache, StableSegment, SuggestionRequest,
};
use crate::sample_store::{
    self, Concentration, CurveSnapshot, SampleDetails, SampleSource, SamplingRecord,
    SaveSampleRequest,
};
use crate::underway::{
    DropletGeoAssociation, GeoAssociationStatus, TrackDataset, TrackSummary, UnderwayLagSettings,
    associate_droplets, load_settings_from_path, load_track_from_path, save_settings_to_path,
    settings_path,
};

#[derive(Default)]
struct SessionState {
    next_revision: u64,
    analysis_generation: u64,
    underway_generation: u64,
    settings_generation: u64,
    dataset: Option<Dataset>,
    sample_source: Option<SampleSource>,
    track: Option<Arc<TrackDataset>>,
    track_is_manual: bool,
    underway_settings: Option<(UnderwayLagSettings, Option<String>)>,
    preprocess_cache: Option<PreprocessCache>,
    last_result: Option<FullAnalysisResult>,
}

#[derive(Default)]
pub struct AppState {
    session: Mutex<SessionState>,
}

const SETTINGS_WARN_PREFIX: &str = "走航延迟配置异常，已临时使用默认值：";
const TRACK_WARN_PREFIXES: &[&str] = &[
    "同目录 track.csv 加载失败：",
    "配对轨迹 ",
    "归档内 ",
];

async fn resolve_underway_settings(
    app: &AppHandle,
    state: &State<'_, AppState>,
) -> Result<(UnderwayLagSettings, Option<String>), String> {
    let settings_gen = {
        let session = state
            .session
            .lock()
            .map_err(|_| "数据会话已损坏，请重新启动应用。".to_owned())?;
        if let Some(cached) = session.underway_settings.clone() {
            return Ok(cached);
        }
        session.settings_generation
    };
    let app_handle = app.clone();
    let loaded = tauri::async_runtime::spawn_blocking(move || load_app_underway_settings(&app_handle))
        .await
        .map_err(join_error)?;
    let mut session = state
        .session
        .lock()
        .map_err(|_| "数据会话已损坏，请重新启动应用。".to_owned())?;
    if session.settings_generation != settings_gen
        && let Some(cached) = session.underway_settings.clone()
    {
        return Ok(cached);
    }
    Ok(session.underway_settings.get_or_insert(loaded).clone())
}

fn load_app_underway_settings(app: &AppHandle) -> (UnderwayLagSettings, Option<String>) {
    let path = match settings_path(app) {
        Ok(path) => path,
        Err(err) => {
            return (
                UnderwayLagSettings::default(),
                Some(format!("{SETTINGS_WARN_PREFIX}{err}")),
            );
        }
    };
    match load_settings_from_path(&path) {
        Ok(settings) => (settings, None),
        Err(err) => (
            UnderwayLagSettings::default(),
            Some(format!("{SETTINGS_WARN_PREFIX}{err}")),
        ),
    }
}

fn push_unique_warning(warnings: &mut Vec<String>, warning: &str) {
    if !warnings.iter().any(|item| item == warning) {
        warnings.push(warning.to_owned());
    }
}

fn refresh_underway_on_result(
    result: &mut FullAnalysisResult,
    dataset: &Dataset,
    track: Option<&TrackDataset>,
    settings: &UnderwayLagSettings,
    settings_warning: Option<&str>,
) {
    result.underway_settings = Some(settings.clone());
    result.track_summary = track.map(TrackDataset::summary);
    result.warnings.retain(|w| {
        !w.starts_with(SETTINGS_WARN_PREFIX)
            && !TRACK_WARN_PREFIXES.iter().any(|prefix| w.starts_with(prefix))
    });
    if let Some(warning) = settings_warning {
        push_unique_warning(&mut result.warnings, warning);
    }
    if let Some(warning) = &dataset.track_load_warning {
        push_unique_warning(&mut result.warnings, warning);
    }
    if dataset.missing_timestamp_rows > 0 {
        let missing_warning = format!(
            "检测到 {} 行缺少有效检测时间戳，相关高平台可能无法关联轨迹。",
            dataset.missing_timestamp_rows
        );
        push_unique_warning(&mut result.warnings, &missing_warning);
    }
    if !result.droplet_measurements.is_empty()
        && dataset.underway.unwrap_or_else(|| track.is_some() || dataset.has_underway_loops())
    {
        result.underway_associations = associate_droplets(
            &result.droplet_measurements,
            &result.stable_segments,
            dataset.detection_timestamps_ms.as_deref().map(Vec::as_slice),
            dataset.loop_indices.as_deref().map(Vec::as_slice),
            track,
            settings,
        );
    } else {
        result.underway_associations.clear();
    }
}

fn join_error(error: impl std::fmt::Display) -> String {
    format!("后台任务未能完成：{error}")
}

#[tauri::command]
pub async fn inspect_data_file(request: InspectFileRequest) -> Result<FileInspection, String> {
    tauri::async_runtime::spawn_blocking(move || data::inspect(&request.path))
        .await
        .map_err(join_error)?
}

#[tauri::command]
pub async fn load_data_file(
    state: State<'_, AppState>,
    request: LoadDataRequest,
) -> Result<DatasetSummary, String> {
    let revision = {
        let mut session = state
            .session
            .lock()
            .map_err(|_| "数据会话已损坏，请重新启动应用。".to_owned())?;
        session.next_revision = session.next_revision.wrapping_add(1).max(1);
        session.next_revision
    };
    let (dataset, source, loaded_track) = tauri::async_runtime::spawn_blocking(move || {
        let (dataset, metadata, track) = data::load_with_track(&request, revision)?;
        let source = SampleSource {
            path: request.path,
            file_name: dataset.file_name.clone(),
            signal_column: request.data_column_index,
            time_column: request.time_column_index,
            underway_plateau_number: None,
            metadata,
        };
        Ok::<_, String>((dataset, source, track))
    })
    .await
    .map_err(join_error)??;
    let mut session = state
        .session
        .lock()
        .map_err(|_| "数据会话已损坏，请重新启动应用。".to_owned())?;
    if session.next_revision != revision {
        return Err("已选择其他数据，请重新载入。".into());
    }
    let path_changed = session
        .sample_source
        .as_ref()
        .is_some_and(|prev| prev.path != source.path);
    if session.track.as_deref().is_some_and(|track| !track.matches_mission(
        source.metadata.as_ref().and_then(|m| m.mission_id.as_deref()))) || dataset.underway == Some(false) {
        session.track = None;
        session.track_is_manual = false;
    }
    if loaded_track.is_some() {
        session.track = loaded_track.map(Arc::new);
        session.track_is_manual = false;
    } else if path_changed || dataset.track_load_warning.is_some() || !session.track_is_manual {
        session.track = None;
        session.track_is_manual = false;
    }
    let track_summary = session.track.as_deref().map(TrackDataset::summary);
    let summary = data::summary(&dataset, source.metadata.clone(), track_summary);
    session.dataset = Some(dataset);
    session.sample_source = Some(source);
    session.preprocess_cache = None;
    session.last_result = None;
    Ok(summary)
}

#[tauri::command]
pub async fn save_sample(
    app: AppHandle,
    state: State<'_, AppState>,
    request: SaveSampleRequest,
) -> Result<Option<SamplingRecord>, String> {
    let replace = request.replace_existing;
    let details = {
        let session = state
            .session
            .lock()
            .map_err(|_| "数据会话不可用。".to_owned())?;
        let result = session
            .last_result
            .as_ref()
            .filter(|result| {
                result.result_id == request.result_id
                    && result.result_id == session.analysis_generation
            })
            .ok_or("分析结果已更新，请使用当前结果保存采样。")?;
        let source = session.sample_source.clone().ok_or("当前没有采样文件。")?;
        SampleDetails::from_analysis(request, source, result)?
    };
    sample_store::save(app, details, replace).await
}

#[tauri::command]
pub async fn analyze_signal(
    app: AppHandle,
    state: State<'_, AppState>,
    request: AnalysisRequest,
) -> Result<AnalysisResponse, String> {
    let (mut dataset, cache, generation, track, mut underway_gen) = {
        let mut session = state
            .session
            .lock()
            .map_err(|_| "数据会话已损坏，请重新启动应用。".to_owned())?;
        session.analysis_generation += 1;
        (
            session
                .dataset
                .clone()
                .ok_or_else(|| "请先加载数据文件。".to_owned())?,
            session.preprocess_cache.clone(),
            session.analysis_generation,
            session.track.clone(),
            session.underway_generation,
        )
    };
    let (settings, settings_warning) = resolve_underway_settings(&app, &state).await?;
    let revision = dataset.revision;
    analyzer::validate_request(&dataset, &request)?;
    let dataset_for_worker = dataset.clone();
    let (mut result, updated_cache) = tauri::async_runtime::spawn_blocking(move || {
        let (mut res, cache_out) =
            analyzer::analyze_dataset(&dataset_for_worker, &request, cache.as_ref());
        refresh_underway_on_result(
            &mut res,
            &dataset_for_worker,
            track.as_deref(),
            &settings,
            settings_warning.as_deref(),
        );
        (res, cache_out)
    })
    .await
    .map_err(join_error)?;
    result.result_id = generation;
    let response = loop {
        let (latest_gen, latest_track, latest_dataset, cached_settings) = {
            let session = state
                .session
                .lock()
                .map_err(|_| "数据会话已损坏，请重新启动应用。".to_owned())?;
            if session.analysis_generation != generation
                || session.dataset.as_ref().map(|data| data.revision) != Some(revision)
            {
                return Err("分析期间数据文件已更新，请重新运行分析。".into());
            }
            (
                session.underway_generation,
                session.track.clone(),
                session.dataset.clone(),
                session.underway_settings.clone(),
            )
        };
        if latest_gen != underway_gen {
            let (latest_settings, latest_warning) = match cached_settings {
                Some(pair) => pair,
                None => resolve_underway_settings(&app, &state).await?,
            };
            if let Some(latest_ds) = latest_dataset {
                dataset = latest_ds;
            }
            refresh_underway_on_result(
                &mut result,
                &dataset,
                latest_track.as_deref(),
                &latest_settings,
                latest_warning.as_deref(),
            );
            underway_gen = latest_gen;
            continue;
        }
        let response = analyzer::response_from_result(&result);
        let mut session = state
            .session
            .lock()
            .map_err(|_| "数据会话已损坏，请重新启动应用。".to_owned())?;
        if session.analysis_generation != generation
            || session.dataset.as_ref().map(|data| data.revision) != Some(revision)
        {
            return Err("分析期间数据文件已更新，请重新运行分析。".into());
        }
        if session.underway_generation != underway_gen {
            continue;
        }
        session.preprocess_cache = Some(updated_cache);
        session.last_result = Some(result);
        break response;
    };
    Ok(response)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTrackRequest {
    pub path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveUnderwayCurve {
    pub id: String,
    pub name: String,
    pub updated_at: String,
    pub slope: f64,
    pub intercept: f64,
    pub unit: String,
    #[serde(default)]
    pub min_concentration: Option<f64>,
    #[serde(default)]
    pub max_concentration: Option<f64>,
    #[serde(default)]
    pub base_notices: Vec<String>,
}

fn compute_underway_concentration(
    corrected_signal: f64,
    curve: &SaveUnderwayCurve,
) -> Result<Concentration, String> {
    if !curve.slope.is_finite() || curve.slope == 0.0 || !curve.intercept.is_finite() {
        return Err("所选工作曲线斜率无效或为零，无法反算浓度。".into());
    }
    let unit = curve.unit.trim().to_owned();
    if unit.is_empty() {
        return Err("请填写浓度单位。".into());
    }
    let value = (corrected_signal - curve.intercept) / curve.slope;
    if !value.is_finite() {
        return Err("反算浓度数值溢出。".into());
    }
    let mut notices = curve.base_notices.clone();
    if let Some((min_c, max_c)) = curve.min_concentration.zip(curve.max_concentration)
        && min_c.is_finite()
        && max_c.is_finite()
    {
        let (low, high) = if min_c <= max_c { (min_c, max_c) } else { (max_c, min_c) };
        if (value < low || value > high) && !notices.iter().any(|n| n == "超出标定范围") {
            notices.push("超出标定范围".to_owned());
        }
    }
    if value < 0.0 && !notices.iter().any(|n| n == "负浓度") {
        notices.push("负浓度".to_owned());
    }
    Ok(Concentration {
        value,
        unit,
        curve: Some(CurveSnapshot {
            id: curve.id.clone(),
            name: curve.name.clone(),
            updated_at: curve.updated_at.clone(),
            slope: curve.slope,
            intercept: curve.intercept,
        }),
        notices,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveUnderwaySamplesRequest {
    pub result_id: u64,
    #[serde(default)]
    pub replace_existing: bool,
    pub name_prefix: String,
    pub analyte: String,
    #[serde(default)]
    pub curve: Option<SaveUnderwayCurve>,
    #[serde(default)]
    pub include_unlocated: bool,
}

#[tauri::command]
pub async fn get_underway_settings(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<UnderwayLagSettings, String> {
    let settings_gen = {
        let session = state
            .session
            .lock()
            .map_err(|_| "数据会话不可用。".to_owned())?;
        session.settings_generation
    };
    let path = settings_path(&app)?;
    let loaded = tauri::async_runtime::spawn_blocking(move || load_settings_from_path(&path))
        .await
        .map_err(join_error)??;
    let mut session = state
        .session
        .lock()
        .map_err(|_| "数据会话不可用。".to_owned())?;
    if session.settings_generation != settings_gen
        && let Some((cached, _)) = session.underway_settings.as_ref()
    {
        return Ok(cached.clone());
    }
    session.underway_settings = Some((loaded.clone(), None));
    Ok(loaded)
}

#[tauri::command]
pub async fn save_underway_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: UnderwayLagSettings,
) -> Result<Option<AnalysisResponse>, String> {
    let path = settings_path(&app)?;
    let saved = tauri::async_runtime::spawn_blocking(move || save_settings_to_path(&path, &settings))
        .await
        .map_err(join_error)??;
    let updated_result = {
        let mut session = state
            .session
            .lock()
            .map_err(|_| "数据会话不可用。".to_owned())?;
        session.settings_generation += 1;
        session.underway_generation += 1;
        session.underway_settings = Some((saved.clone(), None));
        let dataset = session.dataset.clone();
        let track = session.track.clone();
        if let (Some(dataset), Some(result)) = (dataset, session.last_result.as_mut()) {
            refresh_underway_on_result(result, &dataset, track.as_deref(), &saved, None);
            Some(result.clone())
        } else {
            None
        }
    };
    Ok(updated_result
        .as_ref()
        .map(analyzer::response_from_result))
}

#[tauri::command]
pub async fn load_track_file(
    app: AppHandle,
    state: State<'_, AppState>,
    request: LoadTrackRequest,
) -> Result<(TrackSummary, Option<AnalysisResponse>), String> {
    let track = tauri::async_runtime::spawn_blocking(move || {
        load_track_from_path(std::path::Path::new(&request.path))
    })
    .await
    .map_err(join_error)??;
    let track = Arc::new(track);
    let track_summary = track.summary();
    let (settings, settings_warning) = resolve_underway_settings(&app, &state).await?;
    let updated_result = {
        let mut session = state
            .session
            .lock()
            .map_err(|_| "数据会话不可用。".to_owned())?;
        let mission = session.sample_source.as_ref().and_then(|s| s.metadata.as_ref())
            .and_then(|m| m.mission_id.as_deref());
        if !track.matches_mission(mission) {
            return Err("轨迹任务编号与当前分光数据不一致。".into());
        }
        session.underway_generation += 1;
        session.track = Some(Arc::clone(&track));
        session.track_is_manual = true;
        if let Some(dataset) = session.dataset.as_mut() {
            dataset.track_load_warning = None;
        }
        let dataset = session.dataset.clone();
        if let (Some(dataset), Some(result)) = (dataset, session.last_result.as_mut()) {
            refresh_underway_on_result(
                result,
                &dataset,
                Some(&track),
                &settings,
                settings_warning.as_deref(),
            );
            Some(result.clone())
        } else {
            None
        }
    };
    Ok((
        track_summary,
        updated_result.as_ref().map(analyzer::response_from_result),
    ))
}

#[tauri::command]
pub async fn clear_track_file(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<AnalysisResponse>, String> {
    let (settings, settings_warning) = resolve_underway_settings(&app, &state).await?;
    let updated_result = {
        let mut session = state
            .session
            .lock()
            .map_err(|_| "数据会话不可用。".to_owned())?;
        session.underway_generation += 1;
        session.track = None;
        session.track_is_manual = false;
        if let Some(dataset) = session.dataset.as_mut() {
            dataset.track_load_warning = None;
        }
        let dataset = session.dataset.clone();
        if let (Some(dataset), Some(result)) = (dataset, session.last_result.as_mut()) {
            refresh_underway_on_result(
                result,
                &dataset,
                None,
                &settings,
                settings_warning.as_deref(),
            );
            Some(result.clone())
        } else {
            None
        }
    };
    Ok(updated_result
        .as_ref()
        .map(analyzer::response_from_result))
}

#[tauri::command]
pub async fn save_underway_samples(
    app: AppHandle,
    state: State<'_, AppState>,
    request: SaveUnderwaySamplesRequest,
) -> Result<Vec<SamplingRecord>, String> {
    let prefix = request.name_prefix.trim().to_owned();
    if prefix.is_empty() {
        return Err("请输入走航点位名称前缀。".into());
    }
    let batch = {
        let session = state
            .session
            .lock()
            .map_err(|_| "数据会话不可用。".to_owned())?;
        let result = session
            .last_result
            .as_ref()
            .filter(|res| {
                res.result_id == request.result_id && res.result_id == session.analysis_generation
            })
            .ok_or("分析结果已更新，请使用当前结果保存走航点位。".to_owned())?;
        let source = session.sample_source.clone().ok_or("当前没有采样文件。")?;
        if result.underway_associations.is_empty() {
            return Err("当前结果没有走航点位。".into());
        }
        let assoc_map: HashMap<usize, &DropletGeoAssociation> = result
            .underway_associations
            .iter()
            .map(|item| (item.measurement_number, item))
            .collect();
        let segment_map: HashMap<usize, &StableSegment> = result
            .stable_segments
            .iter()
            .map(|seg| (seg.number, seg))
            .collect();
        let mut details_list = Vec::new();
        for m in &result.droplet_measurements {
            let assoc = assoc_map.get(&m.number).copied();
            let coords = assoc.and_then(|item| item.wgs84_lat.zip(item.wgs84_lng));
            if coords.is_none() && !request.include_unlocated {
                continue;
            }
            let simulated = assoc.is_some_and(|item| item.simulated);
            let pos_source = assoc.map(|item| match item.status {
                GeoAssociationStatus::Exact => "track_exact",
                GeoAssociationStatus::Interpolated => "track_interpolated",
                GeoAssociationStatus::Simulated => "track_simulated",
                _ => "track_unlocated",
            });
            let point_count = segment_map.get(&m.high_segment).map(|s| s.length).unwrap_or(1);
            let concentration = request
                .curve
                .as_ref()
                .map(|curve| compute_underway_concentration(m.corrected_signal, curve))
                .transpose()?;
            let mut warnings = result.warnings.clone();
            if let Some(a) = assoc {
                let intake_text = a
                    .intake_time_ms
                    .filter(|t| t.is_finite())
                    .map(|t| format!("{t:.0}ms"))
                    .unwrap_or_else(|| "未知".to_owned());
                warnings.push(format!(
                    "高平台 #{} (H{}) 推算进样时间={} 状态={}",
                    m.number,
                    m.high_segment,
                    intake_text,
                    a.status.zh_label()
                ));
            }
            let point_name = format!("{prefix}-#{}", m.number);
            details_list.push(sample_store::build_underway_detail(
                point_name,
                request.analyte.trim().to_owned(),
                source.clone(),
                m.number,
                coords,
                pos_source,
                simulated,
                point_count,
                m.corrected_signal,
                concentration,
                result.request.clone(),
                warnings,
            ));
        }
        details_list
    };
    if batch.is_empty() {
        return Err("没有可保存到地图的走航高平台点位（请检查轨迹匹配状态）。".into());
    }
    sample_store::save_batch(app, batch, request.replace_existing).await
}

#[tauri::command]
pub async fn suggest_droplet_parameters(
    state: State<'_, AppState>,
    request: SuggestionRequest,
) -> Result<ParameterSuggestion, String> {
    let dataset = {
        let session = state
            .session
            .lock()
            .map_err(|_| "数据会话已损坏，请重新启动应用。".to_owned())?;
        session
            .dataset
            .as_ref()
            .cloned()
            .ok_or_else(|| "请先加载数据文件。".to_owned())?
    };
    let (start, end) = analyzer::selected_range(&dataset, request.x_range.as_ref())?;
    tauri::async_runtime::spawn_blocking(move || {
        analyzer::suggest_droplet_parameters(&dataset.signal[start..end], &request.preprocess)
    })
    .await
    .map_err(join_error)
}

#[tauri::command]
pub async fn export_results(
    state: State<'_, AppState>,
    request: ExportRequest,
) -> Result<ExportResponse, String> {
    let result = {
        let session = state
            .session
            .lock()
            .map_err(|_| "数据会话已损坏，请重新启动应用。".to_owned())?;
        session
            .last_result
            .clone()
            .ok_or_else(|| "当前没有可导出的分析结果。".to_owned())?
    };
    let path = request.path;
    let export_path = path.clone();
    tauri::async_runtime::spawn_blocking(move || export::export_results(&result, &export_path))
        .await
        .map_err(join_error)??;
    Ok(ExportResponse { path })
}

#[tauri::command]
pub async fn export_waveform(
    state: State<'_, AppState>,
    request: ExportRequest,
    result_id: u64,
) -> Result<ExportResponse, String> {
    let result = {
        let session = state
            .session
            .lock()
            .map_err(|_| "数据会话已损坏，请重新启动应用。".to_owned())?;
        session
            .last_result
            .as_ref()
            .filter(|result| result.result_id == result_id)
            .cloned()
            .ok_or_else(|| "分析结果已更新，请使用当前结果重新导出波形。".to_owned())?
    };
    let path = request.path;
    let export_path = path.clone();
    tauri::async_runtime::spawn_blocking(move || export::export_waveform(&result, &export_path))
        .await
        .map_err(join_error)??;
    Ok(ExportResponse { path })
}

#[tauri::command]
pub async fn export_chart(
    state: State<'_, AppState>,
    request: ExportRequest,
) -> Result<ExportResponse, String> {
    let result = {
        let session = state
            .session
            .lock()
            .map_err(|_| "数据会话已损坏，请重新启动应用。".to_owned())?;
        session
            .last_result
            .clone()
            .ok_or_else(|| "当前没有可导出的分析结果。".to_owned())?
    };
    let path = request.path;
    let export_path = path.clone();
    tauri::async_runtime::spawn_blocking(move || export::export_chart(&result, &export_path))
        .await
        .map_err(join_error)??;
    Ok(ExportResponse { path })
}

#[tauri::command]
pub async fn plot_view(
    state: State<'_, AppState>,
    result_id: u64,
    x_min: f64,
    x_max: f64,
) -> Result<crate::models::PlotSeries, String> {
    let (x, original, processed) = {
        let session = state
            .session
            .lock()
            .map_err(|_| "数据会话不可用。".to_owned())?;
        let result = session
            .last_result
            .as_ref()
            .filter(|result| result.result_id == result_id)
            .ok_or_else(|| "分析结果已更新，请重试。".to_owned())?;
        (
            result.x.clone(),
            result.original.clone(),
            result.processed.clone(),
        )
    };
    tauri::async_runtime::spawn_blocking(move || {
        analyzer::plot_view(&x, &original, &processed, x_min, x_max)
    })
    .await
    .map_err(join_error)?
}

const MAX_MAP_EXPORT_BYTES: usize = 64 * 1024 * 1024;
const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

fn percent_decode_utf8(input: &str) -> Result<String, String> {
    let raw = input.as_bytes();
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' {
            let hi = raw.get(i + 1).copied().ok_or("导出路径编码无效。")?;
            let lo = raw.get(i + 2).copied().ok_or("导出路径编码无效。")?;
            let hex = |byte: u8| match byte {
                b'0'..=b'9' => Ok(byte - b'0'),
                b'a'..=b'f' => Ok(byte - b'a' + 10),
                b'A'..=b'F' => Ok(byte - b'A' + 10),
                _ => Err("导出路径包含无效转义字符。".to_owned()),
            };
            out.push((hex(hi)? << 4) | hex(lo)?);
            i += 3;
        } else {
            out.push(raw[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "导出路径不是有效的 UTF-8 字符。".into())
}

pub fn save_map_export_bytes(path: &str, bytes: &[u8]) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("请选择有效的导出文件路径。".into());
    }
    if bytes.is_empty() {
        return Err("导出图像内容为空。".into());
    }
    if bytes.len() > MAX_MAP_EXPORT_BYTES {
        return Err("导出图像超过 64 MB 限制。".into());
    }
    let extension = std::path::Path::new(trimmed)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match extension.as_str() {
        "png" => {
            if !bytes.starts_with(PNG_MAGIC) {
                return Err("导出的 PNG 数据格式无效。".into());
            }
        }
        "svg" => {}
        _ => return Err("科研采样图仅支持导出为 PNG 或 SVG。".into()),
    }
    std::fs::write(trimmed, bytes).map_err(|error| format!("无法写入科研图文件：{error}"))
}

#[tauri::command]
pub async fn write_map_export(request: tauri::ipc::Request<'_>) -> Result<ExportResponse, String> {
    let encoded_path = request
        .headers()
        .get("x-export-path")
        .ok_or("缺少导出文件路径请求头。")?
        .to_str()
        .map_err(|_| "导出文件路径请求头编码无效。".to_owned())?;
    let path = percent_decode_utf8(encoded_path)?;
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(raw) => raw.clone(),
        tauri::ipc::InvokeBody::Json(_) => return Err("导出命令需要原始二进制图像数据。".into()),
    };
    let export_path = path.clone();
    tauri::async_runtime::spawn_blocking(move || save_map_export_bytes(&export_path, &bytes))
        .await
        .map_err(join_error)??;
    Ok(ExportResponse { path })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_utf8_paths_and_validates_map_export_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let chinese = dir.path().join("漓江断面_600ppi.png");
        let encoded = "%E6%BC%93%E6%B1%9F%E6%96%AD%E9%9D%A2_600ppi.png";
        assert_eq!(percent_decode_utf8(encoded).unwrap(), "漓江断面_600ppi.png");

        let mut fake_png = PNG_MAGIC.to_vec();
        fake_png.extend_from_slice(b"IHDRDATA");
        save_map_export_bytes(chinese.to_str().unwrap(), &fake_png).unwrap();
        assert_eq!(std::fs::read(&chinese).unwrap(), fake_png);

        let svg = dir.path().join("figure.svg");
        save_map_export_bytes(svg.to_str().unwrap(), b"<svg></svg>").unwrap();
        assert_eq!(std::fs::read(&svg).unwrap(), b"<svg></svg>");

        assert!(
            save_map_export_bytes(dir.path().join("bad.jpg").to_str().unwrap(), b"123").is_err()
        );
        assert!(save_map_export_bytes(chinese.to_str().unwrap(), b"not-png").is_err());
    }

    #[test]
    fn underway_calibration_inverts_response_and_checks_bounds() {
        // y = 2.5 * x + 0.1  => at y = 5.1, concentration = (5.1 - 0.1) / 2.5 = 2.0
        let curve = SaveUnderwayCurve {
            id: "c1".into(),
            name: "test".into(),
            updated_at: "2026-12-04T00:00:00Z".into(),
            slope: 2.5,
            intercept: 0.1,
            unit: "mg/L".into(),
            min_concentration: Some(0.5),
            max_concentration: Some(3.0),
            base_notices: vec!["快速参考".into()],
        };
        let in_range = compute_underway_concentration(5.1, &curve).unwrap();
        assert!((in_range.value - 2.0).abs() < 1e-12);
        assert_eq!(in_range.unit, "mg/L");
        assert_eq!(in_range.notices, vec!["快速参考".to_owned()]);

        let out_range = compute_underway_concentration(10.1, &curve).unwrap();
        assert!((out_range.value - 4.0).abs() < 1e-12);
        assert!(out_range.notices.contains(&"超出标定范围".to_owned()));

        let negative = compute_underway_concentration(-0.15, &curve).unwrap();
        assert!(negative.value < 0.0);
        assert!(negative.notices.contains(&"负浓度".to_owned()));

        let zero_slope = SaveUnderwayCurve { slope: 0.0, ..curve };
        assert!(compute_underway_concentration(1.0, &zero_slope).is_err());
    }

    #[test]
    fn refresh_underway_strips_stale_settings_and_track_warnings() {
        let dataset = Dataset {
            revision: 1,
            file_name: "raw.csv".into(),
            columns: vec![crate::models::ColumnInfo {
                index: 0,
                name: "absorbance".into(),
            }],
            data_column_name: "absorbance".into(),
            time_column_name: None,
            signal: Arc::new(vec![0.1, 0.2]),
            time: None,
            detection_timestamps_ms: None,
            missing_timestamp_rows: 0,
            loop_indices: None,
            underway: None,
            track_load_warning: None,
            dropped_rows: 0,
        };
        let (mut result, _) =
            analyzer::analyze_dataset(&dataset, &AnalysisRequest::default(), None);
        result.warnings = vec![
            "走航延迟配置异常，已临时使用默认值：old".into(),
            "配对轨迹 foo_track.csv 加载失败：bad".into(),
            "归档内 track.csv 解析失败：bad".into(),
            "非轨迹提示保留".into(),
        ];
        refresh_underway_on_result(
            &mut result,
            &dataset,
            None,
            &UnderwayLagSettings::default(),
            None,
        );
        assert_eq!(result.warnings, vec!["非轨迹提示保留".to_owned()]);
    }
}
