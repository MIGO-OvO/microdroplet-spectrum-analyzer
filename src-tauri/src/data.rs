use crate::csv_samples::{SampleColumns, SampleGroups, SampleMetadata, find_column};
use crate::models::{ColumnInfo, Dataset, DatasetSummary, FileInspection, LoadDataRequest};
use crate::underway::{TrackDataset, TrackSummary, load_track_from_path, load_track_from_reader};
use calamine::{DataType, Reader, open_workbook_auto};
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::Arc;
use tempfile::NamedTempFile;
use zip::ZipArchive;

fn file_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("未命名数据文件")
        .to_owned()
}

fn columns(headers: impl Iterator<Item = String>) -> Vec<ColumnInfo> {
    let mut columns: Vec<ColumnInfo> = Vec::new();
    for (index, raw) in headers.enumerate() {
        let base = if raw.trim().is_empty() {
            format!("列 {}", index + 1)
        } else {
            raw.trim().to_owned()
        };
        let name = if columns.iter().any(|column| column.name == base) {
            format!("{base} ({})", index + 1)
        } else {
            base
        };
        columns.push(ColumnInfo { index, name });
    }
    columns
}

struct TableInfo {
    columns: Vec<ColumnInfo>,
    count: usize,
    samples: Vec<SampleMetadata>,
}

// Stream CSV records and inspect Excel cells directly: no second table of owned strings.
fn visit_table(
    path: &Path,
    mut visit: impl FnMut(&[ColumnInfo], &dyn Fn(usize) -> Option<f64>, Option<&str>),
) -> Result<TableInfo, String> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut count = 0;
    let mut groups = SampleGroups::default();
    let columns = match extension.as_str() {
        "csv" => {
            let mut reader = csv::ReaderBuilder::new()
                .flexible(true)
                .from_path(path)
                .map_err(|e| format!("无法读取 CSV：{e}"))?;
            let columns = columns(
                reader
                    .headers()
                    .map_err(|e| format!("无法读取表头：{e}"))?
                    .iter()
                    .map(str::to_owned),
            );
            let sample_columns = SampleColumns::find(&columns);
            let mut row = csv::StringRecord::new();
            while reader
                .read_record(&mut row)
                .map_err(|e| format!("CSV 数据行格式错误：{e}"))?
            {
                let sample_key = sample_columns
                    .as_ref()
                    .map(|fields| groups.observe(fields, &row));
                visit(
                    &columns,
                    &|index| {
                        row.get(index)
                            .and_then(|value| value.trim().parse::<f64>().ok())
                            .filter(|value| value.is_finite())
                    },
                    sample_key,
                );
                count += 1;
            }
            columns
        }
        "xlsx" | "xls" | "xlsb" | "ods" => {
            let mut workbook =
                open_workbook_auto(path).map_err(|e| format!("无法打开 Excel：{e}"))?;
            let range = workbook
                .worksheet_range_at(0)
                .ok_or("Excel 中没有工作表。")?
                .map_err(|e| format!("无法读取工作表：{e}"))?;
            let mut rows = range.rows();
            let headers = rows.next().ok_or("工作表为空。")?;
            let columns = columns(headers.iter().map(ToString::to_string));
            for row in rows {
                visit(
                    &columns,
                    &|index| {
                        row.get(index)
                            .and_then(|value| value.as_f64())
                            .filter(|value| value.is_finite())
                    },
                    None,
                );
                count += 1;
            }
            columns
        }
        _ => return Err("仅支持 CSV、XLS 和 XLSX 数据文件。".into()),
    };
    if columns.is_empty() {
        return Err("数据文件没有可用列。".into());
    }
    Ok(TableInfo {
        columns,
        count,
        samples: groups.samples,
    })
}

