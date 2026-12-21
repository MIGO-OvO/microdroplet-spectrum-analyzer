use std::{
    collections::HashMap,
    fs::{self, File},
    io::Write,
    path::Path,
};

use plotters::coord::Shift;
use plotters::prelude::*;
use rust_xlsxwriter::{Format, Workbook};

use crate::models::{
    AnalysisMode, DropletMeasurement, FullAnalysisResult, SegmentKind, StableSegment,
};
use crate::underway::DropletGeoAssociation;

/// Export canvas: 12 × 7 in at 300 dpi, the size a journal figure is usually printed at.
const CHART_WIDTH: u32 = 3600;
const CHART_HEIGHT: u32 = 2100;
const CHART_DPI: u32 = 300;
const CHART_WIDTH_INCHES: f64 = 12.0;
const CHART_HEIGHT_INCHES: f64 = 7.0;
/// Keep the bounded rendering sample dense enough for the higher-resolution canvas.
const CHART_SAMPLE_LIMIT: usize = 100_000;

static TEXT_COLOR: RGBColor = RGBColor(48, 61, 70);
static AXIS_COLOR: RGBColor = RGBColor(102, 117, 126);
static GRID_COLOR: RGBColor = RGBColor(231, 237, 241);
static GRID_BOLD_COLOR: RGBColor = RGBColor(209, 219, 226);
static ORIGINAL_COLOR: RGBColor = RGBColor(132, 146, 156);
static PROCESSED_COLOR: RGBColor = RGBColor(20, 125, 154);
static PLATFORM_COLOR: RGBColor = RGBColor(36, 134, 106);
static BOTTOM_COLOR: RGBColor = RGBColor(22, 104, 193);
static UNKNOWN_COLOR: RGBColor = RGBColor(182, 114, 22);
static MEASUREMENT_COLOR: RGBColor = RGBColor(217, 76, 61);
static DELTA_COLOR: RGBColor = RGBColor(162, 64, 122);

/// Prefer a platform-native CJK sans face so column headers exported in Chinese stay readable.
/// Plotters falls back to the generic sans-serif family when the face is unavailable, so
/// a machine without it still exports rather than returning a font error.
#[cfg(target_os = "windows")]
const CHART_FONT_FAMILY: &str = "Microsoft YaHei";
#[cfg(target_os = "macos")]
const CHART_FONT_FAMILY: &str = "PingFang SC";
#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
const CHART_FONT_FAMILY: &str = "Noto Sans CJK SC";

fn chart_font(size: f64) -> FontDesc<'static> {
    (CHART_FONT_FAMILY, size).into_font()
}

