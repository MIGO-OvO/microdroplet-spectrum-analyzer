mod analyzer;
mod calibration_io;
mod commands;
mod csv_samples;
mod data;
mod export;
mod models;
mod sample_store;
mod satellite;
mod underway;

use commands::AppState;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .setup(|app| {
            let cache = app.path().app_cache_dir()?.join("map-cache");
            app.manage(satellite::SatelliteTiles::new(cache)?);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::inspect_data_file,
            commands::load_data_file,
            commands::analyze_signal,
            commands::plot_view,
            commands::suggest_droplet_parameters,
            commands::export_results,
            commands::export_waveform,
            commands::export_chart,
            commands::write_map_export,
            commands::save_sample,
            commands::get_underway_settings,
            commands::save_underway_settings,
            commands::load_track_file,
            commands::clear_track_file,
            commands::save_underway_samples,
            sample_store::list_samples,
            satellite::satellite_tile,
            calibration_io::read_calibration_artifact,
            calibration_io::write_calibration_artifact,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Microdroplet Spectrum Analyzer");
}