fn resolve_archive_source(
    path: &Path,
    load_track: bool,
) -> Result<(Option<NamedTempFile>, Option<TrackDataset>, Option<String>), String> {
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if ext != "zip" {
        let (track, warning) = if load_track {
            find_sibling_track(path)
        } else {
            (None, None)
        };
        return Ok((None, track, warning));
    }
    let file = File::open(path).map_err(|e| format!("无法打开 ZIP 归档：{e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("无法解析 ZIP 归档：{e}"))?;
    let mut raw_index: Option<usize> = None;
    let mut fallback_csv_index: Option<usize> = None;
    let mut track_index: Option<usize> = None;
    for idx in 0..archive.len() {
        let entry = archive.by_index(idx).map_err(|e| format!("读取 ZIP 条目失败：{e}"))?;
        if entry.is_dir() {
            continue;
        }
        let lower = entry.name().replace('\\', "/").to_ascii_lowercase();
        let base = lower.rsplit('/').next().unwrap_or(&lower);
        if base == "raw.csv" {
            raw_index = Some(idx);
        } else if base == "track.csv" {
            track_index = Some(idx);
        } else if base.ends_with(".csv")
            && !matches!(base, "summary.csv" | "sample_results.csv")
            && !lower.contains("/raw_csv/")
            && fallback_csv_index.is_none()
        {
            fallback_csv_index = Some(idx);
        }
    }
    let chosen_raw = raw_index.or(fallback_csv_index).ok_or("ZIP 归档中未找到 raw.csv 或原始采样 CSV 文件。")?;
    let mut temp_raw = NamedTempFile::with_suffix(".csv").map_err(|e| format!("无法创建临时 CSV：{e}"))?;
    {
        let mut entry = archive.by_index(chosen_raw).map_err(|e| format!("读取 ZIP raw.csv 失败：{e}"))?;
        std::io::copy(&mut entry, &mut temp_raw).map_err(|e| format!("解压 ZIP raw.csv 失败：{e}"))?;
    }
    let (track, warning) = if load_track {
        if let Some(idx) = track_index {
            let entry = archive.by_index(idx).map_err(|e| format!("读取 ZIP track.csv 失败：{e}"))?;
            let mut buf = Vec::new();
            let mut reader = entry;
            reader.read_to_end(&mut buf).map_err(|e| format!("解压 ZIP track.csv 失败：{e}"))?;
            match load_track_from_reader(std::io::Cursor::new(buf), "track.csv".into()) {
                Ok(parsed) => (Some(parsed), None),
                Err(err) => (None, Some(format!("归档内 track.csv 解析失败：{err}"))),
            }
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };
    Ok((Some(temp_raw), track, warning))
}

fn find_sibling_track(path: &Path) -> (Option<TrackDataset>, Option<String>) {
    let Some(dir) = path.parent() else {
        return (None, None);
    };
    let direct = dir.join("track.csv");
    if direct.is_file() {
        return match load_track_from_path(&direct) {
            Ok(track) => (Some(track), None),
            Err(err) => (None, Some(format!("同目录 track.csv 加载失败：{err}"))),
        };
    }
    if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
        let base = stem.strip_suffix("_raw").unwrap_or(stem);
        let paired = dir.join(format!("{base}_track.csv"));
        if paired.is_file() {
            return match load_track_from_path(&paired) {
                Ok(track) => (Some(track), None),
                Err(err) => (None, Some(format!("配对轨迹 {} 加载失败：{err}", paired.display()))),
            };
        }
    }
    (None, None)
}

pub fn inspect(path: &str) -> Result<FileInspection, String> {
    let original_path = Path::new(path);
    let (temp_raw, _, _) = resolve_archive_source(original_path, false)?;
    let path = temp_raw.as_ref().map(|f| f.path()).unwrap_or(original_path);
    let TableInfo {
        columns,
        count,
        samples,
    } = visit_table(path, |_, _, _| {})?;
    let suggested_signal_column = find_column(
        &columns,
        &[
            "absorbance",
            "voltage",
            "original_signal",
            "signal",
            "吸光度",
            "电压",
            "信号",
        ],
    );
    let suggested_time_column = if columns.len() <= 1 {
        None
    } else {
        find_column(&columns, &["frame_index"]).or_else(|| {
            (!samples.is_empty())
                .then(|| {
                    find_column(
                        &columns,
                        &[
                            "source_timestamp_ms",
                            "timestamp_ms",
                            "time",
                            "time_ms",
                            "时间",
                        ],
                    )
                })
                .flatten()
        })
    };
    Ok(FileInspection {
        file_name: file_name(original_path),
        row_count: count,
        columns,
        samples,
        suggested_signal_column,
        suggested_time_column,
    })
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn load(
    request: &LoadDataRequest,
    revision: u64,
) -> Result<(Dataset, Option<SampleMetadata>), String> {
    let (dataset, sample, _) = load_with_track(request, revision)?;
    Ok((dataset, sample))
}

pub fn load_with_track(
    request: &LoadDataRequest,
    revision: u64,
) -> Result<(Dataset, Option<SampleMetadata>, Option<TrackDataset>), String> {
    if request.time_column_index == Some(request.data_column_index) {
        return Err("时间列和信号列不能相同。".into());
    }
    let original_path = Path::new(&request.path);
    let (temp_raw, track, track_load_warning) = resolve_archive_source(original_path, true)?;
    let path = temp_raw.as_ref().map(|f| f.path()).unwrap_or(original_path);
    let mut signal = Vec::new();
    let mut time = request.time_column_index.map(|_| Vec::new());
    let mut ts_cols: Option<(Option<usize>, Option<usize>, Option<usize>)> = None;
    let mut extracted_ts = Vec::new();
    let mut valid_ts_all = true;
    let mut extracted_loops: Vec<Option<i64>> = Vec::new();
    let mut any_loop = false;
    let mut dropped_rows = 0;
    let selected_key = request.sample_key.as_deref();
    let TableInfo {
        columns,
        mut samples,
        ..
    } = visit_table(path, |cols, cell, sample_key| {
        if selected_key.is_some() && selected_key != sample_key {
            return;
        }
        let (ts_ms_col, ts_sec_col, loop_col) = *ts_cols.get_or_insert_with(|| {
            (
                find_column(cols, &["received_at_ms"]),
                find_column(cols, &["received_at"]),
                find_column(cols, &["loop_index"]),
            )
        });
        let value = cell(request.data_column_index);
        let time_value = request.time_column_index.map(cell);
        if value.is_none() || time_value == Some(None) {
            dropped_rows += 1;
            return;
        }
        signal.push(value.unwrap());
        if let (Some(values), Some(Some(t))) = (&mut time, time_value) {
            values.push(t);
        }
        if ts_ms_col.is_some() || ts_sec_col.is_some() {
            let ts = ts_ms_col
                .and_then(cell)
                .or_else(|| ts_sec_col.and_then(cell).map(|v| v * 1000.0));
            if let Some(t) = ts {
                extracted_ts.push(t);
            } else {
                valid_ts_all = false;
            }
        }
        if let Some(col) = loop_col {
            let loop_val = cell(col)
                .filter(|v| v.is_finite() && *v >= 0.0 && v.fract() == 0.0)
                .map(|v| v as i64);
            if loop_val.is_some() {
                any_loop = true;
            }
            extracted_loops.push(loop_val);
        }
    })?;
    let detection_timestamps_ms = if valid_ts_all && extracted_ts.len() == signal.len() && !extracted_ts.is_empty() {
        Some(Arc::new(extracted_ts))
    } else {
        None
    };
    let loop_indices = (any_loop && extracted_loops.len() == signal.len())
        .then(|| Arc::new(extracted_loops));
    let sample = match selected_key {
        Some(key) => Some(
            samples
                .into_iter()
                .find(|sample| sample.key == key)
                .ok_or("CSV 中找不到所选样本，请重新读取文件。")?,
        ),
        None if samples.len() > 1 => return Err("文件含多个样本，请选择一个样本载入。".into()),
        None => samples.pop(),
    };
    if request.data_column_index >= columns.len()
        || request
            .time_column_index
            .is_some_and(|i| i >= columns.len())
    {
        return Err("所选列不存在。".into());
    }
    if signal.is_empty() {
        return Err("所选信号列中没有可分析的数值。".into());
    }
    if time
        .as_ref()
        .is_some_and(|values| values.windows(2).any(|pair| pair[0] > pair[1]))
    {
        return Err("时间列必须单调递增（允许相同时间）；请整理时间顺序或使用数据点横轴。".into());
    }
    let data_column_name = columns[request.data_column_index].name.clone();
    let time_column_name = request
        .time_column_index
        .map(|index| columns[index].name.clone());
    Ok((
        Dataset {
            revision,
            file_name: file_name(original_path),
            columns,
            data_column_name,
            time_column_name,
            signal: Arc::new(signal),
            time: time.map(Arc::new),
            detection_timestamps_ms,
            loop_indices,
            track_load_warning,
            dropped_rows,
        },
        sample,
        track,
    ))
}

pub fn summary(
    dataset: &Dataset,
    sample: Option<SampleMetadata>,
    track_summary: Option<TrackSummary>,
) -> DatasetSummary {
    DatasetSummary {
        file_name: dataset.file_name.clone(),
        point_count: dataset.signal.len(),
        dropped_rows: dataset.dropped_rows,
        has_real_time: dataset.time.is_some(),
        columns: dataset.columns.clone(),
        sample,
        has_detection_timestamps: dataset.detection_timestamps_ms.is_some(),
        track_summary,
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use tempfile::NamedTempFile;

    use super::*;

    #[test]
    #[ignore = "manual release-mode IO measurement"]
    fn large_csv_benchmark() {
        for count in [200_000, 500_000] {
            let mut file = NamedTempFile::with_suffix(".csv").unwrap();
            {
                let mut writer = std::io::BufWriter::new(&mut file);
                writeln!(writer, "time,signal,unused").unwrap();
                for i in 0..count {
                    writeln!(writer, "{},0.35,experiment", i).unwrap();
                }
            }
            let path = file.path().to_string_lossy().into_owned();
            let start = std::time::Instant::now();
            assert_eq!(inspect(&path).unwrap().row_count, count);
            let inspect_time = start.elapsed();
            let start = std::time::Instant::now();
            let (data, _) = load(
                &LoadDataRequest {
                    path,
                    data_column_index: 1,
                    time_column_index: Some(0),
                    sample_key: None,
                },
                1,
            )
            .unwrap();
            assert_eq!(data.signal.len(), count);
            println!(
                "CSV rows={count} inspect={inspect_time:?} load={:?}",
                start.elapsed()
            );
        }
    }

    #[test]
    fn csv_loading_drops_non_numeric_rows_and_keeps_time_aligned() {
        let mut file = NamedTempFile::with_suffix(".csv").expect("temporary CSV");
        writeln!(file, "time,signal").unwrap();
        writeln!(file, "0,1.0").unwrap();
        writeln!(file, "1,bad").unwrap();
        writeln!(file, "2,3.0").unwrap();
        let request = LoadDataRequest {
            path: file.path().to_string_lossy().into_owned(),
            data_column_index: 1,
            time_column_index: Some(0),
            sample_key: None,
        };
        let (dataset, sample) = load(&request, 1).expect("loaded data");
        assert_eq!(dataset.signal.as_ref(), &[1.0, 3.0]);
        assert_eq!(dataset.time.as_deref(), Some(&vec![0.0, 2.0]));
        assert_eq!(dataset.dropped_rows, 1);
        assert!(sample.is_none());
        assert_eq!(dataset.data_column_name, "signal");
        assert_eq!(dataset.time_column_name.as_deref(), Some("time"));
    }

    #[test]
    fn raw_csv_groups_samples_before_analysis_and_preserves_only_consistent_positions() {
        let mut file = NamedTempFile::with_suffix(".csv").unwrap();
        write!(file, concat!(
            "sample_id,frame_index,source_timestamp_ms,voltage,mission_id,sample_name,sample_started_at,wgs84_lat,wgs84_lng,position_source,simulated,sample_outcome\n",
            "a,0,10,0.25,mission,湖心,2026-11-25T06:00:00Z,25.1,110.2,gps,False,succeeded\n",
            "a,1,20,0.35,mission,湖心,2026-11-25T06:00:00Z,25.1,110.2,gps,False,succeeded\n",
            "b,0,0,0.65,mission,失锁,,, ,web_no_gps,False,succeeded\n",
            "c,0,0,0.45,mission,不一致,,25.2,110.2,gps,False,succeeded\n",
            "c,1,10,0.55,mission,不一致,,25.3,110.2,gps,False,succeeded\n",
        )).unwrap();
        let path = file.path().to_string_lossy().into_owned();
        let inspection = inspect(&path).unwrap();
        assert_eq!(inspection.row_count, 5);
        assert_eq!(inspection.suggested_signal_column, Some(3));
        assert_eq!(inspection.suggested_time_column, Some(1));
        assert_eq!(inspection.samples.len(), 3);
        assert_eq!(inspection.samples[0].sample_name.as_deref(), Some("湖心"));
        assert_eq!(inspection.samples[1].latitude, None);
        assert!(!inspection.samples[1].invalid_position);
        assert!(inspection.samples[2].invalid_position);
        assert_eq!(inspection.samples[2].longitude, None);

        let mut request = LoadDataRequest {
            path,
            data_column_index: 3,
            time_column_index: Some(2),
            sample_key: None,
        };
        assert!(load(&request, 1).unwrap_err().contains("多个样本"));
        request.sample_key = Some(inspection.samples[0].key.clone());
        let (dataset, metadata) = load(&request, 1).unwrap();
        assert_eq!(dataset.signal.as_slice(), &[0.25, 0.35]);
        assert_eq!(dataset.dropped_rows, 0);
        assert_eq!(metadata.unwrap().latitude, Some(25.1));
    }

    #[test]
    fn inspect_prefers_absorbance_and_frame_index_defaults() {
        let mut sample_csv = NamedTempFile::with_suffix(".csv").unwrap();
        writeln!(
            sample_csv,
            "sample_id,frame_index,source_timestamp_ms,voltage,absorbance"
        )
        .unwrap();
        writeln!(sample_csv, "a,0,10,0.25,0.42").unwrap();
        let sample_inspection = inspect(&sample_csv.path().to_string_lossy()).unwrap();
        assert_eq!(sample_inspection.suggested_signal_column, Some(4));
        assert_eq!(sample_inspection.suggested_time_column, Some(1));

        let mut plain_csv = NamedTempFile::with_suffix(".csv").unwrap();
        writeln!(plain_csv, "frame_index,voltage,absorbance").unwrap();
        writeln!(plain_csv, "0,0.25,0.42").unwrap();
        let plain_inspection = inspect(&plain_csv.path().to_string_lossy()).unwrap();
        assert_eq!(plain_inspection.suggested_signal_column, Some(2));
        assert_eq!(plain_inspection.suggested_time_column, Some(0));

        let mut single_col_csv = NamedTempFile::with_suffix(".csv").unwrap();
        writeln!(single_col_csv, "frame_index").unwrap();
        writeln!(single_col_csv, "0").unwrap();
        let single_inspection = inspect(&single_col_csv.path().to_string_lossy()).unwrap();
        assert_eq!(single_inspection.suggested_time_column, None);
    }

    #[test]
    fn zip_mission_archive_extracts_raw_and_pairs_track_with_timestamps() {
        let zip_file = NamedTempFile::with_suffix(".zip").unwrap();
        {
            let mut writer = zip::ZipWriter::new(zip_file.reopen().unwrap());
            let opts = zip::write::SimpleFileOptions::default();
            writer.start_file("mission_m1/raw.csv", opts).unwrap();
            writer
                .write_all(
                    concat!(
                        "sample_id,frame_index,received_at_ms,voltage,absorbance,mission_id,wgs84_lat,wgs84_lng,position_source,simulated,sample_outcome\n",
                        "s1,0,105000,1.2,0.42,m1,30.0,120.0,real,False,running\n",
                        "s1,1,106000,1.3,0.45,m1,30.0,120.0,real,False,running\n",
                    )
                    .as_bytes(),
                )
                .unwrap();
            writer.start_file("mission_m1/track.csv", opts).unwrap();
            writer
                .write_all(
                    concat!(
                        "track_index,received_at_ms,wgs84_lat,wgs84_lng,valid\n",
                        "0,100000,30.001,120.001,true\n",
                        "1,102000,30.002,120.002,true\n",
                    )
                    .as_bytes(),
                )
                .unwrap();
            writer.finish().unwrap();
        }
        let zip_path = zip_file.path().to_string_lossy().into_owned();
        let inspection = inspect(&zip_path).unwrap();
        assert_eq!(inspection.row_count, 2);
        assert_eq!(inspection.suggested_signal_column, Some(4));
        let (dataset, _sample, track) = load_with_track(
            &LoadDataRequest {
                path: zip_path,
                data_column_index: 4,
                time_column_index: Some(1),
                sample_key: None,
            },
            1,
        )
        .unwrap();
        assert_eq!(dataset.detection_timestamps_ms.as_deref(), Some(&vec![105000.0, 106000.0]));
        assert_eq!(track.expect("track paired").points.len(), 2);
        assert!(dataset.track_load_warning.is_none());
    }

    #[test]
    fn single_pass_extracts_loop_index_and_captures_broken_track_warning() {
        let dir = tempfile::tempdir().unwrap();
        let raw_path = dir.path().join("raw.csv");
        let track_path = dir.path().join("track.csv");
        std::fs::write(
            &raw_path,
            "frame_index,received_at_ms,loop_index,absorbance\n0,1000,1,0.1\n1,2000,2,0.5\n",
        )
        .unwrap();
        std::fs::write(&track_path, "not_a_track_column\n123\n").unwrap();
        let (dataset, _sample, track) = load_with_track(
            &LoadDataRequest {
                path: raw_path.to_string_lossy().into_owned(),
                data_column_index: 3,
                time_column_index: Some(0),
                sample_key: None,
            },
            1,
        )
        .unwrap();
        assert!(track.is_none());
        assert!(dataset.track_load_warning.as_deref().is_some_and(|w| w.contains("track.csv")));
        assert!(dataset.has_underway_loops());
        assert_eq!(dataset.loop_indices.as_deref(), Some(&vec![Some(1), Some(2)]));
    }
}