/// Compact, locale-neutral tick text: thousands separators for large values, trimmed
/// decimals for small ones, and scientific notation only when the axis needs it.
fn format_tick(value: f64) -> String {
    if !value.is_finite() {
        return String::new();
    }
    if value == 0.0 {
        return "0".to_owned();
    }
    let magnitude = value.abs();
    if !(1e-4..1e7).contains(&magnitude) {
        return format!("{value:.3e}");
    }
    let decimals = (6.0 - magnitude.log10().floor()).clamp(0.0, 9.0) as usize;
    let mut text = format!("{value:.decimals$}");
    if text.contains('.') {
        while text.ends_with('0') {
            text.pop();
        }
        if text.ends_with('.') {
            text.pop();
        }
    }
    let negative = text.starts_with('-');
    let unsigned = text.trim_start_matches('-');
    let (integer, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    let mut grouped = String::with_capacity(text.len() + integer.len() / 3);
    if negative {
        grouped.push('-');
    }
    for (index, digit) in integer.chars().enumerate() {
        if index > 0 && (integer.len() - index) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(digit);
    }
    if !fraction.is_empty() {
        grouped.push('.');
        grouped.push_str(fraction);
    }
    grouped
}

fn excel_error(error: impl std::fmt::Display) -> String {
    format!("无法写入 Excel 文件：{error}")
}

/// Missing values must never be exported as `0`: an absent Platform and a Platform
/// measured at zero are different facts.
const MISSING: &str = "—";

fn reference_label(measurement: &DropletMeasurement) -> String {
    measurement.reference_mode.label().to_owned()
}

fn quality_label(measurement: &DropletMeasurement) -> String {
    if measurement.quality_flags.is_empty() {
        return String::new();
    }
    measurement
        .quality_flags
        .iter()
        .map(|flag| flag.label())
        .collect::<Vec<_>>()
        .join(", ")
}

fn write_optional(
    worksheet: &mut rust_xlsxwriter::Worksheet,
    row: u32,
    column: u16,
    value: Option<f64>,
) -> Result<(), String> {
    match value {
        Some(number) if number.is_finite() => worksheet
            .write_number(row, column, number)
            .map(|_| ())
            .map_err(excel_error),
        _ => worksheet
            .write_string(row, column, MISSING)
            .map(|_| ())
            .map_err(excel_error),
    }
}

fn write_optional_with_format(
    worksheet: &mut rust_xlsxwriter::Worksheet,
    row: u32,
    column: u16,
    value: Option<f64>,
    format: &Format,
) -> Result<(), String> {
    match value {
        Some(number) if number.is_finite() => worksheet
            .write_number_with_format(row, column, number, format)
            .map(|_| ())
            .map_err(excel_error),
        _ => worksheet
            .write_string(row, column, MISSING)
            .map(|_| ())
            .map_err(excel_error),
    }
}

fn write_headers(
    worksheet: &mut rust_xlsxwriter::Worksheet,
    headers: &[&str],
) -> Result<(), String> {
    for (column, header) in headers.iter().enumerate() {
        worksheet
            .write_string(0, column as u16, *header)
            .map_err(excel_error)?;
    }
    Ok(())
}

fn set_widths(worksheet: &mut rust_xlsxwriter::Worksheet, widths: &[f64]) -> Result<(), String> {
    for (column, width) in widths.iter().enumerate() {
        worksheet
            .set_column_width(column as u16, *width)
            .map_err(excel_error)?;
    }
    Ok(())
}

/// Final droplet measurements: one row per high, with exact low-reference levels
/// that produced each corrected Δ.
fn export_droplet_results(
    workbook: &mut Workbook,
    measurements: &[DropletMeasurement],
    associations: &[DropletGeoAssociation],
) -> Result<(), String> {
    let worksheet = workbook.add_worksheet();
    worksheet.set_name("Droplet Results").map_err(excel_error)?;
    let has_underway = !associations.is_empty();
    let assoc_map: HashMap<usize, &DropletGeoAssociation> = associations
        .iter()
        .map(|item| (item.measurement_number, item))
        .collect();
    let int_format = Format::new().set_num_format("0");
    let mut headers = vec![
        "液滴 #",
        "中心位置",
        "高平台实测值",
        "左低平台电平",
        "右低平台电平",
        "低平台基线（高平台中心）",
        "校正信号 ΔSignal",
        "基线方式",
        "规则评分（非准确率）",
        "质量标记",
        "高平台 ID",
        "左低平台 ID",
        "右低平台 ID",
    ];
    if has_underway {
        headers.extend_from_slice(&[
            "循环轮次",
            "检测时间 (ms)",
            "四通混合时间 (ms)",
            "推算进样时间 (ms)",
            "总延迟 τ1+τ2 (s)",
            "推算纬度 (WGS84)",
            "推算经度 (WGS84)",
            "轨迹匹配状态",
            "使用预缓存",
            "轨迹间隔 (s)",
        ]);
    }
    write_headers(worksheet, &headers)?;
    for (row, measurement) in measurements.iter().enumerate() {
        let row = row as u32 + 1;
        worksheet
            .write_number(row, 0, measurement.number as f64)
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 1, measurement.center)
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 2, measurement.high_level)
            .map_err(excel_error)?;
        write_optional(worksheet, row, 3, measurement.left_low_level)?;
        write_optional(worksheet, row, 4, measurement.right_low_level)?;
        worksheet
            .write_number(row, 5, measurement.baseline_reference)
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 6, measurement.corrected_signal)
            .map_err(excel_error)?;
        worksheet
            .write_string(row, 7, reference_label(measurement))
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 8, measurement.confidence)
            .map_err(excel_error)?;
        worksheet
            .write_string(row, 9, quality_label(measurement))
            .map_err(excel_error)?;
        worksheet
            .write_string(row, 10, format!("H{}", measurement.high_segment))
            .map_err(excel_error)?;
        for (column, id) in [
            (11, measurement.left_low_segment),
            (12, measurement.right_low_segment),
        ] {
            worksheet
                .write_string(
                    row,
                    column,
                    id.map_or_else(|| MISSING.to_owned(), |n| format!("L{n}")),
                )
                .map_err(excel_error)?;
        }
        if has_underway {
            let assoc = assoc_map.get(&measurement.number).copied();
            write_optional_with_format(
                worksheet,
                row,
                13,
                assoc.and_then(|a| a.loop_index).map(|v| v as f64),
                &int_format,
            )?;
            write_optional_with_format(
                worksheet,
                row,
                14,
                assoc.and_then(|a| a.detect_time_ms),
                &int_format,
            )?;
            write_optional_with_format(
                worksheet,
                row,
                15,
                assoc.and_then(|a| a.tee_mix_time_ms),
                &int_format,
            )?;
            write_optional_with_format(
                worksheet,
                row,
                16,
                assoc.and_then(|a| a.intake_time_ms),
                &int_format,
            )?;
            write_optional(worksheet, row, 17, assoc.map(|a| a.total_lag_s))?;
            write_optional(worksheet, row, 18, assoc.and_then(|a| a.wgs84_lat))?;
            write_optional(worksheet, row, 19, assoc.and_then(|a| a.wgs84_lng))?;
            worksheet
                .write_string(
                    row,
                    20,
                    assoc.map(|a| a.status.zh_label()).unwrap_or("未匹配"),
                )
                .map_err(excel_error)?;
            worksheet
                .write_string(
                    row,
                    21,
                    assoc
                        .map(|a| if a.preroll_used { "是" } else { "否" })
                        .unwrap_or(MISSING),
                )
                .map_err(excel_error)?;
            write_optional(worksheet, row, 22, assoc.and_then(|a| a.track_gap_s))?;
        }
    }
    let mut widths = vec![
        9.0, 14.0, 18.0, 18.0, 18.0, 30.0, 20.0, 16.0, 25.0, 42.0, 14.0, 14.0, 14.0,
    ];
    if has_underway {
        widths.extend_from_slice(&[12.0, 18.0, 18.0, 18.0, 16.0, 18.0, 18.0, 20.0, 12.0, 14.0]);
    }
    set_widths(worksheet, &widths)
}

/// Algorithmic evidence: why each segment was classified the way it was.
fn export_stable_segments(
    workbook: &mut Workbook,
    segments: &[StableSegment],
) -> Result<(), String> {
    let worksheet = workbook.add_worksheet();
    worksheet.set_name("Stable Segments").map_err(excel_error)?;
    let headers = [
        "区段 #",
        "类型",
        "起始点",
        "中心位置",
        "结束点",
        "电平(原始信号)",
        "长度",
        "有效长度",
        "标准差",
        "MAD",
        "斜率",
        "规则评分（非准确率）",
        "区段 ID",
    ];
    write_headers(worksheet, &headers)?;
    for (row, segment) in segments.iter().enumerate() {
        let row = row as u32 + 1;
        worksheet
            .write_number(row, 0, segment.number as f64)
            .map_err(excel_error)?;
        worksheet
            .write_string(row, 1, segment.kind.label())
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 2, segment.start)
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 3, segment.center)
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 4, segment.end)
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 5, segment.level)
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 6, segment.length as f64)
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 7, segment.effective_length as f64)
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 8, segment.standard_deviation)
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 9, segment.mad)
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 10, segment.slope)
            .map_err(excel_error)?;
        worksheet
            .write_number(row, 11, segment.confidence)
            .map_err(excel_error)?;
        let prefix = match segment.kind {
            SegmentKind::Platform => "H",
            SegmentKind::Bottom => "L",
            SegmentKind::Unknown => "U",
        };
        worksheet
            .write_string(row, 12, format!("{prefix}{}", segment.number))
            .map_err(excel_error)?;
    }
    set_widths(
        worksheet,
        &[
            8.0, 12.0, 12.0, 14.0, 12.0, 18.0, 9.0, 10.0, 14.0, 14.0, 13.0, 11.0,
        ],
    )
}

/// Export every sample from the analysis snapshot, before display decimation.
pub fn export_waveform(result: &FullAnalysisResult, path: &str) -> Result<(), String> {
    if !Path::new(path)
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("csv"))
    {
        return Err("波形数据请保存为 .csv 文件。".into());
    }
    let csv_error = |error: csv::Error| format!("无法写入波形 CSV：{error}");
    let mut file = File::create(path).map_err(|error| format!("无法创建波形 CSV：{error}"))?;
    file.write_all(b"\xEF\xBB\xBF")
        .map_err(|error| format!("无法写入波形 CSV：{error}"))?;
    let mut writer = csv::Writer::from_writer(file);
    writer
        .write_record([
            if result.has_real_time {
                "time"
            } else {
                "sample_index"
            },
            "original_signal",
            "processed_signal",
        ])
        .map_err(csv_error)?;
    for index in 0..result.x.len() {
        writer
            .serialize((
                result.x[index],
                result.original[index],
                result.processed[index],
            ))
            .map_err(csv_error)?;
    }
    writer
        .flush()
        .map_err(|error| format!("无法写入波形 CSV：{error}"))
}

