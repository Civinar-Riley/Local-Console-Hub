//! Configuration maintenance commands. Native pickers keep their parent window
//! and use RFD's Windows STA worker, as the discovery picker does.

use tauri::State;

use crate::app::config_maintenance::{
    ConfigExportFile, ConfigImportFile, ConfigImportPreview, ConfigMaintenanceResult,
    ConfigRelocationForm, ConfigRelocationPreview, ConfigState,
};
use crate::app::ui_preferences::UiPreferencesState;
use crate::session::core::SessionCore;

#[tauri::command]
pub async fn read_config_import(
    window: tauri::WebviewWindow,
) -> Result<Option<ConfigImportFile>, String> {
    #[cfg(windows)]
    {
        let file = parent_dialog(&window)
            .await?
            .set_title("选择要导入的配置或备份")
            .add_filter("配置和备份", &["yaml", "yml", "json"])
            .pick_file()
            .await;
        let path = file.map(|file| file.path().to_path_buf());
        tauri::async_runtime::spawn_blocking(move || {
            crate::app::config_maintenance::read_import(path.as_deref())
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Err("当前平台不支持原生文件选择。".to_owned())
    }
}

#[tauri::command]
pub async fn export_config(
    window: tauri::WebviewWindow,
    include_ui_preferences: bool,
    include_environment_values: Option<bool>,
) -> Result<Option<ConfigExportFile>, String> {
    let include_environment_values = include_environment_values.unwrap_or(false);
    #[cfg(windows)]
    {
        use tauri::Manager;

        let dialog = parent_dialog(&window).await?.set_title("导出配置备份");
        let dialog = if include_ui_preferences {
            dialog
                .add_filter("配置和界面偏好备份", &["json"])
                .set_file_name("local-console-hub-backup.json")
        } else {
            dialog
                .add_filter("YAML 配置", &["yaml", "yml"])
                .set_file_name("local-console-hub-config.yaml")
        };
        let Some(file) = dialog.save_file().await else {
            return Ok(None);
        };
        let path = file.path().to_path_buf();
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || {
            app.state::<ConfigState>()
                .export_to_with_environment_values(
                    &app.state::<UiPreferencesState>(),
                    include_ui_preferences,
                    include_environment_values,
                    Some(&path),
                )
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (window, include_ui_preferences, include_environment_values);
        Err("当前平台不支持原生文件选择。".to_owned())
    }
}

#[cfg(windows)]
async fn parent_dialog(window: &tauri::WebviewWindow) -> Result<rfd::AsyncFileDialog, String> {
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = sender.try_send(rfd::AsyncFileDialog::new().set_parent(&parent));
        })
        .map_err(|error| error.to_string())?;
    receiver
        .recv()
        .await
        .ok_or_else(|| "无法创建文件选择窗口。".to_owned())
}

#[tauri::command(async)]
pub fn preview_config_import(
    config: State<'_, ConfigState>,
    core: State<'_, SessionCore>,
    content: String,
) -> Result<ConfigImportPreview, String> {
    config.preview_import(&core, &content)
}

#[tauri::command(async)]
pub fn apply_config_import(
    config: State<'_, ConfigState>,
    core: State<'_, SessionCore>,
    preferences: State<'_, UiPreferencesState>,
    content: String,
    original_config: Option<String>,
    selected_indices: Vec<usize>,
    include_ui_preferences: bool,
) -> Result<ConfigMaintenanceResult, String> {
    config.apply_import(
        &core,
        &preferences,
        &content,
        original_config,
        &selected_indices,
        include_ui_preferences,
    )
}

#[tauri::command(async)]
pub fn preview_config_relocation(
    config: State<'_, ConfigState>,
    index: usize,
    session_id: String,
) -> Result<ConfigRelocationPreview, String> {
    config.preview_relocation(index, &session_id)
}

#[tauri::command(async)]
pub fn relocate_config_entry(
    config: State<'_, ConfigState>,
    core: State<'_, SessionCore>,
    form: ConfigRelocationForm,
) -> Result<ConfigMaintenanceResult, String> {
    config.relocate(&core, form)
}

#[tauri::command(async)]
pub fn reload_config(
    config: State<'_, ConfigState>,
    core: State<'_, SessionCore>,
) -> Result<ConfigMaintenanceResult, String> {
    config.reload(&core)
}
