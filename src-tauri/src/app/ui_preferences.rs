//! UI-only preferences, stored independently of launch YAML and Session Core.

use std::collections::{BTreeMap, HashSet};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Deserializer, Serialize};

use crate::config::{is_filesystem_safe_component, AppPaths};

const MAX_GROUPS: usize = 32;
const MAX_GROUP_NAME_CHARS: usize = 64;
const MAX_GROUP_SESSIONS: usize = 256;
const MAX_RULES: usize = 64;
const MAX_TEXT_CHARS: usize = 256;
const MAX_ID_CHARS: usize = 128;
const GET: &str = "get_ui_preferences";
const SAVE: &str = "save_ui_preferences";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HighlightEmphasis {
    Match,
    Line,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightRule {
    pub id: String,
    pub text: String,
    pub enabled: bool,
    pub case_sensitive: bool,
    pub emphasis: HighlightEmphasis,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightSessionOverrides {
    pub disabled_global_rule_ids: Vec<String>,
    pub rules: Vec<HighlightRule>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneGroup {
    pub id: String,
    pub name: String,
    pub session_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLayout {
    pub session_order: Vec<String>,
    pub collapsed_group_ids: Vec<String>,
    #[serde(deserialize_with = "deserialize_required_option")]
    pub selected_session_id: Option<String>,
    pub last_launch_session_ids: Vec<String>,
}

impl Default for WorkspaceLayout {
    fn default() -> Self {
        Self {
            session_order: Vec::new(),
            collapsed_group_ids: vec!["port:external".to_owned()],
            selected_session_id: None,
            last_launch_session_ids: Vec::new(),
        }
    }
}

fn deserialize_required_option<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneRunReadinessPreference {
    pub enabled: bool,
    pub timeout_seconds: u32,
}

impl Default for SceneRunReadinessPreference {
    fn default() -> Self {
        Self {
            enabled: false,
            timeout_seconds: 120,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiPreferences {
    pub schema_version: u32,
    pub rules: Vec<HighlightRule>,
    pub sessions: BTreeMap<String, HighlightSessionOverrides>,
    /// None preserves local groups when importing an older backup; Some([])
    /// explicitly removes the selected sessions from their local groups.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub groups: Option<Vec<SceneGroup>>,
    /// Older preference files and backups omit readiness and keep waiting opt-in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scene_run_readiness: Option<SceneRunReadinessPreference>,
    /// Older preference files and backups omit layout and keep local layout on import.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<WorkspaceLayout>,
}

impl Default for UiPreferences {
    fn default() -> Self {
        let rules = [
            ("builtin-error", "ERROR"),
            ("builtin-fatal", "FATAL"),
            ("builtin-traceback", "Traceback"),
            ("builtin-exception", "Exception"),
            ("builtin-error-cn", "错误"),
            ("builtin-failure-cn", "失败"),
        ]
        .into_iter()
        .map(|(id, text)| HighlightRule {
            id: id.to_owned(),
            text: text.to_owned(),
            enabled: true,
            case_sensitive: false,
            emphasis: HighlightEmphasis::Match,
        })
        .collect();
        Self {
            schema_version: 1,
            rules,
            sessions: BTreeMap::new(),
            groups: None,
            scene_run_readiness: Some(SceneRunReadinessPreference::default()),
            layout: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiPreferencesError {
    pub operation: String,
    pub message: String,
}

impl UiPreferencesError {
    fn new(operation: &str, message: impl Into<String>) -> Self {
        Self {
            operation: operation.to_owned(),
            message: message.into(),
        }
    }
}

/// Managed separately from Session Core. Both commands use the path resolved
/// by bootstrap, including an unavailable or acceptance-only location.
pub struct UiPreferencesState {
    path: Option<PathBuf>,
    access: Mutex<()>,
}

impl UiPreferencesState {
    pub fn new(paths: Option<&AppPaths>) -> Self {
        Self {
            path: paths.map(|paths| paths.ui_preferences_file.clone()),
            access: Mutex::new(()),
        }
    }

    pub fn get(&self) -> Result<UiPreferences, UiPreferencesError> {
        let _access = self
            .access
            .lock()
            .map_err(|_| UiPreferencesError::new(GET, "界面偏好状态不可用，请重启应用。"))?;
        self.read(GET)
    }

    pub fn save(&self, preferences: UiPreferences) -> Result<UiPreferences, UiPreferencesError> {
        let _access = self
            .access
            .lock()
            .map_err(|_| UiPreferencesError::new(SAVE, "界面偏好状态不可用，请重启应用。"))?;
        validate(&preferences).map_err(|message| UiPreferencesError::new(SAVE, message))?;
        // Never let a caller's defaults replace an unreadable or invalid file.
        self.read(SAVE)?;
        self.write(preferences, SAVE)
    }

    /// Import global rules and only the selected sessions' overrides and group
    /// memberships while holding the same lock as the preferences editor.
    /// Omitted groups preserve local memberships for older backups.
    pub(crate) fn import_selected(
        &self,
        incoming: &UiPreferences,
        selected_ids: &[String],
    ) -> Result<UiPreferences, UiPreferencesError> {
        const IMPORT: &str = "apply_config_import";
        let _access = self
            .access
            .lock()
            .map_err(|_| UiPreferencesError::new(IMPORT, "界面偏好状态不可用，请重启应用。"))?;
        validate(incoming).map_err(|message| UiPreferencesError::new(IMPORT, message))?;
        let mut preferences = self.read(IMPORT)?;
        preferences.rules = incoming.rules.clone();
        for id in selected_ids {
            match incoming.sessions.get(id) {
                Some(overrides) => {
                    preferences.sessions.insert(id.clone(), overrides.clone());
                }
                None => {
                    preferences.sessions.remove(id);
                }
            }
        }
        if let Some(incoming_groups) = &incoming.groups {
            let selected: HashSet<_> = selected_ids.iter().collect();
            let groups = preferences.groups.get_or_insert_with(Vec::new);
            for group in groups.iter_mut() {
                group.session_ids.retain(|id| !selected.contains(id));
            }
            for incoming_group in incoming_groups {
                let session_ids: Vec<_> = incoming_group
                    .session_ids
                    .iter()
                    .filter(|id| selected.contains(*id))
                    .cloned()
                    .collect();
                if session_ids.is_empty() {
                    continue;
                }
                if let Some(group) = groups
                    .iter_mut()
                    .find(|group| group.id == incoming_group.id)
                {
                    group.session_ids.extend(session_ids);
                } else {
                    groups.push(SceneGroup {
                        id: incoming_group.id.clone(),
                        name: incoming_group.name.clone(),
                        session_ids,
                    });
                }
            }
        }
        if let Some(incoming_layout) = &incoming.layout {
            let selected_order: Vec<_> = incoming_layout
                .session_order
                .iter()
                .filter(|id| selected_ids.contains(*id))
                .cloned()
                .collect();
            if !selected_order.is_empty() {
                let layout = preferences
                    .layout
                    .get_or_insert_with(WorkspaceLayout::default);
                let selected_order_set: HashSet<_> = selected_order.iter().collect();
                layout
                    .session_order
                    .retain(|id| !selected_order_set.contains(id));
                layout.session_order.splice(0..0, selected_order);
            }
        }
        validate(&preferences).map_err(|message| UiPreferencesError::new(IMPORT, message))?;
        self.write(preferences, IMPORT)
    }

    pub(crate) fn file_path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    fn write(
        &self,
        preferences: UiPreferences,
        operation: &str,
    ) -> Result<UiPreferences, UiPreferencesError> {
        let path = self.path(operation)?;
        let contents = serde_json::to_string_pretty(&preferences).map_err(|error| {
            UiPreferencesError::new(operation, format!("无法编码界面偏好：{error}"))
        })?;
        write_atomically(path, &contents).map_err(|error| {
            UiPreferencesError::new(
                operation,
                format!("无法保存界面偏好 `{}`：{error}", path.display()),
            )
        })?;
        Ok(preferences)
    }

    fn path(&self, operation: &str) -> Result<&Path, UiPreferencesError> {
        self.path.as_deref().ok_or_else(|| {
            UiPreferencesError::new(
                operation,
                "无法确定界面偏好文件位置；请检查系统应用数据目录后重启应用。",
            )
        })
    }

    fn read(&self, operation: &str) -> Result<UiPreferences, UiPreferencesError> {
        let path = self.path(operation)?;
        let contents = match std::fs::read_to_string(path) {
            Ok(contents) => contents,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(UiPreferences::default());
            }
            Err(error) => {
                return Err(UiPreferencesError::new(
                    operation,
                    format!("无法读取界面偏好 `{}`：{error}", path.display()),
                ));
            }
        };
        let preferences = serde_json::from_str::<UiPreferences>(&contents).map_err(|error| {
            UiPreferencesError::new(
                operation,
                format!("界面偏好文件 `{}` 的 JSON 无效：{error}", path.display()),
            )
        })?;
        validate(&preferences).map_err(|message| {
            UiPreferencesError::new(
                operation,
                format!("界面偏好文件 `{}` 无效：{message}", path.display()),
            )
        })?;
        Ok(preferences)
    }
}

pub(crate) fn validate(preferences: &UiPreferences) -> Result<(), String> {
    if preferences.schema_version != 1 {
        return Err("界面偏好的 schemaVersion 必须为 1。".to_owned());
    }
    validate_rules(&preferences.rules, "全局")?;
    for (session_id, overrides) in &preferences.sessions {
        let scope = format!("会话 `{session_id}`");
        validate_rules(&overrides.rules, &scope)?;
        let mut disabled = HashSet::new();
        for id in &overrides.disabled_global_rule_ids {
            if !disabled.insert(id) {
                return Err(format!(
                    "{scope} 的 disabledGlobalRuleIds 不得重复：`{id}`。"
                ));
            }
        }
    }
    if let Some(groups) = &preferences.groups {
        validate_groups(groups)?;
    }
    if let Some(readiness) = &preferences.scene_run_readiness {
        if !(5..=300).contains(&readiness.timeout_seconds) {
            return Err("场景启动就绪等待时间必须为 5–300 秒。".to_owned());
        }
    }
    if let Some(layout) = &preferences.layout {
        validate_layout(layout)?;
    }
    Ok(())
}

fn validate_layout(layout: &WorkspaceLayout) -> Result<(), String> {
    validate_unique_session_ids(&layout.session_order, "sessionOrder")?;
    validate_unique_session_ids(&layout.last_launch_session_ids, "lastLaunchSessionIds")?;
    if let Some(session_id) = &layout.selected_session_id {
        validate_layout_session_id(session_id, "selectedSessionId")?;
    }
    let mut group_ids = HashSet::new();
    for group_id in &layout.collapsed_group_ids {
        if group_id.trim().is_empty() {
            return Err("collapsedGroupIds 中的分组 id 不能为空。".to_owned());
        }
        if !group_ids.insert(group_id) {
            return Err(format!(
                "collapsedGroupIds 中的分组 id 不得重复：{group_id}。"
            ));
        }
    }
    Ok(())
}

fn validate_unique_session_ids(ids: &[String], field: &str) -> Result<(), String> {
    let mut seen = HashSet::new();
    for id in ids {
        validate_layout_session_id(id, field)?;
        if !seen.insert(id) {
            return Err(format!("{field} 中的会话 id 不得重复：{id}。"));
        }
    }
    Ok(())
}

fn validate_layout_session_id(id: &str, field: &str) -> Result<(), String> {
    if !is_filesystem_safe_component(id) {
        return Err(format!(
            "{field} 中的会话 id {id} 无效：须为 1–64 个 ASCII 字母、数字、连字符或下划线，以字母或数字开头，且不能为系统保留名。"
        ));
    }
    Ok(())
}

fn validate_groups(groups: &[SceneGroup]) -> Result<(), String> {
    if groups.len() > MAX_GROUPS {
        return Err(format!("场景分组最多 {MAX_GROUPS} 个。"));
    }
    let mut group_ids = HashSet::new();
    let mut session_ids = HashSet::new();
    for group in groups {
        if group.id.is_empty()
            || group.id.len() > MAX_ID_CHARS
            || !group
                .id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        {
            return Err(format!(
                "分组 id 必须为 1–{MAX_ID_CHARS} 个 ASCII 字母、数字、连字符或下划线。"
            ));
        }
        if !group_ids.insert(&group.id) {
            return Err(format!("分组 id 不得重复：`{}`。", group.id));
        }
        if group.name.trim().is_empty() || group.name.chars().count() > MAX_GROUP_NAME_CHARS {
            return Err(format!(
                "分组 `{}` 名称不能为空白，且最多 {MAX_GROUP_NAME_CHARS} 个字符。",
                group.id
            ));
        }
        if group.session_ids.len() > MAX_GROUP_SESSIONS {
            return Err(format!(
                "分组 `{}` 最多包含 {MAX_GROUP_SESSIONS} 个会话。",
                group.id
            ));
        }
        for session_id in &group.session_ids {
            if !is_filesystem_safe_component(session_id) {
                return Err(format!(
                    "分组 `{}` 的会话 id `{session_id}` 无效：须为 1–64 个 ASCII 字母、数字、连字符或下划线，以字母或数字开头，且不能为系统保留名。",
                    group.id
                ));
            }
            if !session_ids.insert(session_id) {
                return Err(format!("会话 `{session_id}` 在所有分组中只能出现一次。"));
            }
        }
    }
    Ok(())
}

fn validate_rules(rules: &[HighlightRule], scope: &str) -> Result<(), String> {
    if rules.len() > MAX_RULES {
        return Err(format!("{scope}的高亮规则最多 {MAX_RULES} 条。"));
    }
    let mut ids = HashSet::new();
    for rule in rules {
        if rule.id.is_empty() || rule.id.chars().count() > MAX_ID_CHARS {
            return Err(format!("{scope}的规则 id 必须为 1–{MAX_ID_CHARS} 个字符。"));
        }
        if !ids.insert(&rule.id) {
            return Err(format!("{scope}的规则 id 不得重复：`{}`。", rule.id));
        }
        if rule.text.trim().is_empty() || rule.text.chars().count() > MAX_TEXT_CHARS {
            return Err(format!(
                "{scope}的规则 `{}` 文本不能为空白，且最多 {MAX_TEXT_CHARS} 个字符。",
                rule.id
            ));
        }
    }
    Ok(())
}

/// Match the config writer's temporary-sibling, flush, sync and rename pattern.
fn write_atomically(path: &Path, contents: &str) -> io::Result<()> {
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static SEQUENCE: AtomicU32 = AtomicU32::new(0);

    let directory = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "偏好文件缺少父目录"))?;
    std::fs::create_dir_all(directory)?;
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "偏好文件缺少文件名"))?
        .to_string_lossy();
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or(0);
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temp = directory.join(format!(
        ".{name}.{}-{millis:x}-{sequence}.tmp",
        std::process::id()
    ));
    let result = (|| {
        let file = std::fs::File::create(&temp)?;
        let mut writer = io::BufWriter::new(&file);
        writer.write_all(contents.as_bytes())?;
        writer.flush()?;
        drop(writer);
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static SEQUENCE: AtomicU32 = AtomicU32::new(0);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("clock after epoch")
                .as_nanos();
            let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "lch-ui-preferences-{}-{nanos}-{sequence}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("temporary directory");
            Self(path)
        }

        fn paths(&self) -> AppPaths {
            AppPaths::new(&self.0.join("roaming"), &self.0.join("local"))
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn rule(id: &str, text: &str) -> HighlightRule {
        HighlightRule {
            id: id.to_owned(),
            text: text.to_owned(),
            enabled: true,
            case_sensitive: false,
            emphasis: HighlightEmphasis::Match,
        }
    }

    fn with_rules(rules: Vec<HighlightRule>) -> UiPreferences {
        UiPreferences {
            schema_version: 1,
            rules,
            sessions: BTreeMap::new(),
            groups: None,
            scene_run_readiness: None,
            layout: None,
        }
    }

    fn group(id: &str, name: &str, session_ids: &[&str]) -> SceneGroup {
        SceneGroup {
            id: id.to_owned(),
            name: name.to_owned(),
            session_ids: session_ids.iter().map(|id| (*id).to_owned()).collect(),
        }
    }

    fn write_existing(paths: &AppPaths, contents: impl AsRef<[u8]>) {
        fs::create_dir_all(paths.ui_preferences_file.parent().unwrap()).unwrap();
        fs::write(&paths.ui_preferences_file, contents).unwrap();
    }

    #[test]
    fn missing_file_returns_exact_defaults_without_creating_files() {
        let temp = TempDir::new();
        let paths = temp.paths();
        let preferences = UiPreferencesState::new(Some(&paths)).get().unwrap();
        assert_eq!(preferences.schema_version, 1);
        assert!(preferences.sessions.is_empty());
        let expected = [
            ("builtin-error", "ERROR"),
            ("builtin-fatal", "FATAL"),
            ("builtin-traceback", "Traceback"),
            ("builtin-exception", "Exception"),
            ("builtin-error-cn", "错误"),
            ("builtin-failure-cn", "失败"),
        ];
        assert_eq!(preferences.rules.len(), expected.len());
        for (actual, (id, text)) in preferences.rules.iter().zip(expected) {
            assert_eq!(actual, &rule(id, text));
        }
        assert!(!paths.ui_preferences_file.exists());
        assert!(!paths.config_file.exists());
    }

    #[test]
    fn saved_rule_deletions_and_an_empty_rule_list_never_restore_defaults() {
        let temp = TempDir::new();
        let paths = temp.paths();
        let state = UiPreferencesState::new(Some(&paths));
        let mut preferences = state.get().unwrap();
        preferences.rules.remove(0);
        assert_eq!(state.save(preferences.clone()).unwrap(), preferences);
        assert_eq!(
            UiPreferencesState::new(Some(&paths)).get().unwrap(),
            preferences
        );
        preferences.rules.clear();
        state.save(preferences.clone()).unwrap();
        assert_eq!(
            UiPreferencesState::new(Some(&paths)).get().unwrap(),
            preferences
        );
    }

    #[test]
    fn global_and_session_rules_round_trip_without_touching_config() {
        let temp = TempDir::new();
        let paths = temp.paths();
        fs::create_dir_all(paths.config_file.parent().unwrap()).unwrap();
        let config = b"# keep user formatting\nsessions: []\n";
        fs::write(&paths.config_file, config).unwrap();
        let state = UiPreferencesState::new(Some(&paths));
        let mut preferences = with_rules(vec![rule("same-id", " 错误🔴 ")]);
        preferences.rules[0].enabled = false;
        preferences.rules[0].case_sensitive = true;
        preferences.rules[0].emphasis = HighlightEmphasis::Line;
        preferences.groups = Some(vec![group("work", "工作", &["session-one"])]);
        preferences.sessions.insert(
            "session-one".to_owned(),
            HighlightSessionOverrides {
                disabled_global_rule_ids: vec!["same-id".to_owned(), "deleted-rule".to_owned()],
                rules: vec![rule("same-id", "Exception")],
            },
        );
        assert_eq!(state.save(preferences.clone()).unwrap(), preferences);
        assert_eq!(state.get().unwrap(), preferences);
        assert_eq!(
            UiPreferencesState::new(Some(&paths)).get().unwrap(),
            preferences
        );
        assert_eq!(fs::read(&paths.config_file).unwrap(), config);
        let local_files: Vec<_> = fs::read_dir(paths.ui_preferences_file.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(
            local_files,
            vec![std::ffi::OsString::from("ui-preferences.json")]
        );
    }

    #[test]
    fn state_keeps_the_path_captured_at_startup() {
        let temp = TempDir::new();
        let mut paths = temp.paths();
        let original_path = paths.ui_preferences_file.clone();
        let state = UiPreferencesState::new(Some(&paths));
        paths.ui_preferences_file = temp.0.join("another-root/ui-preferences.json");
        let preferences = with_rules(vec![rule("saved", "text")]);
        state.save(preferences.clone()).unwrap();
        assert_eq!(state.get().unwrap(), preferences);
        assert!(original_path.is_file());
        assert!(!paths.ui_preferences_file.exists());
        assert!(!paths.config_file.exists());
    }

    #[test]
    fn json_uses_only_the_camel_case_contract() {
        let mut preferences = with_rules(vec![rule("one", "text")]);
        preferences.sessions.insert(
            "test".to_owned(),
            HighlightSessionOverrides {
                disabled_global_rule_ids: vec!["gone".to_owned()],
                rules: vec![HighlightRule {
                    emphasis: HighlightEmphasis::Line,
                    ..rule("two", "other")
                }],
            },
        );
        let value = serde_json::to_value(&preferences).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "schemaVersion": 1,
                "rules": [{"id": "one", "text": "text", "enabled": true,
                    "caseSensitive": false, "emphasis": "match"}],
                "sessions": {"test": {"disabledGlobalRuleIds": ["gone"], "rules": [
                    {"id": "two", "text": "other", "enabled": true,
                        "caseSensitive": false, "emphasis": "line"}
                ]}}
            })
        );
        assert_eq!(
            serde_json::from_value::<UiPreferences>(value).unwrap(),
            preferences
        );
    }

    #[test]
    fn layout_uses_camel_case_and_round_trips_all_fields() {
        let preferences = UiPreferences {
            layout: Some(WorkspaceLayout {
                session_order: vec!["first".to_owned(), "second".to_owned()],
                collapsed_group_ids: vec!["group:opaque".to_owned()],
                selected_session_id: Some("second".to_owned()),
                last_launch_session_ids: vec!["first".to_owned()],
            }),
            ..UiPreferences::default()
        };

        let value = serde_json::to_value(&preferences).unwrap();
        assert_eq!(
            value["layout"],
            serde_json::json!({
                "sessionOrder": ["first", "second"],
                "collapsedGroupIds": ["group:opaque"],
                "selectedSessionId": "second",
                "lastLaunchSessionIds": ["first"]
            })
        );
        assert_eq!(
            serde_json::from_value::<UiPreferences>(value).unwrap(),
            preferences
        );
        let missing_selected = serde_json::json!({
            "sessionOrder": [],
            "collapsedGroupIds": [],
            "lastLaunchSessionIds": []
        });
        assert!(serde_json::from_value::<WorkspaceLayout>(missing_selected).is_err());
        let explicit_null = serde_json::json!({
            "sessionOrder": [],
            "collapsedGroupIds": [],
            "selectedSessionId": null,
            "lastLaunchSessionIds": []
        });
        assert_eq!(
            serde_json::from_value::<WorkspaceLayout>(explicit_null)
                .unwrap()
                .selected_session_id,
            None
        );
    }

    #[test]
    fn readiness_uses_camel_case_defaults_and_accepts_timeout_bounds() {
        let default = UiPreferences::default();
        assert_eq!(
            default.scene_run_readiness,
            Some(SceneRunReadinessPreference::default())
        );
        let preferences = UiPreferences {
            scene_run_readiness: Some(SceneRunReadinessPreference {
                enabled: true,
                timeout_seconds: 300,
            }),
            ..default
        };
        let value = serde_json::to_value(&preferences).unwrap();
        assert_eq!(
            value["sceneRunReadiness"],
            serde_json::json!({ "enabled": true, "timeoutSeconds": 300 })
        );
        assert_eq!(
            serde_json::from_value::<UiPreferences>(value).unwrap(),
            preferences
        );
        for timeout_seconds in [5, 300] {
            let valid = UiPreferences {
                scene_run_readiness: Some(SceneRunReadinessPreference {
                    enabled: false,
                    timeout_seconds,
                }),
                ..UiPreferences::default()
            };
            validate(&valid).unwrap();
        }
        for timeout_seconds in [4, 301] {
            let invalid = UiPreferences {
                scene_run_readiness: Some(SceneRunReadinessPreference {
                    enabled: true,
                    timeout_seconds,
                }),
                ..UiPreferences::default()
            };
            assert!(validate(&invalid).is_err());
        }
    }

    #[test]
    fn old_preferences_round_trip_without_groups_and_explicit_empty_groups_stay_distinct() {
        let temp = TempDir::new();
        let paths = temp.paths();
        let state = UiPreferencesState::new(Some(&paths));
        let old = serde_json::json!({"schemaVersion": 1, "rules": [], "sessions": {}});
        write_existing(&paths, serde_json::to_vec(&old).unwrap());
        let mut preferences = state.get().unwrap();
        assert_eq!(preferences.groups, None);
        assert_eq!(preferences.layout, None);
        assert_eq!(UiPreferences::default().groups, None);
        state.save(preferences.clone()).unwrap();
        let saved: serde_json::Value =
            serde_json::from_slice(&fs::read(&paths.ui_preferences_file).unwrap()).unwrap();
        assert_eq!(saved, old);
        assert_eq!(state.get().unwrap(), preferences);

        preferences.groups = Some(Vec::new());
        state.save(preferences.clone()).unwrap();
        let value = serde_json::to_value(&preferences).unwrap();
        assert_eq!(value["groups"], serde_json::json!([]));
        assert_eq!(state.get().unwrap(), preferences);
        assert_eq!(
            serde_json::from_value::<UiPreferences>(value)
                .unwrap()
                .groups,
            Some(Vec::new())
        );
    }

    #[test]
    fn invalid_layout_ids_and_duplicates_are_rejected() {
        let invalid_layouts = vec![
            WorkspaceLayout {
                session_order: vec!["valid".to_owned(), "valid".to_owned()],
                ..WorkspaceLayout::default()
            },
            WorkspaceLayout {
                session_order: vec!["bad:id".to_owned()],
                ..WorkspaceLayout::default()
            },
            WorkspaceLayout {
                selected_session_id: Some("bad/id".to_owned()),
                ..WorkspaceLayout::default()
            },
            WorkspaceLayout {
                last_launch_session_ids: vec!["COM1".to_owned()],
                ..WorkspaceLayout::default()
            },
            WorkspaceLayout {
                last_launch_session_ids: vec!["valid".to_owned(), "valid".to_owned()],
                ..WorkspaceLayout::default()
            },
            WorkspaceLayout {
                collapsed_group_ids: vec![String::new()],
                ..WorkspaceLayout::default()
            },
            WorkspaceLayout {
                collapsed_group_ids: vec![" \t ".to_owned()],
                ..WorkspaceLayout::default()
            },
            WorkspaceLayout {
                collapsed_group_ids: vec!["group:one".to_owned(), "group:one".to_owned()],
                ..WorkspaceLayout::default()
            },
        ];
        let original = UiPreferences::default();
        for layout in invalid_layouts {
            let mut preferences = original.clone();
            preferences.layout = Some(layout);
            assert!(validate(&preferences).is_err());
        }

        let mut opaque_group = original;
        opaque_group.layout = Some(WorkspaceLayout {
            collapsed_group_ids: vec!["custom:group/id".to_owned()],
            ..WorkspaceLayout::default()
        });
        validate(&opaque_group).unwrap();
    }

    #[test]
    fn groups_use_camel_case_and_saving_group_changes_preserves_highlight_rules() {
        let temp = TempDir::new();
        let paths = temp.paths();
        let state = UiPreferencesState::new(Some(&paths));
        let mut preferences = with_rules(vec![rule("global", "ERROR")]);
        preferences.sessions.insert(
            "saved-session".to_owned(),
            HighlightSessionOverrides {
                disabled_global_rule_ids: vec!["global".to_owned()],
                rules: vec![rule("local", "WARN")],
            },
        );
        state.save(preferences.clone()).unwrap();
        preferences.groups = Some(vec![group("work", "工作", &["saved-session"])]);
        let value = serde_json::to_value(&preferences).unwrap();
        assert_eq!(
            value["groups"],
            serde_json::json!([{"id": "work", "name": "工作", "sessionIds": ["saved-session"]}])
        );
        assert_eq!(
            serde_json::from_value::<UiPreferences>(value).unwrap(),
            preferences
        );
        state.save(preferences.clone()).unwrap();
        assert_eq!(state.get().unwrap(), preferences);
        preferences.groups = Some(Vec::new());
        state.save(preferences.clone()).unwrap();
        assert_eq!(state.get().unwrap(), preferences);
    }

    #[test]
    fn invalid_groups_are_rejected_without_replacing_saved_preferences() {
        let temp = TempDir::new();
        let paths = temp.paths();
        let state = UiPreferencesState::new(Some(&paths));
        let original = UiPreferences::default();
        state.save(original.clone()).unwrap();
        let bytes = fs::read(&paths.ui_preferences_file).unwrap();
        let mut invalid = vec![
            vec![group("", "Name", &[])],
            vec![group(&"a".repeat(MAX_ID_CHARS + 1), "Name", &[])],
            vec![group("分组", "Name", &[])],
            vec![group("group.id", "Name", &[])],
            vec![group("group/id", "Name", &[])],
            vec![group("group id", "Name", &[])],
            vec![group("same", "One", &[]), group("same", "Two", &[])],
            vec![group("one", "", &[])],
            vec![group("one", " \t\n\u{2003}", &[])],
            vec![group("one", &"界".repeat(MAX_GROUP_NAME_CHARS + 1), &[])],
            vec![group("one", "Name", &["same", "same"])],
            vec![
                group("one", "One", &["same"]),
                group("two", "Two", &["same"]),
            ],
            (0..=MAX_GROUPS)
                .map(|index| group(&format!("group-{index}"), "Name", &[]))
                .collect(),
            vec![SceneGroup {
                session_ids: (0..=MAX_GROUP_SESSIONS)
                    .map(|index| format!("session-{index}"))
                    .collect(),
                ..group("one", "Name", &[])
            }],
        ];
        for id in [
            "", "-start", "_start", "bad.id", "bad/id", "会话", "nul", "COM1",
        ] {
            invalid.push(vec![group("one", "Name", &[id])]);
        }
        invalid.push(vec![group("one", "Name", &[&"a".repeat(65)])]);
        for groups in invalid {
            let mut preferences = original.clone();
            preferences.groups = Some(groups);
            let error = state.save(preferences).unwrap_err();
            assert_eq!(error.operation, SAVE);
            assert_eq!(fs::read(&paths.ui_preferences_file).unwrap(), bytes);
            assert_eq!(state.get().unwrap(), original);
        }
    }

    #[test]
    fn group_limits_are_inclusive_and_members_need_not_exist_in_the_registry() {
        let mut groups: Vec<_> = (0..MAX_GROUPS)
            .map(|index| group(&format!("group-{index}"), "Name", &[]))
            .collect();
        groups[0] = SceneGroup {
            id: format!("_-{}", "a".repeat(MAX_ID_CHARS - 2)),
            name: "界".repeat(MAX_GROUP_NAME_CHARS),
            session_ids: std::iter::once("A".repeat(64))
                .chain((1..MAX_GROUP_SESSIONS).map(|index| format!("saved_{index}-id")))
                .collect(),
        };
        let preferences = UiPreferences {
            groups: Some(groups),
            ..UiPreferences::default()
        };
        validate(&preferences).unwrap();
        let temp = TempDir::new();
        let paths = temp.paths();
        let state = UiPreferencesState::new(Some(&paths));
        state.save(preferences.clone()).unwrap();
        assert_eq!(state.get().unwrap(), preferences);
    }

    #[test]
    fn selected_group_import_preserves_unselected_members_names_empty_groups_and_order() {
        let temp = TempDir::new();
        let paths = temp.paths();
        let state = UiPreferencesState::new(Some(&paths));
        let original = UiPreferences {
            groups: Some(vec![
                group(
                    "same",
                    "Local name",
                    &["keep-one", "move", "keep-two", "reorder"],
                ),
                group("source", "Source", &["ungroup", "transfer"]),
                group("empty", "Empty", &[]),
            ]),
            ..UiPreferences::default()
        };
        state.save(original).unwrap();
        let incoming = UiPreferences {
            groups: Some(vec![
                group(
                    "same",
                    "Incoming name",
                    &["reorder", "skip-one", "move", "transfer"],
                ),
                group("skip", "Skip", &["skip-two"]),
                group("new-two", "Second", &["new-b"]),
                group("new-one", "First", &["new-a", "skip-three"]),
                group("unused-empty", "Unused", &[]),
            ]),
            ..with_rules(vec![rule("incoming", "WARN")])
        };
        let selected =
            ["move", "reorder", "transfer", "ungroup", "new-a", "new-b"].map(str::to_owned);
        let saved = state.import_selected(&incoming, &selected).unwrap();
        assert_eq!(saved.rules, incoming.rules);
        assert_eq!(
            saved.groups,
            Some(vec![
                group(
                    "same",
                    "Local name",
                    &["keep-one", "keep-two", "reorder", "move", "transfer"],
                ),
                group("source", "Source", &[]),
                group("empty", "Empty", &[]),
                group("new-two", "Second", &["new-b"]),
                group("new-one", "First", &["new-a"]),
            ])
        );
        assert_eq!(state.get().unwrap(), saved);
        assert_eq!(state.import_selected(&incoming, &selected).unwrap(), saved);
    }

    #[test]
    fn omitted_and_empty_import_groups_preserve_and_clear_only_selected_memberships() {
        let temp = TempDir::new();
        let paths = temp.paths();
        let state = UiPreferencesState::new(Some(&paths));
        let original = UiPreferences {
            groups: Some(vec![
                group("one", "One", &["keep", "selected"]),
                group("two", "Two", &["other-selected"]),
            ]),
            ..UiPreferences::default()
        };
        state.save(original.clone()).unwrap();
        let mut incoming: UiPreferences = serde_json::from_value(serde_json::json!({
            "schemaVersion": 1, "rules": [], "sessions": {}
        }))
        .unwrap();
        let selected = ["selected".to_owned(), "other-selected".to_owned()];
        let saved = state.import_selected(&incoming, &selected).unwrap();
        assert_eq!(saved.groups, original.groups);
        incoming.groups = Some(Vec::new());
        assert_eq!(
            state.import_selected(&incoming, &[]).unwrap().groups,
            original.groups
        );
        let saved = state.import_selected(&incoming, &selected).unwrap();
        assert_eq!(
            saved.groups,
            Some(vec![
                group("one", "One", &["keep"]),
                group("two", "Two", &[])
            ])
        );
        assert_eq!(state.get().unwrap(), saved);
    }

    #[test]
    fn merged_group_and_member_overflow_rejects_import_without_writing_preferences() {
        let temp = TempDir::new();
        let paths = temp.paths();
        let state = UiPreferencesState::new(Some(&paths));
        let full_groups = UiPreferences {
            groups: Some(
                (0..MAX_GROUPS)
                    .map(|index| group(&format!("group-{index}"), "Local", &[]))
                    .collect(),
            ),
            ..UiPreferences::default()
        };
        let full_members = UiPreferences {
            groups: Some(vec![SceneGroup {
                session_ids: (0..MAX_GROUP_SESSIONS)
                    .map(|index| format!("session-{index}"))
                    .collect(),
                ..group("incoming", "Local", &[])
            }]),
            ..UiPreferences::default()
        };
        let incoming = UiPreferences {
            groups: Some(vec![group("incoming", "Incoming", &["new"])]),
            ..with_rules(Vec::new())
        };
        for original in [full_groups, full_members] {
            state.save(original.clone()).unwrap();
            let bytes = fs::read(&paths.ui_preferences_file).unwrap();
            let error = state
                .import_selected(&incoming, &["new".to_owned()])
                .unwrap_err();
            assert_eq!(error.operation, "apply_config_import");
            assert_eq!(fs::read(&paths.ui_preferences_file).unwrap(), bytes);
            assert_eq!(state.get().unwrap(), original);
        }
    }

    #[test]
    fn invalid_rules_are_rejected_in_global_and_each_session_scope() {
        let too_many: Vec<_> = (0..=MAX_RULES)
            .map(|index| rule(&format!("rule-{index}"), "text"))
            .collect();
        let invalid = vec![
            vec![rule("one", "")],
            vec![rule("one", " \t\n\u{2003}")],
            vec![rule("one", &"界".repeat(MAX_TEXT_CHARS + 1))],
            vec![rule("", "text")],
            vec![rule(&"界".repeat(MAX_ID_CHARS + 1), "text")],
            vec![rule("duplicate", "one"), rule("duplicate", "two")],
            too_many,
        ];
        for rules in invalid {
            assert!(validate(&with_rules(rules.clone())).is_err());
            let mut preferences = with_rules(Vec::new());
            preferences.sessions.insert(
                "test".to_owned(),
                HighlightSessionOverrides {
                    disabled_global_rule_ids: Vec::new(),
                    rules,
                },
            );
            assert!(validate(&preferences).is_err());
        }
    }

    #[test]
    fn unicode_limits_and_rule_count_are_inclusive_and_scoped() {
        let mut rules: Vec<_> = (0..MAX_RULES)
            .map(|index| rule(&format!("rule-{index}"), "text"))
            .collect();
        rules[0] = rule(&"界".repeat(MAX_ID_CHARS), &"🔴".repeat(MAX_TEXT_CHARS));
        let mut preferences = with_rules(rules.clone());
        for session in ["one", "two"] {
            preferences.sessions.insert(
                session.to_owned(),
                HighlightSessionOverrides {
                    disabled_global_rule_ids: vec!["missing-global-rule".to_owned()],
                    rules: rules.clone(),
                },
            );
        }
        validate(&preferences).unwrap();
    }

    #[test]
    fn unsupported_schema_and_duplicate_disabled_ids_are_rejected() {
        let mut preferences = UiPreferences::default();
        for version in [0, 2] {
            preferences.schema_version = version;
            assert!(validate(&preferences).is_err());
        }
        preferences.schema_version = 1;
        preferences.sessions.insert(
            "test".to_owned(),
            HighlightSessionOverrides {
                disabled_global_rule_ids: vec!["missing".to_owned(), "missing".to_owned()],
                rules: Vec::new(),
            },
        );
        assert!(validate(&preferences).is_err());
        let mut value = serde_json::to_value(UiPreferences::default()).unwrap();
        value["rules"][0]["emphasis"] = serde_json::json!("invalid");
        assert!(serde_json::from_value::<UiPreferences>(value).is_err());
    }

    #[test]
    fn invalid_save_preserves_the_existing_file_and_last_preferences() {
        let temp = TempDir::new();
        let paths = temp.paths();
        let state = UiPreferencesState::new(Some(&paths));
        let original = with_rules(vec![rule("kept", "保留")]);
        state.save(original.clone()).unwrap();
        let bytes = fs::read(&paths.ui_preferences_file).unwrap();
        let invalid = with_rules(vec![rule("bad", " ")]);
        let error = state.save(invalid).unwrap_err();
        assert_eq!(error.operation, SAVE);
        assert!(!error.message.is_empty());
        assert_eq!(fs::read(&paths.ui_preferences_file).unwrap(), bytes);
        assert_eq!(state.get().unwrap(), original);
    }

    #[test]
    fn corrupt_invalid_and_unreadable_files_are_not_replaced_by_defaults() {
        let temp = TempDir::new();
        let paths = temp.paths();
        let state = UiPreferencesState::new(Some(&paths));
        let invalid = with_rules(vec![rule("invalid", " ")]);
        for bytes in [
            b"{ broken JSON".to_vec(),
            vec![0xff, 0xfe],
            serde_json::to_vec(&invalid).unwrap(),
            br#"{"schemaVersion":2,"rules":[],"sessions":{}}"#.to_vec(),
            br#"{"schemaVersion":1,"rules":[]}"#.to_vec(),
            br#"{"schemaVersion":1,"rules":[],"sessions":{},"groups":[{"id":"one","name":" ","sessionIds":[]}]}"#.to_vec(),
        ] {
            write_existing(&paths, &bytes);
            assert_eq!(state.get().unwrap_err().operation, GET);
            assert_eq!(
                state.save(UiPreferences::default()).unwrap_err().operation,
                SAVE
            );
            assert_eq!(fs::read(&paths.ui_preferences_file).unwrap(), bytes);
        }
        fs::remove_file(&paths.ui_preferences_file).unwrap();
        fs::create_dir(&paths.ui_preferences_file).unwrap();
        let marker = paths.ui_preferences_file.join("keep");
        fs::write(&marker, b"original").unwrap();
        assert!(state.get().is_err());
        assert!(state.save(UiPreferences::default()).is_err());
        assert_eq!(fs::read(marker).unwrap(), b"original");
    }

    #[test]
    fn rename_failure_preserves_the_target_and_removes_the_temporary_sibling() {
        let temp = TempDir::new();
        let target = temp.0.join("ui-preferences.json");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("keep"), b"original").unwrap();
        assert!(write_atomically(&target, "new contents").is_err());
        assert_eq!(fs::read(target.join("keep")).unwrap(), b"original");
        assert_eq!(fs::read_dir(&temp.0).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn read_only_target_preserves_the_saved_file_on_replace_failure() {
        let temp = TempDir::new();
        let paths = temp.paths();
        let state = UiPreferencesState::new(Some(&paths));
        let original = with_rules(vec![rule("saved", "original")]);
        state.save(original.clone()).unwrap();
        let bytes = fs::read(&paths.ui_preferences_file).unwrap();
        let original_permissions = fs::metadata(&paths.ui_preferences_file)
            .unwrap()
            .permissions();
        let mut permissions = original_permissions.clone();
        permissions.set_readonly(true);
        fs::set_permissions(&paths.ui_preferences_file, permissions).unwrap();
        let result = state.save(UiPreferences::default());
        fs::set_permissions(&paths.ui_preferences_file, original_permissions).unwrap();
        assert_eq!(result.unwrap_err().operation, SAVE);
        assert_eq!(fs::read(&paths.ui_preferences_file).unwrap(), bytes);
        assert_eq!(state.get().unwrap(), original);
        assert_eq!(
            fs::read_dir(paths.ui_preferences_file.parent().unwrap())
                .unwrap()
                .count(),
            1
        );
    }

    #[test]
    fn unavailable_startup_paths_never_fall_back_to_an_environment_location() {
        let state = UiPreferencesState::new(None);
        assert!(state.path.is_none());
        let get_error = state.get().unwrap_err();
        let save_error = state.save(UiPreferences::default()).unwrap_err();
        assert_eq!(get_error.operation, GET);
        assert_eq!(save_error.operation, SAVE);
        assert_eq!(get_error.message, save_error.message);
        let value = serde_json::to_value(save_error).unwrap();
        assert_eq!(value.as_object().unwrap().len(), 2);
        assert_eq!(value["operation"], SAVE);
        assert!(value["message"].is_string());
    }
}