pub fn export_results(result: &FullAnalysisResult, path: &str) -> Result<(), String> {
    let mut workbook = Workbook::new();

    match result.request.mode {
        AnalysisMode::Plateau => {
            // The legacy branch keeps the default single worksheet and its exact
            // column layout so older workbooks stay byte-comparable in structure.
            let worksheet = workbook.add_worksheet();
            let headers = [
                "平台 #",
                "中心位置",
                "起始点",
                "结束点",
                "高度(精炼)",
                "长度",
            ];
            write_headers(worksheet, &headers)?;
            for (row, feature) in result.plateau_features.iter().enumerate() {
                let row = row as u32 + 1;
                worksheet
                    .write_number(row, 0, feature.number as f64)
                    .map_err(excel_error)?;
                worksheet
                    .write_number(row, 1, feature.center)
                    .map_err(excel_error)?;
                worksheet
                    .write_number(row, 2, feature.start)
                    .map_err(excel_error)?;
                worksheet
                    .write_number(row, 3, feature.end)
                    .map_err(excel_error)?;
                worksheet
                    .write_number(row, 4, feature.height)
                    .map_err(excel_error)?;
                worksheet
                    .write_number(row, 5, feature.length as f64)
                    .map_err(excel_error)?;
            }
            set_widths(worksheet, &[10.0, 16.0, 16.0, 16.0, 18.0, 12.0])?;
        }
        AnalysisMode::Droplet => {
            export_droplet_results(
                &mut workbook,
                &result.droplet_measurements,
                &result.underway_associations,
            )?;
            export_stable_segments(&mut workbook, &result.stable_segments)?;
        }
    }

    let statistics = workbook.add_worksheet();
    statistics.set_name("Statistics").map_err(excel_error)?;
    write_headers(statistics, &["统计量", "数值"])?;
    let length_mean = match result.request.mode {
        AnalysisMode::Droplet => result.droplet_statistics.mean_length,
        AnalysisMode::Plateau => result.statistics.mean_length,
    };
    let length_sd = match result.request.mode {
        AnalysisMode::Droplet => result.droplet_statistics.length_standard_deviation,
        AnalysisMode::Plateau => result.statistics.length_standard_deviation,
    };
    let length_rsd = length_mean
        .filter(|average| *average > 0.0)
        .zip(length_sd)
        .map(|(average, deviation)| deviation / average * 100.0);
    for (index, (label, value)) in [
        ("平均高平台长度（点）", length_mean),
        ("高平台长度标准差（点，总体）", length_sd),
        ("高平台长度 RSD (%)", length_rsd),
    ]
    .into_iter()
    .enumerate()
    {
        statistics
            .write_string(index as u32 + 1, 0, label)
            .map_err(excel_error)?;
        write_optional(statistics, index as u32 + 1, 1, value)?;
    }
    statistics
        .write_string(4, 0, "统计范围")
        .map_err(excel_error)?;
    statistics
        .write_string(
            4,
            1,
            "全部已分类高平台，含未形成液滴测量的平台；长度为检测范围点数",
        )
        .map_err(excel_error)?;
    set_widths(statistics, &[34.0, 78.0])?;

    let metadata = workbook.add_worksheet();
    metadata
        .set_name("Analysis Parameters")
        .map_err(excel_error)?;
    let mut meta_row: u32 = 0;
    metadata
        .write_string(meta_row, 0, "处理参数 (JSON)")
        .map_err(excel_error)?;
    metadata
        .write_string(
            meta_row,
            1,
            serde_json::to_string(&result.request).map_err(|e| e.to_string())?,
        )
        .map_err(excel_error)?;
    meta_row += 1;
    metadata
        .write_string(meta_row, 0, "横轴来源")
        .map_err(excel_error)?;
    metadata
        .write_string(
            meta_row,
            1,
            if result.has_real_time {
                "时间列"
            } else {
                "从零开始的采样索引"
            },
        )
        .map_err(excel_error)?;
    meta_row += 1;
    if result.request.mode == AnalysisMode::Droplet {
        metadata
            .write_string(meta_row, 0, "响应定义")
            .map_err(excel_error)?;
        metadata
            .write_string(
                meta_row,
                1,
                "highMinusLowBaselineV1：高平台原始电平 − 高平台中心处低基线",
            )
            .map_err(excel_error)?;
        meta_row += 1;
        metadata
            .write_string(meta_row, 0, "评分说明")
            .map_err(excel_error)?;
        metadata
            .write_string(
                meta_row,
                1,
                "规则评分（非准确率），手动幅度区间区段基准分为 1。",
            )
            .map_err(excel_error)?;
        meta_row += 1;
        if let Some(settings) = &result.underway_settings {
            metadata
                .write_string(meta_row, 0, "走航流体延迟参数 (JSON)")
                .map_err(excel_error)?;
            metadata
                .write_string(
                    meta_row,
                    1,
                    serde_json::to_string(settings).map_err(|e| e.to_string())?,
                )
                .map_err(excel_error)?;
            meta_row += 1;
        }
        if let Some(track) = &result.track_summary {
            metadata
                .write_string(meta_row, 0, "走航轨迹文件")
                .map_err(excel_error)?;
            metadata
                .write_string(
                    meta_row,
                    1,
                    format!(
                        "{} (有效 {}/{})",
                        track.file_name, track.valid_point_count, track.point_count
                    ),
                )
                .map_err(excel_error)?;
        }
    }
    set_widths(metadata, &[28.0, 72.0])?;
    workbook.save(path).map_err(excel_error)
}

fn chart_indices(length: usize, limit: usize) -> Vec<usize> {
    if length <= limit {
        return (0..length).collect();
    }
    let step = length as f64 / limit as f64;
    let mut indices: Vec<usize> = (0..limit)
        .map(|index| (index as f64 * step).floor() as usize)
        .collect();
    indices.push(length - 1);
    indices.sort_unstable();
    indices.dedup();
    indices
}

fn finite_bounds(values: impl Iterator<Item = f64>) -> Option<(f64, f64)> {
    let mut minimum = f64::INFINITY;
    let mut maximum = f64::NEG_INFINITY;
    for value in values.filter(|value| value.is_finite()) {
        minimum = minimum.min(value);
        maximum = maximum.max(value);
    }
    minimum.is_finite().then_some((minimum, maximum))
}

