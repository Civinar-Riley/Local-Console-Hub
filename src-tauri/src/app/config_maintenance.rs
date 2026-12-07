//! Configuration maintenance state and operations, independent of Tauri.

use std::collections::{BTreeSet, HashSet};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use serde_yaml::Value;

use crate::config::{
    self, ConfigFileStatusDto, ConfigReportDto, RawConfigFile, RawSessionConfig, SessionConfigDto,
    SessionConfigErrorDto,
};
use crate::session::core::{ConfigReloadChange, SessionCore, SessionEntry};

use super::form::FormError;
use super::ui_preferences::{self, UiPreferences, UiPreferencesState};

const MAX_IMPORT_BYTES: usize = 4 * 1024 * 1024;
const EMPTY_CONFIG: &str = "sessions: []\n";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConfigImportKind {
    Add,
    Replace,
    Unchanged,
    Invalid,
    Conflict,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigImportEntry {
    pub index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub kind: ConfigImportKind,
    pub messages: Vec<String>,
    pub changed_fields: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<SessionConfigDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub incoming: Option<SessionConfigDto>,
    pub requires_confirmation: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigImportPreview {
    // Null means the file did not exist, rather than an empty existing file.
    pub original_config: Option<String>,
    pub entries: Vec<ConfigImportEntry>,
    pub errors: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ui_preferences: Option<UiPreferences>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigMaintenanceResult {
    pub report: ConfigReportDto,
    pub changes: Vec<ConfigReloadChange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preferences: Option<UiPreferences>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preferences_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigRelocationPreview {
    pub original_config: String,
    pub index: usize,
    pub session_id: String,
    pub name: String,
    pub cwd: String,
    pub command: String,
    pub session_type: String,
    pub initial_command: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConfigRelocationForm {
    pub original_config: String,
    pub index: usize,
    pub session_id: String,
    pub cwd: String,
    pub command: String,
    pub initial_command: Option<String>,
    pub command_confirmed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigImportFile {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigExportFile {
    pub path: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfigBackup {
    format_version: u32,
    config_yaml: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    ui_preferences: Option<UiPreferences>,
}

struct PreparedImport {
    preview: ConfigImportPreview,
    raw_entries: Vec<Option<RawSessionConfig>>,
}

/// The path is captured once at bootstrap. The report mutex also serializes
/// every configuration operation, including the existing form-based writers.
pub struct ConfigState {
    path: Option<PathBuf>,
    report: Mutex<ConfigReportDto>,
}

impl ConfigState {
    pub fn new(path: Option<PathBuf>, report: ConfigReportDto) -> Self {
        Self {
            path,
            report: Mutex::new(report),
        }
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn lock(&self) -> Result<MutexGuard<'_, ConfigReportDto>, String> {
        self.report
            .lock()
            .map_err(|_| "配置状态不可用，请重启应用。".to_owned())
    }

    pub fn report(&self) -> Result<ConfigReportDto, String> {
        Ok(self.lock()?.clone())
    }

    pub fn edit<T>(
        &self,
        core: &SessionCore,
        operation: impl FnOnce(Option<&Path>) -> Result<T, FormError>,
    ) -> Result<T, FormError> {
        let mut report = self
            .lock()
            .map_err(|message| FormError::new(None, message))?;
        let result = operation(self.path())?;
        *report = self.latest_report(core);
        Ok(result)
    }

    pub fn latest_report(&self, core: &SessionCore) -> ConfigReportDto {
        let mut report = match self.path() {
            Some(path) => match config::load_from_file(path) {
                Ok(loaded) => loaded.to_dto(),
                Err(error) => file_problem(
                    ConfigFileStatusDto::Unreadable,
                    format!(
                        "无法读取配置文件 `{}`：{error}。请检查文件后重新加载。",
                        path.display()
                    ),
                ),
            },
            None => file_problem(
                ConfigFileStatusDto::Unavailable,
                "无法确定配置文件位置；请检查系统应用数据目录后重启应用。".to_owned(),
            ),
        };
        self.attach_registry(&mut report, core);
        report
    }

    pub fn preview_import(
        &self,
        core: &SessionCore,
        content: &str,
    ) -> Result<ConfigImportPreview, String> {
        let _report = self.lock()?;
        Ok(prepare_import(content, self.read_text(), &core.entries()).preview)
    }

    pub fn apply_import(
        &self,
        core: &SessionCore,
        preferences: &UiPreferencesState,
        content: &str,
        original_config: Option<String>,
        selected_indices: &[usize],
        include_ui_preferences: bool,
    ) -> Result<ConfigMaintenanceResult, String> {
        let mut report = self.lock()?;
        let current = self.read_text()?;
        if current != original_config {
            return Err("当前配置文件已改变；请重新预览并确认后再导入。".to_owned());
        }
        let prepared = prepare_import(content, Ok(current.clone()), &core.entries());
        if !prepared.preview.errors.is_empty() {
            return Err(prepared.preview.errors.join("\n"));
        }
        if include_ui_preferences && prepared.preview.ui_preferences.is_none() {
            return Err("导入内容不包含界面偏好；请取消勾选或选择包含偏好的备份。".to_owned());
        }
        if selected_indices.is_empty() && !include_ui_preferences {
            return Err("请至少选择一个有效条目，或勾选导入界面偏好。".to_owned());
        }
        let mut selected = HashSet::new();
        for index in selected_indices {
            if !selected.insert(*index) {
                return Err(format!("第 {index} 项被重复选择；请重新预览。"));
            }
            let entry = index
                .checked_sub(1)
                .and_then(|offset| prepared.preview.entries.get(offset))
                .ok_or_else(|| format!("没有第 {index} 个导入条目；请重新预览。"))?;
            if matches!(
                entry.kind,
                ConfigImportKind::Invalid | ConfigImportKind::Conflict
            ) {
                return Err(format!(
                    "第 {index} 项不能导入：{}",
                    entry.messages.join("；")
                ));
            }
        }
        // File order determines merge order, regardless of checkbox click order.
        let mut entries = Vec::new();
        let mut selected_ids = Vec::new();
        for (entry, raw) in prepared.preview.entries.iter().zip(&prepared.raw_entries) {
            if !selected.contains(&entry.index) {
                continue;
            }
            let raw = raw.as_ref().ok_or("选中项无效；请重新预览。")?;
            selected_ids.push(raw.id.trim().to_owned());
            // Reimporting the same source must retain its original comments and
            // formatting, and lets a preferences-only retry keep the YAML intact.
            if entry.kind != ConfigImportKind::Unchanged {
                entries.push(raw.clone());
            }
        }
        if !entries.is_empty() {
            let path = self.required_path()?;
            let updated = config::merge_session_entries(current.as_deref().unwrap_or(""), &entries)
                .map_err(|error| error.message(path))?;
            let merged = config::inspect_document(&updated)?;
            for id in &selected_ids {
                if merged.ambiguous_ids.contains(id)
                    || !merged
                        .loaded
                        .sessions
                        .iter()
                        .any(|session| &session.id == id)
                {
                    let detail = merged
                        .loaded
                        .errors
                        .iter()
                        .filter(|error| error.session_id.as_ref() == Some(id))
                        .map(|error| error.message.as_str())
                        .collect::<Vec<_>>()
                        .join("；");
                    return Err(format!("合并后 `{id}` 仍不是有效的唯一条目，未写入配置。请修复当前文件后重新预览。{detail}"));
                }
            }
            config::replace_config_text(path, current, &updated)
                .map_err(|error| error.message(path))?;
        }
        let mut result = self.reload_locked(core, &mut report, false);
        if include_ui_preferences {
            match preferences.import_selected(
                prepared
                    .preview
                    .ui_preferences
                    .as_ref()
                    .ok_or("备份缺少界面偏好。")?,
                &selected_ids,
            ) {
                Ok(preferences) => result.preferences = Some(preferences),
                Err(error) => {
                    result.preferences_error = Some(format!(
                        "配置处理已完成，但界面偏好未保存：{}。修复后请重新预览并重试偏好导入。",
                        error.message
                    ));
                }
            }
        }
        Ok(result)
    }

    pub fn preview_relocation(
        &self,
        index: usize,
        session_id: &str,
    ) -> Result<ConfigRelocationPreview, String> {
        let _report = self.lock()?;
        let text = self
            .read_text()?
            .ok_or("配置文件不存在，请先恢复配置文件。")?;
        let raw = relocation_entry(&text, index, session_id)?;
        Ok(ConfigRelocationPreview {
            original_config: text,
            index,
            session_id: raw.id.trim().to_owned(),
            name: raw.name.trim().to_owned(),
            cwd: raw.cwd.clone().unwrap_or_default(),
            command: if raw.r#type == "terminal" {
                raw.shell
            } else {
                raw.command
            }
            .unwrap_or_default(),
            session_type: raw.r#type,
            initial_command: raw.initial_command,
        })
    }

    pub fn relocate(
        &self,
        core: &SessionCore,
        form: ConfigRelocationForm,
    ) -> Result<ConfigMaintenanceResult, String> {
        let mut report = self.lock()?;
        let current = self
            .read_text()?
            .ok_or("配置文件不存在，请重新打开目录修复。")?;
        if current != form.original_config {
            return Err("配置文件已改变；请关闭修复窗口，重新预览后再保存。".to_owned());
        }
        if !form.command_confirmed {
            return Err("请先检查并确认启动命令中的路径。".to_owned());
        }
        let mut raw = relocation_entry(&current, form.index, &form.session_id)?;
        raw.cwd = Some(form.cwd.trim().to_owned());
        if raw.r#type == "terminal" {
            raw.shell = Some(form.command.trim().to_owned());
            raw.initial_command = form
                .initial_command
                .map(|command| command.trim().to_owned())
                .filter(|command| !command.is_empty());
        } else {
            raw.command = Some(form.command.trim().to_owned());
        }
        let validated = config::validate_entry(form.index, &raw).map_err(|error| error.message)?;
        let path = self.required_path()?;
        config::update_saved_session(path, &form.session_id, &raw)
            .map_err(|error| error.message(path))?;
        // Only adopt the repaired entry. Unrelated disk edits and live sessions
        // keep the same reload boundary as before the repair.
        let changes = core.reload_configurations(vec![validated], &[form.session_id], &[], false);
        let latest = self.latest_report(core);
        *report = latest.clone();
        Ok(ConfigMaintenanceResult {
            report: latest,
            changes,
            preferences: None,
            preferences_error: None,
        })
    }

    pub fn reload(&self, core: &SessionCore) -> Result<ConfigMaintenanceResult, String> {
        let mut report = self.lock()?;
        Ok(self.reload_locked(core, &mut report, true))
    }

    fn reload_locked(
        &self,
        core: &SessionCore,
        report: &mut ConfigReportDto,
        allow_removals: bool,
    ) -> ConfigMaintenanceResult {
        let mut changes = Vec::new();
        let mut latest = match self.read_text() {
            Ok(Some(text)) => match config::inspect_document(&text) {
                Ok(document) => {
                    let latest = document.loaded.to_dto();
                    changes = core.reload_configurations(
                        document.loaded.sessions,
                        &document.declared_ids,
                        &document.ambiguous_ids,
                        allow_removals && document.can_remove_missing,
                    );
                    latest
                }
                Err(message) => {
                    let mut latest = config::load_from_str(&text).to_dto();
                    if latest.errors.is_empty() {
                        latest.errors = file_problem(ConfigFileStatusDto::Loaded, message).errors;
                    }
                    latest
                }
            },
            Ok(None) => file_problem(
                ConfigFileStatusDto::Missing,
                "配置文件不存在，当前会话已保留；恢复或导入配置后请再次重新加载。".to_owned(),
            ),
            Err(message) => file_problem(
                if self.path.is_some() {
                    ConfigFileStatusDto::Unreadable
                } else {
                    ConfigFileStatusDto::Unavailable
                },
                message,
            ),
        };
        self.attach_registry(&mut latest, core);
        *report = latest.clone();
        ConfigMaintenanceResult {
            report: latest,
            changes,
            preferences: None,
            preferences_error: None,
        }
    }

    pub fn export_content(
        &self,
        preferences: &UiPreferencesState,
        include_ui_preferences: bool,
    ) -> Result<String, String> {
        self.export_content_with_environment_values(preferences, include_ui_preferences, false)
    }

    pub fn export_content_with_environment_values(
        &self,
        preferences: &UiPreferencesState,
        include_ui_preferences: bool,
        include_environment_values: bool,
    ) -> Result<String, String> {
        let _report = self.lock()?;
        self.export_content_locked(
            preferences,
            include_ui_preferences,
            include_environment_values,
        )
    }

    fn export_content_locked(
        &self,
        preferences: &UiPreferencesState,
        include_ui_preferences: bool,
        include_environment_values: bool,
    ) -> Result<String, String> {
        let original = self.read_text()?.unwrap_or_else(|| EMPTY_CONFIG.to_owned());
        let config_yaml = export_config_yaml(&original, include_environment_values)?;
        if !include_ui_preferences {
            return Ok(config_yaml);
        }
        let ui_preferences = preferences.get().map_err(|error| error.message)?;
        serde_json::to_string_pretty(&ConfigBackup {
            format_version: 1,
            config_yaml,
            ui_preferences: Some(ui_preferences),
        })
        .map_err(|error| format!("无法编码配置备份：{error}"))
    }

    /// Export the configuration, optionally retaining literal environment
    /// values. The old method remains the compatibility path and omits them.
    pub fn export_to(
        &self,
        preferences: &UiPreferencesState,
        include_ui_preferences: bool,
        destination: Option<&Path>,
    ) -> Result<Option<ConfigExportFile>, String> {
        self.export_to_with_environment_values(
            preferences,
            include_ui_preferences,
            false,
            destination,
        )
    }

    pub fn export_to_with_environment_values(
        &self,
        preferences: &UiPreferencesState,
        include_ui_preferences: bool,
        include_environment_values: bool,
        destination: Option<&Path>,
    ) -> Result<Option<ConfigExportFile>, String> {
        let Some(destination) = destination else {
            return Ok(None);
        };
        let _report = self.lock()?;
        for protected in [self.path(), preferences.file_path()].into_iter().flatten() {
            if same_path(destination, protected)? {
                return Err(
                    "导出位置不能覆盖当前配置文件或界面偏好文件；请选择其他文件名。".to_owned(),
                );
            }
        }
        let contents = self.export_content_locked(
            preferences,
            include_ui_preferences,
            include_environment_values,
        )?;
        let original = read_optional(destination)?;
        config::replace_config_text(destination, original, &contents)
            .map_err(|error| error.message(destination))?;
        Ok(Some(ConfigExportFile {
            path: destination.to_string_lossy().into_owned(),
        }))
    }

    fn required_path(&self) -> Result<&Path, String> {
        self.path()
            .ok_or_else(|| "无法确定配置文件位置；请检查系统应用数据目录后重启应用。".to_owned())
    }

    fn read_text(&self) -> Result<Option<String>, String> {
        read_optional(self.required_path()?)
    }

    fn attach_registry(&self, report: &mut ConfigReportDto, core: &SessionCore) {
        report.config_path = self.path().map(|path| path.to_string_lossy().into_owned());
        report.sessions = core
            .entries()
            .iter()
            .map(SessionEntry::config_dto)
            .collect();
    }
}

fn relocation_entry(
    text: &str,
    index: usize,
    session_id: &str,
) -> Result<RawSessionConfig, String> {
    let document = config::inspect_document(text)?;
    if index == 0 || document.ambiguous_ids.iter().any(|id| id == session_id) {
        return Err("配置条目位置或 ID 不唯一，请先修复配置文件。".to_owned());
    }
    if !document.loaded.errors.iter().any(|error| {
        error.index == index
            && error.session_id.as_deref() == Some(session_id)
            && error.field.as_deref() == Some("cwd")
    }) {
        return Err("此条目已不是工作目录失效的问题，请重新加载配置诊断。".to_owned());
    }
    let root: RawConfigFile =
        serde_yaml::from_str(text).map_err(|error| format!("无法读取原配置：{error}"))?;
    let value = root
        .sessions
        .as_ref()
        .and_then(|entries| entries.get(index - 1))
        .ok_or("配置条目已不存在，请重新加载配置诊断。")?;
    let raw: RawSessionConfig = serde_yaml::from_value(value.clone())
        .map_err(|error| format!("此条目无法解析，请先修复配置：{error}"))?;
    if raw.id.trim() != session_id {
        return Err("配置条目已改变，请重新加载配置诊断。".to_owned());
    }
    let mut without_cwd = raw.clone();
    without_cwd.cwd = None;
    config::validate_entry(index, &without_cwd)
        .map_err(|error| format!("此条目还有其他配置问题，请先修复：{}", error.message))?;
    Ok(raw)
}

fn export_config_yaml(text: &str, include_environment_values: bool) -> Result<String, String> {
    if include_environment_values || text.trim().is_empty() {
        return Ok(text.to_owned());
    }

    // Work on the YAML value tree rather than validated session models: an
    // entry with another invalid field still must not leak its env values.
    let mut document: Value = serde_yaml::from_str(text)
        .map_err(|error| format!("无法安全移除导出中的环境变量：{error}"))?;
    let Some(sessions) = document
        .get_mut("sessions")
        .and_then(Value::as_sequence_mut)
    else {
        return Ok(text.to_owned());
    };
    let mut changed = false;
    for entry in sessions {
        if let Some(mapping) = entry.as_mapping_mut() {
            let env_key = Value::String("env".to_owned());
            changed |= mapping.remove(&env_key).is_some();
        }
    }
    if !changed {
        return Ok(text.to_owned());
    }
    serde_yaml::to_string(&document).map_err(|error| format!("无法移除导出中的环境变量：{error}"))
}

fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!(
            "无法读取文件 `{}`：{error}；未覆盖文件。",
            path.display()
        )),
    }
}

/// Read only the user-selected file, at most 4 MiB plus one byte to detect the
/// limit. Cancelling the picker never reaches the filesystem.
pub fn read_import(path: Option<&Path>) -> Result<Option<ConfigImportFile>, String> {
    let Some(path) = path else { return Ok(None) };
    let file = std::fs::File::open(path)
        .map_err(|error| format!("无法读取导入文件 `{}`：{error}", path.display()))?;
    let mut bytes = Vec::new();
    file.take(MAX_IMPORT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("无法读取导入文件 `{}`：{error}", path.display()))?;
    if bytes.len() > MAX_IMPORT_BYTES {
        return Err("导入文件不能超过 4 MiB。".to_owned());
    }
    let content = String::from_utf8(bytes)
        .map_err(|_| "导入文件不是 UTF-8 文本，请另存为 UTF-8 后重试。".to_owned())?;
    Ok(Some(ConfigImportFile {
        path: path.to_string_lossy().into_owned(),
        content,
    }))
}

fn same_path(left: &Path, right: &Path) -> Result<bool, String> {
    fn resolved(path: &Path) -> Result<PathBuf, String> {
        let absolute = if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()
                .map_err(|error| error.to_string())?
                .join(path)
        };
        let mut normalized = PathBuf::new();
        for component in absolute.components() {
            match component {
                std::path::Component::CurDir => {}
                std::path::Component::ParentDir => {
                    normalized.pop();
                }
                other => normalized.push(other.as_os_str()),
            }
        }
        match std::fs::canonicalize(&normalized) {
            Ok(path) => Ok(path),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if let (Some(parent), Some(name)) = (normalized.parent(), normalized.file_name()) {
                    Ok(resolved(parent)?.join(name))
                } else {
                    Ok(normalized)
                }
            }
            Err(error) => Err(format!("无法确认导出位置 `{}`：{error}", path.display())),
        }
    }
    let left = resolved(left)?;
    let right = resolved(right)?;
    #[cfg(windows)]
    {
        Ok(left
            .to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy()))
    }
    #[cfg(not(windows))]
    {
        Ok(left == right)
    }
}

