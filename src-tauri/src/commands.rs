use std::sync::Mutex;

use tauri::{AppHandle, State};

use crate::analyzer;
use crate::data;
use crate::export;
use crate::models::{
    AnalysisRequest, AnalysisResponse, Dataset, DatasetSummary, ExportRequest, ExportResponse,
    FileInspection, FullAnalysisResult, InspectFileRequest, LoadDataRequest, ParameterSuggestion,
    PreprocessCache, SuggestionRequest,
};
use crate::sample_store::{self, SampleDetails, SampleSource, SamplingRecord, SaveSampleRequest};

#[derive(Default)]
struct SessionState {
    next_revision: u64,
    analysis_generation: u64,
    dataset: Option<Dataset>,
    sample_source: Option<SampleSource>,
    preprocess_cache: Option<PreprocessCache>,
    last_result: Option<FullAnalysisResult>,
}

#[derive(Default)]
pub struct AppState {
    session: Mutex<SessionState>,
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
    let (dataset, source) = tauri::async_runtime::spawn_blocking(move || {
        let (dataset, metadata) = data::load(&request, revision)?;
        let source = SampleSource {
            path: request.path,
            file_name: dataset.file_name.clone(),
            signal_column: request.data_column_index,
            time_column: request.time_column_index,
            metadata,
        };
        Ok::<_, String>((dataset, source))
    })
    .await
    .map_err(join_error)??;
    let summary = data::summary(&dataset, source.metadata.clone());
    let mut session = state
        .session
        .lock()
        .map_err(|_| "数据会话已损坏，请重新启动应用。".to_owned())?;
    if session.next_revision != revision {
        return Err("已选择其他数据，请重新载入。".into());
    }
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
    state: State<'_, AppState>,
    request: AnalysisRequest,
) -> Result<AnalysisResponse, String> {
    let (dataset, cache, generation) = {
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
        )
    };
    let revision = dataset.revision;
    analyzer::validate_request(&dataset, &request)?;
    let (mut result, updated_cache) = tauri::async_runtime::spawn_blocking(move || {
        analyzer::analyze_dataset(&dataset, &request, cache.as_ref())
    })
    .await
    .map_err(join_error)?;
    result.result_id = generation;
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
    session.preprocess_cache = Some(updated_cache);
    session.last_result = Some(result);
    Ok(response)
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
}