fn draw_chart<DB: DrawingBackend>(
    root: DrawingArea<DB, Shift>,
    result: &FullAnalysisResult,
) -> Result<(), String>
where
    DB::ErrorType: std::fmt::Debug,
{
    root.fill(&WHITE)
        .map_err(|error| format!("无法初始化图表：{error:?}"))?;
    let (mut x_min, mut x_max) = finite_bounds(result.x.iter().copied()).unwrap_or((0.0, 1.0));
    let (data_min, data_max) = finite_bounds(
        result
            .original
            .iter()
            .copied()
            .chain(result.processed.iter().copied()),
    )
    .unwrap_or((0.0, 1.0));
    let mut y_min = data_min;
    let mut y_max = data_max;
    if result.request.mode == AnalysisMode::Droplet
        && let Some(bands) = &result.request.droplet.amplitude_bands
    {
        // A configured window may sit far above the measured signal (the defaults reach
        // 0.5). Only admit boundaries near the data, otherwise the signal is squashed
        // into a thin strip; the band fills are clipped to the data frame regardless.
        let data_span = data_max - data_min;
        let reach = if data_span.abs() < f64::EPSILON {
            0.5
        } else {
            data_span * 0.25
        };
        for boundary in [bands.low_min, bands.low_max, bands.high_min, bands.high_max] {
            if boundary >= data_min - reach && boundary <= data_max + reach {
                y_min = y_min.min(boundary);
                y_max = y_max.max(boundary);
            }
        }
    }
    if (x_max - x_min).abs() < f64::EPSILON {
        x_min -= 0.5;
        x_max += 0.5;
    }
    if (y_max - y_min).abs() < f64::EPSILON {
        y_min -= 0.5;
        y_max += 0.5;
    } else {
        let padding = (y_max - y_min) * 0.08;
        y_min -= padding;
        y_max += padding;
    }

    // No in-figure title: the exported file carries only the operator's data and column
    // headers, so it can be dropped straight into a report or manuscript.
    let mut chart = ChartBuilder::on(&root)
        .margin(45)
        .x_label_area_size(140)
        .y_label_area_size(190)
        .build_cartesian_2d(x_min..x_max, y_min..y_max)
        .map_err(|error| format!("无法创建图表坐标系：{error:?}"))?;
    let tick_formatter = |value: &f64| format_tick(*value);
    chart
        .configure_mesh()
        .x_labels(10)
        .y_labels(8)
        .x_desc(result.x_label.as_str())
        .y_desc(result.y_label.as_str())
        .label_style(chart_font(30.0).color(&TEXT_COLOR))
        .axis_desc_style(chart_font(38.0).color(&TEXT_COLOR))
        .x_label_formatter(&tick_formatter)
        .y_label_formatter(&tick_formatter)
        .light_line_style(GRID_COLOR)
        .bold_line_style(GRID_BOLD_COLOR)
        .axis_style(AXIS_COLOR)
        .draw()
        .map_err(|error| format!("无法绘制图表网格：{error:?}"))?;

    if result.request.mode == AnalysisMode::Plateau {
        chart
            .draw_series(std::iter::once(Rectangle::new(
                [
                    (x_min, result.request.plateau.threshold_low),
                    (x_max, result.request.plateau.threshold_high),
                ],
                RGBAColor(214, 144, 39, 0.08).filled(),
            )))
            .map_err(|error| format!("无法绘制检测区间：{error:?}"))?;
    }

    let indices = chart_indices(result.original.len(), CHART_SAMPLE_LIMIT);
    if result.request.mode == AnalysisMode::Droplet
        && let Some(bands) = &result.request.droplet.amplitude_bands
    {
        for (lower, upper, color) in [
            (bands.low_min, bands.low_max, BOTTOM_COLOR),
            (bands.high_min, bands.high_max, PLATFORM_COLOR),
        ] {
            chart
                .draw_series(std::iter::once(Rectangle::new(
                    [(x_min, lower), (x_max, upper)],
                    color.mix(0.07).filled(),
                )))
                .map_err(|error| format!("无法绘制幅度区间：{error:?}"))?;
            for value in [lower, upper] {
                chart
                    .draw_series(LineSeries::new(
                        [(x_min, value), (x_max, value)],
                        color.mix(0.5).stroke_width(2),
                    ))
                    .map_err(|error| format!("无法绘制幅度边界：{error:?}"))?;
            }
        }
    }
    chart
        .draw_series(LineSeries::new(
            indices
                .iter()
                .map(|index| (result.x[*index], result.original[*index])),
            ORIGINAL_COLOR.stroke_width(2),
        ))
        .map_err(|error| format!("无法绘制原始信号：{error:?}"))?
        .label("原始信号")
        .legend(|(x, y)| PathElement::new([(x, y), (x + 34, y)], ORIGINAL_COLOR.stroke_width(2)));
    chart
        .draw_series(LineSeries::new(
            indices
                .iter()
                .map(|index| (result.x[*index], result.processed[*index])),
            PROCESSED_COLOR.stroke_width(4),
        ))
        .map_err(|error| format!("无法绘制处理后信号：{error:?}"))?
        .label(if result.request.mode == AnalysisMode::Droplet {
            "检测信号"
        } else {
            "处理后信号"
        })
        .legend(|(x, y)| PathElement::new([(x, y), (x + 34, y)], PROCESSED_COLOR.stroke_width(4)));

    match result.request.mode {
        AnalysisMode::Plateau => {
            chart
                .draw_series(result.plateau_features.iter().map(|feature| {
                    Circle::new(
                        (feature.center, feature.height),
                        7,
                        RGBColor(214, 144, 39).filled(),
                    )
                }))
                .map_err(|error| format!("无法绘制平台标记：{error:?}"))?;
        }
        AnalysisMode::Droplet => {
            // Distinguish segment roles by both marker shape and color so monochrome print stays unambiguous.
            let platform: Vec<(f64, f64)> = result
                .stable_segments
                .iter()
                .filter(|segment| segment.kind == SegmentKind::Platform)
                .map(|segment| (segment.center, segment.level))
                .collect();
            let bottom: Vec<(f64, f64)> = result
                .stable_segments
                .iter()
                .filter(|segment| segment.kind == SegmentKind::Bottom)
                .map(|segment| (segment.center, segment.level))
                .collect();
            let unknown: Vec<(f64, f64)> = result
                .stable_segments
                .iter()
                .filter(|segment| segment.kind == SegmentKind::Unknown)
                .map(|segment| (segment.center, segment.level))
                .collect();
            if !platform.is_empty() {
                chart
                    .draw_series(platform.iter().map(|(x, y)| {
                        EmptyElement::at((*x, *y))
                            + Rectangle::new([(-5, -5), (5, 5)], PLATFORM_COLOR.filled())
                    }))
                    .map_err(|error| format!("无法绘制高平台标记：{error:?}"))?
                    .label("高平台 (H)")
                    .legend(|(x, y)| Rectangle::new([(x + 12, y - 5), (x + 22, y + 5)], PLATFORM_COLOR.filled()));
            }
            if !bottom.is_empty() {
                chart
                    .draw_series(
                        bottom
                            .iter()
                            .map(|(x, y)| Circle::new((*x, *y), 6, BOTTOM_COLOR.filled())),
                    )
                    .map_err(|error| format!("无法绘制低平台标记：{error:?}"))?
                    .label("低平台基线 (L)")
                    .legend(|(x, y)| Circle::new((x + 17, y), 6, BOTTOM_COLOR.filled()));
            }
            if !unknown.is_empty() {
                chart
                    .draw_series(
                        unknown
                            .iter()
                            .map(|(x, y)| Circle::new((*x, *y), 5, UNKNOWN_COLOR.stroke_width(2))),
                    )
                    .map_err(|error| format!("无法绘制未分类标记：{error:?}"))?
                    .label("未分类 (U)")
                    .legend(|(x, y)| Circle::new((x + 17, y), 5, UNKNOWN_COLOR.stroke_width(2)));
            }
            chart
                .draw_series(result.droplet_measurements.iter().map(|measurement| {
                    Circle::new(
                        (measurement.center, measurement.high_level),
                        10,
                        MEASUREMENT_COLOR.stroke_width(4),
                    )
                }))
                .map_err(|error| format!("无法绘制液滴标记：{error:?}"))?
                .label("高平台实测点")
                .legend(|(x, y)| Circle::new((x + 17, y), 10, MEASUREMENT_COLOR.stroke_width(4)));
            chart
                .draw_series(result.droplet_measurements.iter().map(|m| {
                    PathElement::new(
                        vec![(m.center, m.high_level), (m.center, m.baseline_reference)],
                        DELTA_COLOR.stroke_width(3),
                    )
                }))
                .map_err(|error| format!("无法绘制高平台基线差：{error:?}"))?;
        }
    }

    chart
        .configure_series_labels()
        .label_font(chart_font(30.0).color(&TEXT_COLOR))
        .legend_area_size(34)
        .margin(12)
        .background_style(WHITE.mix(0.94))
        .border_style(RGBColor(198, 208, 215))
        .position(SeriesLabelPosition::UpperRight)
        .draw()
        .map_err(|error| format!("无法绘制图例：{error:?}"))?;
    root.present()
        .map_err(|error| format!("无法完成图表导出：{error:?}"))
}

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