fn decode_import(content: &str) -> Result<(String, Option<UiPreferences>), String> {
    if content.len() > MAX_IMPORT_BYTES {
        return Err("导入文件不能超过 4 MiB。".to_owned());
    }
    let value: Value = if content.trim().is_empty() {
        Value::Null
    } else {
        serde_yaml::from_str(content)
            .map_err(|error| format!("导入内容不是有效的 YAML 或 JSON：{error}"))?
    };
    let is_backup = ["formatVersion", "configYaml", "uiPreferences"]
        .iter()
        .any(|key| value.get(*key).is_some());
    if !is_backup {
        return Ok((content.to_owned(), None));
    }
    let backup: ConfigBackup =
        serde_json::from_str(content).map_err(|error| format!("配置备份包无效：{error}"))?;
    if backup.format_version != 1 {
        return Err("配置备份包的 formatVersion 必须为 1。".to_owned());
    }
    if let Some(preferences) = &backup.ui_preferences {
        ui_preferences::validate(preferences)?;
    }
    Ok((backup.config_yaml, backup.ui_preferences))
}

fn document_entries(text: &str) -> Result<Vec<Value>, String> {
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let root: Option<RawConfigFile> =
        serde_yaml::from_str(text).map_err(|error| format!("配置文档结构无效：{error}"))?;
    Ok(root.and_then(|root| root.sessions).unwrap_or_default())
}

fn entry_text<'a>(entry: &'a Value, key: &str) -> Option<&'a str> {
    entry
        .get(key)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn changed_fields(current: Option<&Value>, incoming: &Value) -> Vec<String> {
    let mut fields = BTreeSet::new();
    for value in current.into_iter().chain(std::iter::once(incoming)) {
        if let Some(mapping) = value.as_mapping() {
            fields.extend(mapping.keys().filter_map(Value::as_str));
        }
    }
    fields
        .into_iter()
        .filter(|field| current.and_then(|value| value.get(*field)) != incoming.get(*field))
        .map(|field| {
            match field {
                "type" => "sessionType",
                "close_impact" => "closeImpact",
                "initial_command" => "initialCommand",
                other => other,
            }
            .to_owned()
        })
        .collect()
}

/// Preparation has no writes or registry mutations. Keeping raw entries beside
/// the preview preserves invalid entry positions and explicit values like auto.
fn prepare_import(
    content: &str,
    target: Result<Option<String>, String>,
    registry: &[SessionEntry],
) -> PreparedImport {
    let (original_config, mut errors) = match target {
        Ok(text) => (text, Vec::new()),
        Err(message) => (None, vec![message]),
    };
    let target_text = original_config.as_deref().unwrap_or("");
    let target_document = match config::inspect_document(target_text) {
        Ok(document) => Some(document),
        Err(message) => {
            errors.push(format!(
                "当前配置文件无法解析，修复并重新预览后才能导入：{message}"
            ));
            None
        }
    };
    let target_entries = document_entries(target_text).unwrap_or_default();
    let mut prepared = PreparedImport {
        preview: ConfigImportPreview {
            original_config,
            entries: Vec::new(),
            errors,
            ui_preferences: None,
        },
        raw_entries: Vec::new(),
    };
    let (yaml, preferences) = match decode_import(content) {
        Ok(decoded) => decoded,
        Err(message) => {
            prepared.preview.errors.push(message);
            return prepared;
        }
    };
    prepared.preview.ui_preferences = preferences;
    let source = match config::inspect_document(&yaml) {
        Ok(document) => document,
        Err(message) => {
            prepared
                .preview
                .errors
                .push(format!("导入配置无法解析：{message}"));
            return prepared;
        }
    };
    let entries = match document_entries(&yaml) {
        Ok(entries) => entries,
        Err(message) => {
            prepared.preview.errors.push(message);
            return prepared;
        }
    };
    for (offset, value) in entries.iter().enumerate() {
        let index = offset + 1;
        let id = entry_text(value, "id");
        let name = entry_text(value, "name");
        let target_entry = target_entries
            .iter()
            .find(|entry| id.is_some() && entry_text(entry, "id") == id);
        let registered = registry
            .iter()
            .find(|entry| Some(entry.config.id.as_str()) == id);
        let current = target_document
            .as_ref()
            .and_then(|document| {
                document
                    .loaded
                    .sessions
                    .iter()
                    .find(|config| Some(config.id.as_str()) == id)
            })
            .map(SessionConfigDto::from)
            .or_else(|| registered.map(SessionEntry::config_dto));
        let mut messages = Vec::new();
        let raw = match serde_yaml::from_value::<RawSessionConfig>(value.clone()) {
            Ok(raw) => Some(raw),
            Err(error) => {
                messages.push(format!("第 {index} 项无效：{error}"));
                None
            }
        };
        let incoming = raw
            .as_ref()
            .and_then(|raw| match config::validate_entry(index, raw) {
                Ok(config) => Some(SessionConfigDto::from(&config)),
                Err(error) => {
                    messages.push(error.message);
                    None
                }
            });
        let source_duplicate =
            id.is_some_and(|id| source.ambiguous_ids.iter().any(|other| other == id));
        let target_duplicate = id.is_some_and(|id| {
            target_document
                .as_ref()
                .is_some_and(|document| document.ambiguous_ids.iter().any(|other| other == id))
        });
        let temporary = registered.is_some_and(|entry| entry.temporary);
        if source_duplicate {
            messages.push(
                "导入内容中此 ID 重复；请编辑内容，为每项使用唯一 ID 后重新预览。".to_owned(),
            );
        }
        if target_duplicate {
            messages.push("当前配置文件中此 ID 重复；请先修复当前文件。".to_owned());
        }
        if temporary {
            messages.push("此 ID 已被临时终端占用；请编辑导入内容中的 ID 后重新预览。".to_owned());
        }
        let kind = if source_duplicate || target_duplicate || temporary {
            ConfigImportKind::Conflict
        } else if incoming.is_none() {
            ConfigImportKind::Invalid
        } else if target_entry == Some(value) {
            ConfigImportKind::Unchanged
        } else if target_entry.is_some() || registered.is_some() {
            ConfigImportKind::Replace
        } else {
            ConfigImportKind::Add
        };
        let same_name = name.is_some_and(|name| {
            target_entries.iter().chain(entries.iter()).any(|entry| {
                entry_text(entry, "name") == Some(name) && entry_text(entry, "id") != id
            }) || registry
                .iter()
                .any(|entry| entry.config.name == name && Some(entry.config.id.as_str()) != id)
        });
        if same_name {
            messages.push("存在同名但 ID 不同的条目；确认这是另一个启动项后可以保存。".to_owned());
        }
        if kind == ConfigImportKind::Replace {
            messages.push("将覆盖同 ID 的启动配置，请确认字段差异。".to_owned());
        }
        prepared.preview.entries.push(ConfigImportEntry {
            index,
            id: id.map(str::to_owned),
            name: name.map(str::to_owned),
            kind,
            messages,
            changed_fields: changed_fields(target_entry, value),
            current,
            incoming,
            requires_confirmation: kind == ConfigImportKind::Replace || same_name,
        });
        prepared.raw_entries.push(raw);
    }
    prepared
}