fn crc32(data: &[u8]) -> u32 {
    let mut crc = u32::MAX;
    for byte in data {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = if crc & 1 == 1 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

/// Offset of a chunk's length field, or None when the chunk is absent.
fn png_chunk(bytes: &[u8], kind: &[u8; 4]) -> Option<usize> {
    let mut offset = PNG_SIGNATURE.len();
    while offset + 12 <= bytes.len() {
        let length = u32::from_be_bytes(bytes.get(offset..offset + 4)?.try_into().ok()?) as usize;
        if bytes.get(offset + 4..offset + 8)? == kind.as_slice() {
            return Some(offset);
        }
        offset = offset.checked_add(12 + length)?;
    }
    None
}

/// plotters' bitmap backend has no DPI concept, so declare the physical resolution with
/// a pHYs chunk. This keeps 3600 × 2100 px a 12 × 7 in figure at 300 dpi when placed
/// into Word, Illustrator, or a print pipeline.
fn tag_png_dpi(path: &Path, dpi: u32) -> Result<(), String> {
    let bytes = fs::read(path).map_err(|error| format!("无法读取图表文件：{error}"))?;
    if !bytes.starts_with(PNG_SIGNATURE) {
        return Err("导出的图表不是有效的 PNG 文件。".into());
    }
    if png_chunk(&bytes, b"pHYs").is_some() {
        return Ok(());
    }
    let ihdr = png_chunk(&bytes, b"IHDR").ok_or("导出的 PNG 缺少 IHDR 数据块。")?;
    let ihdr_length = u32::from_be_bytes(
        bytes[ihdr..ihdr + 4]
            .try_into()
            .map_err(|_| "PNG 数据块损坏。")?,
    ) as usize;
    let insert_at = ihdr
        .checked_add(12 + ihdr_length)
        .filter(|offset| *offset <= bytes.len())
        .ok_or("导出的 PNG 数据块损坏。")?;
    let pixels_per_metre = (f64::from(dpi) / 0.0254).round() as u32;
    let mut chunk = Vec::with_capacity(21);
    chunk.extend_from_slice(&9u32.to_be_bytes());
    chunk.extend_from_slice(b"pHYs");
    chunk.extend_from_slice(&pixels_per_metre.to_be_bytes());
    chunk.extend_from_slice(&pixels_per_metre.to_be_bytes());
    chunk.push(1); // unit: metre
    let checksum = crc32(&chunk[4..17]);
    chunk.extend_from_slice(&checksum.to_be_bytes());

    let mut tagged = Vec::with_capacity(bytes.len() + chunk.len());
    tagged.extend_from_slice(&bytes[..insert_at]);
    tagged.extend_from_slice(&chunk);
    tagged.extend_from_slice(&bytes[insert_at..]);
    fs::write(path, tagged).map_err(|error| format!("无法写入图表 DPI 信息：{error}"))
}

/// The vector backend writes pixel-sized width/height attributes. Give the SVG the same
/// 12 × 7 in physical page as the 300 dpi PNG so both exports import at the same size.
fn set_svg_physical_size(path: &Path) -> Result<(), String> {
    let svg = fs::read_to_string(path).map_err(|error| format!("无法读取图表文件：{error}"))?;
    let start = svg.find("<svg").ok_or("导出的图表不是有效的 SVG 文件。")?;
    let end = svg[start..]
        .find('>')
        .map(|offset| start + offset)
        .ok_or("导出的 SVG 根元素不完整。")?;
    let original = &svg[start..=end];
    let sized = original
        .replacen(
            &format!("width=\"{CHART_WIDTH}\""),
            &format!("width=\"{CHART_WIDTH_INCHES}in\""),
            1,
        )
        .replacen(
            &format!("height=\"{CHART_HEIGHT}\""),
            &format!("height=\"{CHART_HEIGHT_INCHES}in\""),
            1,
        );
    if sized == original {
        return Err("无法写入 SVG 物理尺寸。".into());
    }
    let mut output = String::with_capacity(svg.len() + 8);
    output.push_str(&svg[..start]);
    output.push_str(&sized);
    output.push_str(&svg[end + 1..]);
    fs::write(path, output).map_err(|error| format!("无法写入 SVG 物理尺寸：{error}"))
}

pub fn export_chart(result: &FullAnalysisResult, path: &str) -> Result<(), String> {
    let path_object = Path::new(path);
    let size = (CHART_WIDTH, CHART_HEIGHT);
    match path_object
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => {
            draw_chart(BitMapBackend::new(path, size).into_drawing_area(), result)?;
            tag_png_dpi(path_object, CHART_DPI)
        }
        "svg" => {
            draw_chart(SVGBackend::new(path, size).into_drawing_area(), result)?;
            set_svg_physical_size(path_object)
        }
        _ => Err("图表仅支持导出为 PNG 或 SVG。".into()),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use tempfile::tempdir;

    use crate::analyzer::analyze_dataset;
    use crate::models::{AnalysisMode, AnalysisRequest, Dataset, DropletParams, PreprocessParams};

    use super::*;

    fn fixture_dataset(signal: Vec<f64>) -> Dataset {
        Dataset {
            revision: 1,
            file_name: "fixture.csv".into(),
            columns: Vec::new(),
            data_column_name: "Signal".into(),
            time_column_name: None,
            signal: Arc::new(signal),
            time: None,
            detection_timestamps_ms: None,
            missing_timestamp_rows: 0,
            loop_indices: None,
            underway: None,
            track_load_warning: None,
            dropped_rows: 0,
        }
    }

    #[test]
    fn waveform_csv_keeps_every_processed_sample_and_the_original_selected_coordinates() {
        use crate::analyzer::response_from_result;
        use crate::models::XRange;

        let directory = tempdir().unwrap();
        for real_time in [false, true] {
            let mut dataset = fixture_dataset(
                (0..15_030)
                    .map(|i| {
                        (i as f64 * 0.12).sin() * 0.001 + if i % 500 < 200 { 0.3 } else { 0.0 }
                    })
                    .collect(),
            );
            if real_time {
                dataset.time = Some(Arc::new(
                    (0..15_030).map(|i| 3.0 + i as f64 * 0.25).collect(),
                ));
            }
            let x = |i: usize| {
                if real_time {
                    3.0 + i as f64 * 0.25
                } else {
                    i as f64
                }
            };
            let request = AnalysisRequest {
                x_range: Some(XRange {
                    min: Some(x(100)),
                    max: Some(x(14_900)),
                }),
                ..AnalysisRequest::default()
            };
            let (result, _) = analyze_dataset(&dataset, &request, None);
            assert_eq!(result.x.len(), 14_801);
            assert!(response_from_result(&result).plot.x.len() < result.x.len());
            assert_ne!(result.original, result.processed);
            let path = directory.path().join(format!("waveform-{real_time}.csv"));
            export_waveform(&result, path.to_str().unwrap()).unwrap();
            assert!(std::fs::read(&path).unwrap().starts_with(b"\xEF\xBB\xBF"));
            let mut reader = csv::Reader::from_path(&path).unwrap();
            assert_eq!(
                reader.headers().unwrap().get(0),
                Some(if real_time { "time" } else { "sample_index" })
            );
            assert_eq!(reader.headers().unwrap().get(2), Some("processed_signal"));
            let rows: Vec<_> = reader
                .deserialize::<(f64, f64, f64)>()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(rows.len(), result.x.len());
            for (index, row) in rows.iter().enumerate() {
                assert_eq!(
                    *row,
                    (
                        result.x[index],
                        result.original[index],
                        result.processed[index]
                    )
                );
            }
            assert_eq!(rows.first().unwrap().0, x(100));
            assert_eq!(rows.last().unwrap().0, x(14_900));
            assert!(
                export_waveform(
                    &result,
                    directory.path().join("missing/out.csv").to_str().unwrap()
                )
                .is_err()
            );
            assert!(
                export_waveform(
                    &result,
                    directory.path().join("waveform.xlsx").to_str().unwrap()
                )
                .is_err()
            );
            assert!(!directory.path().join("waveform.xlsx").exists());
        }
    }

    #[test]
    fn result_workbook_and_both_chart_formats_are_written() {
        let directory = tempdir().expect("temporary export directory");
        let mut signal = vec![0.0; 20];
        signal.extend(vec![0.3; 15]);
        signal.extend(vec![0.0; 20]);
        let dataset = fixture_dataset(signal);
        let (result, _) = analyze_dataset(&dataset, &AnalysisRequest::default(), None);
        let workbook = directory.path().join("results.xlsx");
        let png = directory.path().join("chart.png");
        let svg = directory.path().join("chart.svg");

        export_results(&result, workbook.to_str().unwrap()).expect("Excel export");
        export_chart(&result, png.to_str().unwrap()).expect("PNG export");
        export_chart(&result, svg.to_str().unwrap()).expect("SVG export");

        for path in [workbook, png, svg] {
            assert!(path.metadata().expect("export metadata").len() > 100);
        }
    }

    #[test]
    fn droplet_export_writes_measurements_and_segment_evidence() {
        let directory = tempdir().expect("temporary export directory");
        // Two asymmetric states repeated three times: Platform / Bottom alternating.
        let mut signal = Vec::new();
        for _ in 0..3 {
            signal.extend(vec![0.0348; 120]);
            signal.extend(vec![0.0006169; 60]);
        }
        signal.extend(vec![0.0348; 120]);
        let dataset = fixture_dataset(signal);
        let request = AnalysisRequest {
            mode: AnalysisMode::Droplet,
            preprocess: PreprocessParams {
                smooth_window: 5,
                smooth_order: 3,
                clipping_percentile: 100.0,
                ..PreprocessParams::default()
            },
            droplet: DropletParams {
                amplitude_bands: None,
                stability_window: 5,
                min_segment_length: 3,
                ..DropletParams::default()
            },
            ..AnalysisRequest::default()
        };
        let (result, _) = analyze_dataset(&dataset, &request, None);
        assert!(
            !result.droplet_measurements.is_empty(),
            "fixture must produce droplets: {:?}",
            result.warnings
        );
        assert!(!result.stable_segments.is_empty());

        let workbook = directory.path().join("droplets.xlsx");
        let png = directory.path().join("droplets.png");
        let svg = directory.path().join("droplets.svg");
        export_results(&result, workbook.to_str().unwrap()).expect("droplet Excel export");
        export_chart(&result, png.to_str().unwrap()).expect("droplet PNG export");
        export_chart(&result, svg.to_str().unwrap()).expect("droplet SVG export");
        for path in [workbook, png, svg] {
            assert!(path.metadata().expect("export metadata").len() > 100);
        }

        // A ZIP stores entry names uncompressed, so the second worksheet's part name
        // is directly visible: the segment-evidence sheet really was written.
        let raw = std::fs::read(directory.path().join("droplets.xlsx")).expect("workbook bytes");
        let text = String::from_utf8_lossy(&raw);
        assert!(text.contains("xl/worksheets/sheet1.xml"));
        assert!(text.contains("xl/worksheets/sheet2.xml"));
        // Read the workbook back: columns must encode the new physics and exact IDs.
        use calamine::{Data, Reader, open_workbook_auto};
        let mut book = open_workbook_auto(directory.path().join("droplets.xlsx")).unwrap();
        let sheet = book.worksheet_range("Droplet Results").unwrap();
        assert_eq!(
            sheet.get_value((0, 2)),
            Some(&Data::String("高平台实测值".into()))
        );
        assert_eq!(
            sheet.get_value((0, 5)),
            Some(&Data::String("低平台基线（高平台中心）".into()))
        );
        for (i, m) in result.droplet_measurements.iter().enumerate() {
            let row = i as u32 + 1;
            assert_eq!(sheet.get_value((row, 2)), Some(&Data::Float(m.high_level)));
            assert_eq!(
                sheet.get_value((row, 5)),
                Some(&Data::Float(m.baseline_reference))
            );
            assert_eq!(
                sheet.get_value((row, 6)),
                Some(&Data::Float(m.corrected_signal))
            );
            assert_eq!(
                sheet.get_value((row, 10)),
                Some(&Data::String(format!("H{}", m.high_segment)))
            );
            for (column, id) in [(11, m.left_low_segment), (12, m.right_low_segment)] {
                assert_eq!(
                    sheet.get_value((row, column)),
                    Some(&Data::String(
                        id.map_or_else(|| MISSING.to_owned(), |n| format!("L{n}"))
                    ))
                );
            }
        }
        let metadata = book.worksheet_range("Analysis Parameters").unwrap();
        assert!(
            metadata
                .get_value((2, 1))
                .unwrap()
                .to_string()
                .contains("highMinusLowBaselineV1")
        );
        let statistics = book.worksheet_range("Statistics").unwrap();
        assert_eq!(
            statistics.get_value((1, 1)),
            Some(&Data::Float(result.droplet_statistics.mean_length.unwrap()))
        );
        assert_eq!(
            statistics.get_value((2, 1)),
            Some(&Data::Float(
                result.droplet_statistics.length_standard_deviation.unwrap()
            ))
        );
        assert_eq!(
            statistics.get_value((3, 1)),
            Some(&Data::Float(result.droplet_statistics.length_rsd.unwrap()))
        );
    }

    fn chart_fixture() -> Dataset {
        let mut signal = vec![0.0; 60];
        signal.extend(vec![0.3; 80]);
        signal.extend(vec![0.0; 60]);
        signal.extend(vec![0.3; 80]);
        signal.extend(vec![0.0; 60]);
        let mut dataset = fixture_dataset(signal);
        let sample_count = dataset.signal.len();
        dataset.time = Some(Arc::new(
            (0..sample_count)
                .map(|index| 100.0 + index as f64 * 0.5)
                .collect(),
        ));
        dataset.data_column_name = "信号强度 (a.u.)".into();
        dataset.time_column_name = Some("采集时间 (s)".into());
        dataset
    }

    #[test]
    fn chart_axes_use_selected_column_names_and_have_no_figure_title() {
        let directory = tempdir().expect("temporary export directory");
        let dataset = chart_fixture();
        let (result, _) = analyze_dataset(&dataset, &AnalysisRequest::default(), None);
        assert_eq!(result.x_label, "采集时间 (s)");
        assert_eq!(result.y_label, "信号强度 (a.u.)");

        let path = directory.path().join("axes.svg");
        export_chart(&result, path.to_str().unwrap()).expect("SVG export");
        let svg = std::fs::read_to_string(path).expect("SVG text");
        assert!(svg.contains("采集时间 (s)"), "x axis column name missing");
        assert!(
            svg.contains("信号强度 (a.u.)"),
            "y axis column name missing"
        );
        assert!(!svg.contains("Microdroplet Spectrum Analysis"));
        assert!(!svg.contains("Dual-State Droplet"));
        // The vector file declares the same 12 × 7 in page as the 300 dpi PNG.
        assert!(svg.contains("width=\"12in\""));
        assert!(svg.contains("height=\"7in\""));
        assert!(svg.contains(&format!("viewBox=\"0 0 {CHART_WIDTH} {CHART_HEIGHT}\"")));
    }

    #[test]
    fn chart_without_a_time_column_names_the_sample_index_axis() {
        let directory = tempdir().expect("temporary export directory");
        let dataset = fixture_dataset(vec![0.0, 0.3, 0.0, 0.3]);
        let (result, _) = analyze_dataset(&dataset, &AnalysisRequest::default(), None);
        assert_eq!(result.x_label, "数据点");
        assert_eq!(result.y_label, "Signal");
        let path = directory.path().join("index.svg");
        export_chart(&result, path.to_str().unwrap()).expect("SVG export");
        let svg = std::fs::read_to_string(path).expect("SVG text");
        assert!(svg.contains("数据点"));
        assert!(svg.contains("Signal"));
    }

    #[test]
    fn png_chart_is_12_by_7_inches_at_300_dpi() {
        let directory = tempdir().expect("temporary export directory");
        let dataset = chart_fixture();
        let (result, _) = analyze_dataset(&dataset, &AnalysisRequest::default(), None);
        let path = directory.path().join("dpi.png");
        export_chart(&result, path.to_str().unwrap()).expect("PNG export");

        let bytes = std::fs::read(&path).expect("PNG bytes");
        assert!(bytes.starts_with(PNG_SIGNATURE));
        let ihdr = png_chunk(&bytes, b"IHDR").expect("IHDR chunk");
        assert_eq!(&bytes[ihdr + 4..ihdr + 8], b"IHDR");
        let width = u32::from_be_bytes(bytes[ihdr + 8..ihdr + 12].try_into().unwrap());
        let height = u32::from_be_bytes(bytes[ihdr + 12..ihdr + 16].try_into().unwrap());
        assert_eq!((width, height), (CHART_WIDTH, CHART_HEIGHT));

        let phys = png_chunk(&bytes, b"pHYs").expect("pHYs chunk");
        assert_eq!(&bytes[phys + 4..phys + 8], b"pHYs");
        let x_ppu = u32::from_be_bytes(bytes[phys + 8..phys + 12].try_into().unwrap());
        let y_ppu = u32::from_be_bytes(bytes[phys + 12..phys + 16].try_into().unwrap());
        assert_eq!((x_ppu, y_ppu, bytes[phys + 16]), (11_811, 11_811, 1));

        // Tagging an already-tagged file must be a no-op, never a duplicate chunk.
        let length = bytes.len();
        tag_png_dpi(&path, CHART_DPI).expect("re-tag PNG");
        assert_eq!(std::fs::read(&path).unwrap().len(), length);
    }

    #[test]
    fn imported_column_names_reach_the_exported_chart() {
        use crate::models::LoadDataRequest;

        let directory = tempdir().expect("temporary export directory");
        let csv_path = directory.path().join("sample.csv");
        std::fs::write(
            &csv_path,
            "采集时间 (s),信号强度 (V)\n0,0\n1,0.3\n2,0\n3,0.3\n4,0\n5,0\n",
        )
        .expect("fixture CSV");
        let (dataset, _) = crate::data::load(
            &LoadDataRequest {
                path: csv_path.to_string_lossy().into_owned(),
                data_column_index: 1,
                time_column_index: Some(0),
                sample_key: None,
            },
            1,
        )
        .expect("imported dataset");
        assert_eq!(dataset.data_column_name, "信号强度 (V)");
        assert_eq!(dataset.time_column_name.as_deref(), Some("采集时间 (s)"));

        let (result, _) = analyze_dataset(&dataset, &AnalysisRequest::default(), None);
        let path = directory.path().join("imported.svg");
        export_chart(&result, path.to_str().unwrap()).expect("SVG export");
        let svg = std::fs::read_to_string(path).expect("SVG text");
        assert!(svg.contains("采集时间 (s)"));
        assert!(svg.contains("信号强度 (V)"));
    }

    #[test]
    fn tick_labels_stay_compact_and_group_thousands() {
        assert_eq!(format_tick(0.0), "0");
        assert_eq!(format_tick(0.05), "0.05");
        assert_eq!(format_tick(-0.00012), "-0.00012");
        assert_eq!(format_tick(1.234567), "1.234567");
        assert_eq!(format_tick(1_000.5), "1,000.5");
        assert_eq!(format_tick(50_000.0), "50,000");
        assert_eq!(format_tick(12_345_678.0), "1.235e7");
    }

    #[test]
    fn underway_excel_and_chart_colors_are_formatted_and_distinct() {
        use calamine::{Data, Reader, open_workbook_auto};

        let directory = tempdir().expect("temporary export directory");
        let mut signal = Vec::new();
        for _ in 0..2 {
            signal.extend(vec![0.0348; 120]);
            signal.extend(vec![0.0006; 60]);
        }
        signal.extend(vec![0.0348; 120]);
        let dataset = fixture_dataset(signal);
        let request = AnalysisRequest {
            mode: AnalysisMode::Droplet,
            preprocess: PreprocessParams {
                smooth_window: 5,
                smooth_order: 3,
                clipping_percentile: 100.0,
                ..PreprocessParams::default()
            },
            droplet: DropletParams {
                amplitude_bands: None,
                stability_window: 5,
                min_segment_length: 3,
                ..DropletParams::default()
            },
            ..AnalysisRequest::default()
        };
        let (mut result, _) = analyze_dataset(&dataset, &request, None);
        assert!(!result.droplet_measurements.is_empty());

        let epoch_detect: f64 = 1_770_000_010_000.0;
        let epoch_tee: f64 = 1_770_000_005_000.0;
        let epoch_intake: f64 = 1_770_000_000_000.0;
        result.underway_associations = result
            .droplet_measurements
            .iter()
            .map(|m| crate::underway::DropletGeoAssociation {
                measurement_number: m.number,
                high_segment: m.high_segment,
                loop_index: Some(2),
                detect_time_ms: Some(epoch_detect),
                tee_mix_time_ms: Some(epoch_tee),
                intake_time_ms: Some(epoch_intake),
                total_lag_s: 10.0,
                wgs84_lat: Some(30.123456),
                wgs84_lng: Some(120.654321),
                interpolated: true,
                simulated: false,
                preroll_used: true,
                track_gap_s: Some(1.5),
                status: crate::underway::GeoAssociationStatus::Interpolated,
            })
            .collect();
        result.track_summary = Some(crate::underway::TrackSummary {
            file_name: "track.csv".into(),
            point_count: 10,
            valid_point_count: 9,
            start_ms: Some(epoch_intake),
            end_ms: Some(epoch_detect),
        });
        result.underway_settings = None;

        let workbook = directory.path().join("underway.xlsx");
        export_results(&result, workbook.to_str().unwrap()).expect("underway Excel export");
        let mut book = open_workbook_auto(&workbook).unwrap();
        let sheet = book.worksheet_range("Droplet Results").unwrap();
        assert_eq!(sheet.get_value((0, 21)), Some(&Data::String("使用预缓存".into())));
        assert_eq!(sheet.get_value((0, 22)), Some(&Data::String("轨迹间隔 (s)".into())));
        assert_eq!(sheet.get_value((1, 13)), Some(&Data::Float(2.0)));
        assert_eq!(sheet.get_value((1, 14)), Some(&Data::Float(epoch_detect)));
        assert_eq!(sheet.get_value((1, 16)), Some(&Data::Float(epoch_intake)));
        assert_eq!(sheet.get_value((1, 21)), Some(&Data::String("是".into())));
        assert_eq!(sheet.get_value((1, 22)), Some(&Data::Float(1.5)));

        // When underway_settings is None, track metadata sits directly at row 4 without an empty gap
        let metadata = book.worksheet_range("Analysis Parameters").unwrap();
        assert_eq!(metadata.get_value((4, 0)), Some(&Data::String("走航轨迹文件".into())));
        assert_eq!(
            metadata.get_value((4, 1)),
            Some(&Data::String("track.csv (有效 9/10)".into()))
        );

        let svg_path = directory.path().join("colors.svg");
        export_chart(&result, svg_path.to_str().unwrap()).expect("SVG export");
        let svg = std::fs::read_to_string(svg_path).expect("SVG text");
        assert!(svg.contains("#1668C1"), "BOTTOM_COLOR missing from SVG");
    }
}