fn file_problem(file_status: ConfigFileStatusDto, message: String) -> ConfigReportDto {
    ConfigReportDto {
        file_status,
        config_path: None,
        sessions: Vec::new(),
        errors: vec![SessionConfigErrorDto {
            index: 0,
            session_id: None,
            field: Some("configPath".to_owned()),
            message,
        }],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::ui_preferences::{
        HighlightEmphasis, HighlightRule, HighlightSessionOverrides, WorkspaceLayout,
    };
    use crate::config::AppPaths;
    use std::collections::BTreeMap;
    use std::fs;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture {
        root: PathBuf,
        paths: AppPaths,
        core: SessionCore,
        state: ConfigState,
        preferences: UiPreferencesState,
    }

    impl Fixture {
        fn new(text: Option<&str>) -> Self {
            static SEQUENCE: AtomicU32 = AtomicU32::new(0);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "lch-maintenance-{}-{nanos}-{}",
                std::process::id(),
                SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&root).unwrap();
            let paths = AppPaths::new(&root.join("roaming"), &root.join("local"));
            if let Some(text) = text {
                fs::create_dir_all(paths.config_file.parent().unwrap()).unwrap();
                fs::write(&paths.config_file, text).unwrap();
            }
            let core = SessionCore::without_listener();
            let report = crate::app::register_configured(&core, Some(&paths.config_file));
            let state = ConfigState::new(Some(paths.config_file.clone()), report);
            let preferences = UiPreferencesState::new(Some(&paths));
            Self {
                root,
                paths,
                core,
                state,
                preferences,
            }
        }

        fn text(&self) -> String {
            fs::read_to_string(&self.paths.config_file).unwrap()
        }

        fn preview(&self, text: &str) -> ConfigImportPreview {
            self.state.preview_import(&self.core, text).unwrap()
        }

        fn apply(
            &self,
            text: &str,
            selected: &[usize],
            preferences: bool,
        ) -> Result<ConfigMaintenanceResult, String> {
            self.state.apply_import(
                &self.core,
                &self.preferences,
                text,
                self.preview(text).original_config,
                selected,
                preferences,
            )
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn relocation_fixture() -> (Fixture, ConfigRelocationPreview) {
        let fixture = Fixture::new(Some(&document(&[("other", "Other")])));
        let missing = fixture
            .root
            .join("moved-away")
            .to_string_lossy()
            .replace('\\', "/");
        let text = format!(
            "sessions:\n  - id: moved\n    name: Moved\n    type: service\n    command: node old.js\n    cwd: '{missing}'\n\n  # keep this application unchanged\n{}",
            terminal("other", "Other")
        );
        fs::write(&fixture.paths.config_file, text).unwrap();
        let preview = fixture.state.preview_relocation(1, "moved").unwrap();
        (fixture, preview)
    }

    fn relocation_form(
        fixture: &Fixture,
        preview: &ConfigRelocationPreview,
    ) -> ConfigRelocationForm {
        ConfigRelocationForm {
            original_config: preview.original_config.clone(),
            index: preview.index,
            session_id: preview.session_id.clone(),
            cwd: fixture.root.to_string_lossy().into_owned(),
            command: "node new.js".to_owned(),
            initial_command: None,
            command_confirmed: true,
        }
    }

    #[test]
    fn relocation_repairs_invalid_entry_with_same_id_and_keeps_unrelated_text() {
        let (fixture, preview) = relocation_fixture();
        let result = fixture
            .state
            .relocate(&fixture.core, relocation_form(&fixture, &preview))
            .unwrap();
        let repaired = result
            .report
            .sessions
            .iter()
            .find(|session| session.id == "moved")
            .unwrap();
        assert_eq!(repaired.command.as_deref(), Some("node new.js"));
        assert_eq!(
            repaired.cwd.as_deref(),
            Some(fixture.root.to_string_lossy().as_ref())
        );
        assert_eq!(result.changes.len(), 1);
        assert_eq!(result.changes[0].session_id, "moved");
        assert!(result.report.errors.is_empty());
        assert!(fixture.text().contains(&format!(
            "  # keep this application unchanged\n{}",
            terminal("other", "Other")
        )));
        assert!(fixture
            .core
            .entries()
            .iter()
            .any(|entry| entry.config_dto().id == "other"));
    }

    #[test]
    fn relocation_rejects_stale_preview_without_reverting_external_edit() {
        let (fixture, preview) = relocation_fixture();
        let changed = format!("{}# edited after preview\n", fixture.text());
        fs::write(&fixture.paths.config_file, &changed).unwrap();
        let error = fixture
            .state
            .relocate(&fixture.core, relocation_form(&fixture, &preview))
            .unwrap_err();
        assert!(error.contains("已改变"));
        assert_eq!(fixture.text(), changed);
        assert!(!fixture
            .core
            .entries()
            .iter()
            .any(|entry| entry.config_dto().id == "moved"));
    }

    #[test]
    fn relocation_requires_command_confirmation_and_existing_destination() {
        let (fixture, preview) = relocation_fixture();
        let original = fixture.text();
        let mut form = relocation_form(&fixture, &preview);
        form.command_confirmed = false;
        assert!(fixture
            .state
            .relocate(&fixture.core, form)
            .unwrap_err()
            .contains("确认"));
        let mut form = relocation_form(&fixture, &preview);
        form.cwd = fixture
            .root
            .join("still-missing")
            .to_string_lossy()
            .into_owned();
        assert!(fixture
            .state
            .relocate(&fixture.core, form)
            .unwrap_err()
            .contains("does not exist"));
        assert_eq!(fixture.text(), original);
    }

    #[test]
    fn relocation_rejects_duplicate_ids_wrong_position_and_other_invalid_fields() {
        let (fixture, _) = relocation_fixture();
        assert!(fixture.state.preview_relocation(2, "moved").is_err());
        assert!(fixture.state.preview_relocation(0, "moved").is_err());
        let original = fixture.text();
        fs::write(
            &fixture.paths.config_file,
            original.replace("node old.js", ""),
        )
        .unwrap();
        assert!(fixture
            .state
            .preview_relocation(1, "moved")
            .unwrap_err()
            .contains("其他配置问题"));
        fs::write(
            &fixture.paths.config_file,
            format!("{original}{}", terminal("moved", "Duplicate")),
        )
        .unwrap();
        assert!(fixture
            .state
            .preview_relocation(1, "moved")
            .unwrap_err()
            .contains("不唯一"));
    }

    fn terminal(id: &str, name: &str) -> String {
        format!("  - id: {id}\n    name: {name}\n    type: terminal\n    shell: powershell\n")
    }

    fn document(entries: &[(&str, &str)]) -> String {
        format!(
            "sessions:\n{}",
            entries
                .iter()
                .map(|(id, name)| terminal(id, name))
                .collect::<String>()
        )
    }

    fn overrides(text: &str) -> HighlightSessionOverrides {
        HighlightSessionOverrides {
            disabled_global_rule_ids: vec!["builtin-error".to_owned()],
            rules: vec![HighlightRule {
                id: "custom".to_owned(),
                text: text.to_owned(),
                enabled: true,
                case_sensitive: false,
                emphasis: HighlightEmphasis::Line,
            }],
        }
    }

    fn backup(yaml: &str, preferences: UiPreferences) -> String {
        serde_json::to_string(&ConfigBackup {
            format_version: 1,
            config_yaml: yaml.to_owned(),
            ui_preferences: Some(preferences),
        })
        .unwrap()
    }

    fn workspace_layout(
        session_order: &[&str],
        collapsed_group_ids: &[&str],
        selected_session_id: Option<&str>,
        last_launch_session_ids: &[&str],
    ) -> WorkspaceLayout {
        WorkspaceLayout {
            session_order: session_order.iter().map(|id| (*id).to_owned()).collect(),
            collapsed_group_ids: collapsed_group_ids
                .iter()
                .map(|id| (*id).to_owned())
                .collect(),
            selected_session_id: selected_session_id.map(str::to_owned),
            last_launch_session_ids: last_launch_session_ids
                .iter()
                .map(|id| (*id).to_owned())
                .collect(),
        }
    }

    fn assert_sessions_stopped(fixture: &Fixture, ids: &[&str]) {
        for id in ids {
            assert_eq!(
                fixture.core.snapshot(id).unwrap().status,
                crate::session::state::SessionStatus::Stopped
            );
        }
    }

    #[test]
    fn preview_keeps_invalid_positions_and_marks_same_names_and_all_duplicate_ids() {
        let original = document(&[("kept", "Same")]);
        let fixture = Fixture::new(Some(&original));
        let source = format!(
            "{}{}{}{}  - 17\n",
            document(&[("new", "Same")]),
            terminal("dup", "Duplicate"),
            terminal("dup", "Broken").replace("type: terminal", "type: unknown"),
            terminal("kept", "Renamed"),
        );
        let preview = fixture.preview(&source);
        assert!(preview.errors.is_empty());
        assert_eq!(
            preview
                .entries
                .iter()
                .map(|entry| entry.index)
                .collect::<Vec<_>>(),
            vec![1, 2, 3, 4, 5]
        );
        assert_eq!(
            preview
                .entries
                .iter()
                .map(|entry| entry.kind)
                .collect::<Vec<_>>(),
            vec![
                ConfigImportKind::Add,
                ConfigImportKind::Conflict,
                ConfigImportKind::Conflict,
                ConfigImportKind::Replace,
                ConfigImportKind::Invalid,
            ]
        );
        assert!(preview.entries[0].requires_confirmation);
        assert!(preview.entries[3].requires_confirmation);
        assert_eq!(preview.entries[3].changed_fields, vec!["name"]);
        assert_eq!(preview.entries[3].current.as_ref().unwrap().name, "Same");
        assert_eq!(
            preview.entries[3].incoming.as_ref().unwrap().name,
            "Renamed"
        );
        assert!(!preview.entries[2].messages.is_empty());
        assert!(preview.entries[4].id.is_none());
        assert_eq!(fixture.text(), original);
        assert_eq!(fixture.core.entries().len(), 1);
        assert!(!fixture.paths.ui_preferences_file.exists());
    }

    #[test]
    fn target_duplicates_and_temporary_ids_are_conflicts() {
        let target = document(&[("dup", "One"), ("dup", "Two")]);
        let config = config::load_from_str(&document(&[("temp", "Temporary")]))
            .sessions
            .remove(0);
        let registry = vec![SessionEntry {
            config,
            temporary: true,
        }];
        let prepared = prepare_import(
            &document(&[
                ("dup", "Replacement"),
                ("temp", "Clash"),
                ("fresh", "Fresh"),
            ]),
            Ok(Some(target)),
            &registry,
        );
        assert_eq!(prepared.preview.entries[0].kind, ConfigImportKind::Conflict);
        assert_eq!(prepared.preview.entries[1].kind, ConfigImportKind::Conflict);
        assert!(
            prepared.preview.entries[1]
                .current
                .as_ref()
                .unwrap()
                .temporary
        );
        assert_eq!(prepared.preview.entries[2].kind, ConfigImportKind::Add);
    }

    #[test]
    fn selective_import_preserves_unselected_entries_and_reports_latest_registry() {
        let original = format!(
            "# retain this comment\n{}  - id: invalid\n    unknown: keep\n",
            document(&[("kept", "Keep")])
        );
        let fixture = Fixture::new(Some(&original));
        let incoming = format!(
            "sessions:\n  - id: bad\n    type: nope\n{}{}",
            terminal("new", "Keep"),
            terminal("skip", "Skip")
        );
        let before = fixture.text();
        assert!(fixture.apply(&incoming, &[2, 1], false).is_err());
        assert!(fixture.apply(&incoming, &[0], false).is_err());
        assert!(fixture.apply(&incoming, &[4], false).is_err());
        assert!(fixture.apply(&incoming, &[2, 2], false).is_err());
        assert_eq!(fixture.text(), before);
        let result = fixture.apply(&incoming, &[2], false).unwrap();
        assert!(fixture.text().starts_with(&original));
        assert_eq!(
            config::session_ids(&fixture.text()),
            vec!["kept", "invalid", "new"]
        );
        assert!(fixture.core.session_entry("new").is_some());
        assert!(fixture.core.session_entry("skip").is_none());
        assert_eq!(result.report.sessions.len(), 2);
        assert_eq!(result.report.errors.len(), 1);
        assert_eq!(fixture.state.report().unwrap(), result.report);
    }

    #[test]
    fn merge_preserving_unknown_target_fields_cannot_claim_a_valid_import() {
        let original = "sessions:\n  - id: fix\n    name: Old\n    type: terminal\n    shell: powershell\n    future_option: keep\n";
        let fixture = Fixture::new(Some(original));
        let incoming = document(&[("fix", "Fixed")]);
        assert_eq!(
            fixture.preview(&incoming).entries[0].kind,
            ConfigImportKind::Replace
        );
        assert!(fixture.apply(&incoming, &[1], false).is_err());
        assert_eq!(fixture.text(), original);
        assert!(fixture.core.entries().is_empty());
    }

    #[test]
    fn bad_working_directory_can_be_corrected_in_content_then_previewed_again() {
        let fixture = Fixture::new(Some(EMPTY_CONFIG));
        let missing = fixture
            .root
            .join("missing")
            .to_string_lossy()
            .replace('\\', "/");
        let existing = fixture.root.to_string_lossy().replace('\\', "/");
        let source = format!("{}    cwd: '{missing}'\n", document(&[("fixed", "Fixed")]));
        let preview = fixture.preview(&source);
        assert_eq!(preview.entries[0].kind, ConfigImportKind::Invalid);
        assert!(preview.entries[0]
            .messages
            .iter()
            .any(|message| message.contains(&missing)));
        assert!(fixture.apply(&source, &[1], false).is_err());
        let corrected = source.replace(&missing, &existing);
        assert_eq!(
            fixture.preview(&corrected).entries[0].kind,
            ConfigImportKind::Add
        );
        fixture.apply(&corrected, &[1], false).unwrap();
        assert_eq!(
            fixture.core.session_entry("fixed").unwrap().config.cwd,
            Some(fixture.root.clone())
        );
    }

    #[test]
    fn changed_file_and_missing_versus_empty_previews_are_refused_without_writes() {
        let fixture = Fixture::new(None);
        let incoming = document(&[("new", "New")]);
        let preview = fixture.preview(&incoming);
        assert!(preview.original_config.is_none());
        fs::create_dir_all(fixture.paths.config_file.parent().unwrap()).unwrap();
        fs::write(&fixture.paths.config_file, "").unwrap();
        assert!(fixture
            .state
            .apply_import(
                &fixture.core,
                &fixture.preferences,
                &incoming,
                preview.original_config,
                &[1],
                false
            )
            .unwrap_err()
            .contains("已改变"));
        let preview = fixture.preview(&incoming);
        fs::write(
            &fixture.paths.config_file,
            "# external edit\nsessions: []\n",
        )
        .unwrap();
        let current = fixture.text();
        assert!(fixture
            .state
            .apply_import(
                &fixture.core,
                &fixture.preferences,
                &incoming,
                preview.original_config,
                &[1],
                false
            )
            .is_err());
        assert_eq!(fixture.text(), current);
        assert!(fixture.core.entries().is_empty());
    }

    #[test]
    fn unreadable_or_unparseable_target_blocks_import_without_losing_original() {
        let fixture = Fixture::new(Some("sessions: [\n"));
        let incoming = document(&[("new", "New")]);
        let preview = fixture.preview(&incoming);
        assert_eq!(preview.original_config.as_deref(), Some("sessions: [\n"));
        assert!(!preview.errors.is_empty());
        assert!(fixture.apply(&incoming, &[1], false).is_err());
        assert_eq!(fixture.text(), "sessions: [\n");
        fs::write(&fixture.paths.config_file, [0xff, 0xfe]).unwrap();
        assert!(!fixture.preview(&incoming).errors.is_empty());
        assert!(fixture.apply(&incoming, &[1], false).is_err());
        assert_eq!(
            fs::read(&fixture.paths.config_file).unwrap(),
            vec![0xff, 0xfe]
        );
    }

    #[test]
    fn environment_values_are_removed_from_yaml_and_backup_but_can_be_included_explicitly() {
        let original = "sessions:\n  - id: app\n    name: App\n    type: service\n    command: run\n    env:\n      TOKEN: valid-secret\n  - id: invalid\n    name: Broken\n    type: unknown\n    env: {TOKEN: invalid-secret, BAD_VALUE: 42}\n  - id: bad-env\n    name: Bad env shape\n    type: service\n    command: run\n    env: invalid-secret-value\n";
        let fixture = Fixture::new(Some(original));

        let yaml = fixture
            .state
            .export_content_with_environment_values(&fixture.preferences, false, false)
            .unwrap();
        assert!(!yaml.contains("valid-secret"));
        assert!(!yaml.contains("invalid-secret"));
        assert!(!yaml.contains("invalid-secret-value"));
        let yaml_value: Value = serde_yaml::from_str(&yaml).unwrap();
        for entry in yaml_value["sessions"].as_sequence().unwrap() {
            assert!(entry.get("env").is_none(), "{entry:?}");
        }
        assert!(
            yaml.contains("type: unknown"),
            "invalid source entries remain exportable"
        );

        let backup = fixture
            .state
            .export_content_with_environment_values(&fixture.preferences, true, false)
            .unwrap();
        let backup_value: serde_json::Value = serde_json::from_str(&backup).unwrap();
        assert!(!backup_value["configYaml"]
            .as_str()
            .unwrap()
            .contains("secret"));

        let yaml_file = fixture.root.join("redacted.yaml");
        fixture
            .state
            .export_to(&fixture.preferences, false, Some(&yaml_file))
            .unwrap();
        assert!(!fs::read_to_string(&yaml_file).unwrap().contains("secret"));

        let explicit = fixture
            .state
            .export_content_with_environment_values(&fixture.preferences, true, true)
            .unwrap();
        let explicit_value: serde_json::Value = serde_json::from_str(&explicit).unwrap();
        assert_eq!(explicit_value["configYaml"], original);
        let explicit_file = fixture.root.join("include-env.yaml");
        fixture
            .state
            .export_to_with_environment_values(
                &fixture.preferences,
                false,
                true,
                Some(&explicit_file),
            )
            .unwrap();
        assert_eq!(fs::read_to_string(explicit_file).unwrap(), original);
    }

    #[test]
    fn import_preview_reports_env_as_a_changed_field() {
        let current = "sessions:\n  - id: app\n    name: App\n    type: service\n    command: run\n    env: {MODE: old}\n";
        let incoming = "sessions:\n  - id: app\n    name: App\n    type: service\n    command: run\n    env: {MODE: new}\n";
        let current_entry = document_entries(current).unwrap().remove(0);
        let incoming_entry = document_entries(incoming).unwrap().remove(0);
        assert_eq!(
            changed_fields(Some(&current_entry), &incoming_entry),
            vec!["env"]
        );
    }

    #[test]
    fn raw_export_and_import_round_trip_comments_auto_and_invalid_entries() {
        let original = format!("# custom format\n{}    logging:\n      mode: auto # keep policy\n  - id: broken\n    type: mystery\n", document(&[("kept", "Keep")]));
        let fixture = Fixture::new(Some(&original));
        let destination = fixture.root.join("copy.yaml");
        fixture
            .state
            .export_to(&fixture.preferences, false, Some(&destination))
            .unwrap();
        assert_eq!(fs::read_to_string(&destination).unwrap(), original);
        let payload = fixture
            .state
            .export_content(&fixture.preferences, true)
            .unwrap();
        let envelope: serde_json::Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(envelope["formatVersion"], 1);
        assert_eq!(envelope["configYaml"], original);
        assert!(envelope.get("uiPreferences").is_some());
        assert!(envelope.get("config_yaml").is_none());
        let preview = fixture.preview(&payload);
        assert_eq!(preview.entries[0].kind, ConfigImportKind::Unchanged);
        assert_eq!(preview.entries[1].kind, ConfigImportKind::Invalid);
        fixture.apply(&payload, &[1], false).unwrap();
        assert_eq!(fixture.text(), original);
    }

    #[test]
    fn cancelled_pickers_and_empty_exports_have_no_source_side_effects() {
        let fixture = Fixture::new(None);
        assert!(read_import(None).unwrap().is_none());
        assert!(fixture
            .state
            .export_to(&fixture.preferences, true, None)
            .unwrap()
            .is_none());
        assert!(!fixture.paths.config_file.exists());
        assert!(!fixture.paths.ui_preferences_file.exists());
        let target = fixture.root.join("empty.yaml");
        fixture
            .state
            .export_to(&fixture.preferences, false, Some(&target))
            .unwrap();
        assert_eq!(fs::read_to_string(target).unwrap(), EMPTY_CONFIG);
        assert!(!fixture.paths.config_file.exists());
    }

    #[test]
    fn export_refuses_current_documents_and_preserves_destination_on_read_failure() {
        let fixture = Fixture::new(Some(EMPTY_CONFIG));
        for target in [
            &fixture.paths.config_file,
            &fixture.paths.ui_preferences_file,
        ] {
            assert!(fixture
                .state
                .export_to(&fixture.preferences, false, Some(target))
                .is_err());
        }
        let alias = fixture
            .paths
            .config_file
            .parent()
            .unwrap()
            .join(".")
            .join("config.yaml");
        assert!(fixture
            .state
            .export_to(&fixture.preferences, false, Some(&alias))
            .is_err());
        let target = fixture.root.join("backup.json");
        fs::write(&target, "old backup").unwrap();
        fs::create_dir_all(fixture.paths.ui_preferences_file.parent().unwrap()).unwrap();
        fs::write(&fixture.paths.ui_preferences_file, "{bad JSON").unwrap();
        assert!(fixture
            .state
            .export_to(&fixture.preferences, true, Some(&target))
            .is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "old backup");
        assert_eq!(fixture.text(), EMPTY_CONFIG);
        fs::write(&fixture.paths.config_file, [0xff]).unwrap();
        assert!(fixture
            .state
            .export_to(&fixture.preferences, false, Some(&target))
            .is_err());
        assert_eq!(fs::read_to_string(target).unwrap(), "old backup");
    }

    #[test]
    fn selected_file_read_is_bounded_and_requires_utf8() {
        let fixture = Fixture::new(None);
        let path = fixture.root.join("import.yaml");
        fs::write(&path, [0xff]).unwrap();
        assert!(read_import(Some(&path)).unwrap_err().contains("UTF-8"));
        fs::write(&path, vec![b' '; MAX_IMPORT_BYTES + 1]).unwrap();
        assert!(read_import(Some(&path)).unwrap_err().contains("4 MiB"));
        fs::write(&path, EMPTY_CONFIG).unwrap();
        assert_eq!(
            read_import(Some(&path)).unwrap().unwrap().content,
            EMPTY_CONFIG
        );
    }

    #[test]
    fn exported_layout_round_trips_and_legacy_backup_preserves_local_layout() {
        let original = document(&[("keep", "Keep"), ("other", "Other")]);
        let fixture = Fixture::new(Some(&original));
        let local_layout = workspace_layout(
            &["keep", "other"],
            &["local:collapsed"],
            Some("keep"),
            &["other"],
        );
        let local = UiPreferences {
            layout: Some(local_layout.clone()),
            ..UiPreferences::default()
        };
        fixture.preferences.save(local.clone()).unwrap();

        let exported = fixture
            .state
            .export_content(&fixture.preferences, true)
            .unwrap();
        let value: serde_json::Value = serde_json::from_str(&exported).unwrap();
        assert_eq!(
            value["uiPreferences"]["layout"]["sessionOrder"],
            serde_json::json!(["keep", "other"])
        );
        assert_eq!(decode_import(&exported).unwrap().1.unwrap(), local);

        let old_backup = backup(&document(&[("keep", "Keep")]), UiPreferences::default());
        let result = fixture.apply(&old_backup, &[1], true).unwrap();
        assert_eq!(result.preferences.unwrap().layout, Some(local_layout));
        assert_sessions_stopped(&fixture, &["keep", "other"]);
        assert_eq!(fixture.text(), original);
    }

    #[test]
    fn selected_layout_order_moves_selected_ids_ahead_and_keeps_local_runtime_fields() {
        let original = document(&[("keep", "Keep"), ("a", "A"), ("b", "B"), ("tail", "Tail")]);
        let fixture = Fixture::new(Some(&original));
        let local_layout = workspace_layout(
            &["keep", "b", "tail", "a"],
            &["local:collapsed"],
            Some("keep"),
            &["tail"],
        );
        fixture
            .preferences
            .save(UiPreferences {
                layout: Some(local_layout.clone()),
                ..UiPreferences::default()
            })
            .unwrap();
        let incoming_layout = workspace_layout(
            &["b", "skip", "a", "unselected"],
            &["incoming:collapsed"],
            Some("a"),
            &["a", "b"],
        );
        let incoming = UiPreferences {
            layout: Some(incoming_layout),
            ..UiPreferences::default()
        };
        let payload = backup(
            &document(&[("b", "B"), ("skip", "Skip"), ("a", "A")]),
            incoming,
        );

        let result = fixture.apply(&payload, &[1, 3], true).unwrap();
        let saved = result.preferences.unwrap();
        assert_eq!(
            saved.layout,
            Some(workspace_layout(
                &["b", "a", "keep", "tail"],
                &["local:collapsed"],
                Some("keep"),
                &["tail"],
            ))
        );
        assert_sessions_stopped(&fixture, &["keep", "a", "b", "tail"]);
        assert_eq!(fixture.text(), original);
    }

    #[test]
    fn unmatched_incoming_order_preserves_layout_and_missing_local_layout_starts_empty() {
        let fixture = Fixture::new(Some(EMPTY_CONFIG));
        let local_layout = workspace_layout(
            &["local-only"],
            &["local:group"],
            Some("local-only"),
            &["local-only"],
        );
        fixture
            .preferences
            .save(UiPreferences {
                layout: Some(local_layout.clone()),
                ..UiPreferences::default()
            })
            .unwrap();
        let payload = backup(
            &document(&[("new", "New")]),
            UiPreferences {
                layout: Some(workspace_layout(
                    &["not-selected"],
                    &["incoming:group"],
                    Some("not-selected"),
                    &["not-selected"],
                )),
                ..UiPreferences::default()
            },
        );
        let result = fixture.apply(&payload, &[1], true).unwrap();
        assert_eq!(result.preferences.unwrap().layout, Some(local_layout));
        assert_sessions_stopped(&fixture, &["new"]);

        let fixture = Fixture::new(Some(EMPTY_CONFIG));
        let payload = backup(
            &document(&[("first", "First"), ("second", "Second")]),
            UiPreferences {
                layout: Some(workspace_layout(
                    &["second", "first"],
                    &[],
                    Some("first"),
                    &["second"],
                )),
                ..UiPreferences::default()
            },
        );
        let result = fixture.apply(&payload, &[1, 2], true).unwrap();
        assert_eq!(
            result.preferences.unwrap().layout,
            Some(workspace_layout(
                &["second", "first"],
                &["port:external"],
                None,
                &[],
            ))
        );
        assert_sessions_stopped(&fixture, &["first", "second"]);
    }

    #[test]
    fn preferences_import_replaces_global_rules_but_only_selected_session_overrides() {
        let fixture = Fixture::new(Some(&document(&[("keep", "Keep"), ("remove", "Remove")])));
        let original = UiPreferences {
            sessions: BTreeMap::from([
                ("keep".to_owned(), overrides("keep")),
                ("remove".to_owned(), overrides("remove")),
                ("new".to_owned(), overrides("old new")),
            ]),
            ..UiPreferences::default()
        };
        fixture.preferences.save(original.clone()).unwrap();
        let incoming = UiPreferences {
            schema_version: 1,
            rules: Vec::new(),
            groups: None,
            scene_run_readiness: None,
            layout: None,
            sessions: BTreeMap::from([
                ("new".to_owned(), overrides("incoming")),
                ("unselected".to_owned(), overrides("skip")),
            ]),
        };
        let payload = backup(
            &document(&[("remove", "Remove"), ("new", "New"), ("unselected", "Skip")]),
            incoming.clone(),
        );
        let result = fixture.apply(&payload, &[1, 2], true).unwrap();
        let saved = result.preferences.unwrap();
        assert!(result.preferences_error.is_none());
        assert!(saved.rules.is_empty());
        assert_eq!(saved.sessions.get("keep"), original.sessions.get("keep"));
        assert_eq!(saved.sessions.get("new"), incoming.sessions.get("new"));
        assert!(!saved.sessions.contains_key("remove"));
        assert!(!saved.sessions.contains_key("unselected"));
        assert_eq!(fixture.preferences.get().unwrap(), saved);
    }

    #[test]
    fn preferences_only_import_and_partial_failure_retry_report_actual_outcome() {
        let fixture = Fixture::new(Some(EMPTY_CONFIG));
        let incoming = UiPreferences {
            rules: Vec::new(),
            ..UiPreferences::default()
        };
        let payload = backup(&document(&[("new", "New")]), incoming.clone());
        assert!(fixture.apply(&payload, &[], false).is_err());
        assert!(fixture.apply(EMPTY_CONFIG, &[], true).is_err());
        fs::create_dir_all(fixture.paths.ui_preferences_file.parent().unwrap()).unwrap();
        fs::write(&fixture.paths.ui_preferences_file, "{broken").unwrap();
        let result = fixture.apply(&payload, &[1], true).unwrap();
        assert!(fixture.core.session_entry("new").is_some());
        assert!(result.preferences.is_none());
        assert!(result.preferences_error.is_some());
        assert_eq!(
            fs::read_to_string(&fixture.paths.ui_preferences_file).unwrap(),
            "{broken"
        );
        let config_after = fixture.text();
        let retry = fixture.apply(&payload, &[1], true).unwrap();
        assert!(retry.preferences_error.is_some());
        assert!(retry.preferences.is_none());
        assert_eq!(fixture.text(), config_after);
        fs::write(
            &fixture.paths.ui_preferences_file,
            serde_json::to_string(&UiPreferences::default()).unwrap(),
        )
        .unwrap();
        let retry = fixture.apply(&payload, &[], true).unwrap();
        assert_eq!(retry.preferences, Some(incoming));
        assert!(retry.preferences_error.is_none());
        assert_eq!(fixture.text(), config_after);
    }

    #[test]
    fn invalid_backup_preferences_and_versions_block_all_writes() {
        let fixture = Fixture::new(Some(EMPTY_CONFIG));
        let yaml = document(&[("new", "New")]);
        let mut preferences = UiPreferences::default();
        preferences.rules[0].text = " ".to_owned();
        let invalid = backup(&yaml, preferences);
        assert!(!fixture.preview(&invalid).errors.is_empty());
        assert!(fixture.apply(&invalid, &[1], false).is_err());
        let unsupported = backup(&yaml, UiPreferences::default())
            .replace("\"formatVersion\":1", "\"formatVersion\":2");
        assert!(!fixture.preview(&unsupported).errors.is_empty());
        assert_eq!(fixture.text(), EMPTY_CONFIG);
        assert!(fixture.core.entries().is_empty());
    }

    #[test]
    fn reload_keeps_registry_on_file_failures_and_only_removes_known_missing_ids() {
        let fixture = Fixture::new(Some(&document(&[("keep", "Keep")])));
        fs::remove_file(&fixture.paths.config_file).unwrap();
        let missing = fixture.state.reload(&fixture.core).unwrap();
        assert_eq!(missing.report.file_status, ConfigFileStatusDto::Missing);
        assert!(!missing.report.errors.is_empty());
        assert!(fixture.core.session_entry("keep").is_some());
        for bytes in [b"sessions: [".to_vec(), vec![0xff]] {
            fs::write(&fixture.paths.config_file, bytes).unwrap();
            let failed = fixture.state.reload(&fixture.core).unwrap();
            assert!(!failed.report.errors.is_empty());
            assert!(failed.changes.is_empty());
            assert!(fixture.core.session_entry("keep").is_some());
            assert_eq!(fixture.state.report().unwrap(), failed.report);
        }
        fs::write(
            &fixture.paths.config_file,
            format!(
                "sessions:\n  - name: missing-id\n{}",
                terminal("new", "New")
            ),
        )
        .unwrap();
        let partial = fixture.state.reload(&fixture.core).unwrap();
        assert!(fixture.core.session_entry("keep").is_some());
        assert!(fixture.core.session_entry("new").is_some());
        assert_eq!(partial.report.errors.len(), 1);
        fs::write(&fixture.paths.config_file, document(&[("new", "New")])).unwrap();
        fixture.state.reload(&fixture.core).unwrap();
        assert!(fixture.core.session_entry("keep").is_none());
        assert!(fixture.core.session_entry("new").is_some());
    }

    #[test]
    fn import_never_implicitly_removes_a_registered_session_missing_from_disk() {
        let fixture = Fixture::new(Some(&document(&[("keep", "Keep")])));
        fs::write(&fixture.paths.config_file, EMPTY_CONFIG).unwrap();
        fixture
            .apply(&document(&[("new", "New")]), &[1], false)
            .unwrap();
        assert!(fixture.core.session_entry("keep").is_some());
        assert!(fixture.core.session_entry("new").is_some());
    }

    #[test]
    fn legacy_edit_uses_captured_path_and_updates_report_only_after_success() {
        let fixture = Fixture::new(Some(EMPTY_CONFIG));
        fixture
            .state
            .edit(&fixture.core, |path| {
                assert_eq!(path, Some(fixture.paths.config_file.as_path()));
                crate::app::applications::add_application(
                    &fixture.core,
                    path,
                    crate::app::applications::NewApplication {
                        name: "Added".to_owned(),
                        cwd: fixture.root.to_string_lossy().into_owned(),
                        command: "echo test".to_owned(),
                        purpose: None,
                        close_impact: None,
                        port: None,
                        url: None,
                        display: None,
                        lifecycle: None,
                        launch: None,
                        retry: None,
                        env: None,
                        logging: None,
                    },
                )
            })
            .unwrap();
        let report = fixture.state.report().unwrap();
        assert_eq!(report.sessions.len(), 1);
        assert_eq!(report.sessions[0].name, "Added");
        assert_eq!(report.file_status, ConfigFileStatusDto::Loaded);
        let result: Result<(), _> = fixture
            .state
            .edit(&fixture.core, |_| Err(FormError::new(None, "refused")));
        assert!(result.is_err());
        assert_eq!(fixture.state.report().unwrap(), report);
        let unavailable = ConfigState::new(None, report);
        assert!(!unavailable
            .preview_import(&fixture.core, EMPTY_CONFIG)
            .unwrap()
            .errors
            .is_empty());
        assert!(unavailable
            .export_content(&fixture.preferences, false)
            .is_err());
        assert!(unavailable.path().is_none());
    }

    #[test]
    fn preview_and_result_serialize_the_camel_case_contract() {
        let fixture = Fixture::new(None);
        let incoming = document(&[("new", "New")]);
        let preview = serde_json::to_value(fixture.preview(&incoming)).unwrap();
        assert!(preview["originalConfig"].is_null());
        assert_eq!(preview["entries"][0]["kind"], "add");
        assert!(preview["entries"][0].get("changedFields").is_some());
        assert!(preview["entries"][0].get("requiresConfirmation").is_some());
        assert!(preview["entries"][0].get("current").is_none());
        assert!(preview.get("uiPreferences").is_none());
        assert!(preview.get("original_config").is_none());
        let result = serde_json::to_value(fixture.apply(&incoming, &[1], false).unwrap()).unwrap();
        assert!(result.get("report").is_some());
        assert!(result.get("changes").is_some());
        assert!(result.get("preferences").is_none());
        assert!(result.get("preferencesError").is_none());
    }
}
