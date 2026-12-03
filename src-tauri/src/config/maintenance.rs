//! Document inspection for configuration maintenance.
//!
//! Keep declared identities separate from valid sessions so a broken entry is
//! not mistaken for a deletion when the document is reloaded.

use std::collections::HashSet;

use serde_yaml::Value;

use super::{load_from_str, mapping_value, LoadedConfig, RawConfigFile};

#[derive(Debug, Clone)]
pub struct ConfigDocument {
    /// The existing loader's validated sessions and per-entry diagnostics.
    pub loaded: LoadedConfig,
    /// Nonempty, trimmed ids, including invalid entries, in first-seen order.
    pub declared_ids: Vec<String>,
    /// Ids declared more than once; callers must not adopt any of their entries.
    pub ambiguous_ids: Vec<String>,
    /// Missing ids imply removal only when every entry's identity is known.
    pub can_remove_missing: bool,
}

/// Inspect a whole document without applying it or changing the filesystem.
///
/// Invalid entries keep their declared ids even if they cannot deserialize as
/// session configs. A missing, empty or non-string id disables removal inference
/// for the whole document. Duplicate ids are reported once, independently of
/// entry validation; `loaded` keeps the existing loader's behavior.
pub fn inspect_document(text: &str) -> Result<ConfigDocument, String> {
    let document: Value = if text.trim().is_empty() {
        Value::Null
    } else {
        serde_yaml::from_str(text)
            .map_err(|error| format!("配置文件 YAML 语法错误，请修正后重试：{error}"))?
    };
    // Serde structs can also deserialize from sequences. A config document
    // must use the named root fields, or be empty as supported by the loader.
    if !matches!(&document, Value::Null | Value::Mapping(_)) {
        return Err("配置文档结构无效：请使用 `sessions: [...]` 形式，或留空文档。".to_owned());
    }
    let root: Option<RawConfigFile> = serde_yaml::from_value(document)
        .map_err(|error| format!("配置文档结构无效，请检查顶层字段和 `sessions` 列表：{error}"))?;
    let entries = root.and_then(|root| root.sessions).unwrap_or_default();
    let mut declared_ids = Vec::new();
    let mut ambiguous_ids = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut can_remove_missing = true;

    for entry in &entries {
        let id = mapping_value(entry, "id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty());
        let Some(id) = id else {
            can_remove_missing = false;
            continue;
        };
        let id = id.to_owned();
        if seen_ids.insert(id.clone()) {
            declared_ids.push(id);
        } else if !ambiguous_ids.contains(&id) {
            ambiguous_ids.push(id);
        }
    }

    Ok(ConfigDocument {
        loaded: load_from_str(text),
        declared_ids,
        ambiguous_ids,
        can_remove_missing,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ConfigFileStatusDto;

    #[test]
    fn supported_empty_documents_allow_removing_missing_configurations() {
        for text in [
            "",
            "  \n\t ",
            "# intentionally empty\n",
            "---\n# intentionally empty\n",
            "null\n",
            "{}\n",
            "sessions:\n",
            "sessions: null\n",
            "sessions: []\n",
        ] {
            let document = inspect_document(text).expect("valid empty document");
            assert_eq!(document.loaded.file_status, ConfigFileStatusDto::Loaded);
            assert!(document.loaded.sessions.is_empty(), "{text:?}");
            assert!(document.loaded.errors.is_empty(), "{text:?}");
            assert!(document.declared_ids.is_empty(), "{text:?}");
            assert!(document.ambiguous_ids.is_empty(), "{text:?}");
            assert!(document.can_remove_missing, "{text:?}");
        }
    }

    #[test]
    fn broken_yaml_is_an_error_instead_of_an_empty_configuration() {
        for text in [
            "sessions: [",
            "sessions:\n  - id: first\n    id: second\n",
            "sessions: []\n---\nsessions: []\n",
        ] {
            let error = inspect_document(text).expect_err("reject unreadable YAML");
            assert!(error.contains("配置文件 YAML 语法错误"), "{error}");
        }
    }

    #[test]
    fn invalid_root_shapes_and_unknown_fields_are_document_errors() {
        for text in [
            "not-a-config\n",
            "42\n",
            "[]\n",
            "[[]]\n",
            "sessions: nope\n",
            "sessions: {}\n",
            "unknown: true\n",
            "sessions: []\nunknown: true\n",
        ] {
            let error = inspect_document(text).expect_err("reject invalid structure");
            assert!(error.contains("配置文档结构无效"), "{text:?}: {error}");
        }
    }

    #[test]
    fn invalid_entries_keep_declared_ids_and_do_not_hide_valid_siblings() {
        let text = "sessions:
  - {id: '  broken  ', name: Broken, type: service, command: []}
  - {id: incomplete}
  - {id: bad-type, name: Bad type, type: invalid}
  - {id: unknown, name: Unknown, type: service, command: run, typo: true}
  - {id: good, name: Good, type: service, command: run}
";
        let document = inspect_document(text).expect("entries are checked separately");
        assert_eq!(document.loaded, load_from_str(text));
        assert_eq!(document.loaded.errors.len(), 4);
        assert_eq!(document.loaded.sessions.len(), 1);
        assert_eq!(document.loaded.sessions[0].id, "good");
        assert_eq!(
            document.declared_ids,
            ["broken", "incomplete", "bad-type", "unknown", "good"]
        );
        assert!(document.ambiguous_ids.is_empty());
        assert!(document.can_remove_missing);
    }

    #[test]
    fn no_valid_sessions_still_preserves_the_declared_invalid_entry() {
        let document =
            inspect_document("sessions:\n  - {id: existing, name: Existing, type: service}\n")
                .expect("a missing command is an entry error");
        assert!(document.loaded.sessions.is_empty());
        assert_eq!(document.loaded.errors.len(), 1);
        assert_eq!(document.declared_ids, ["existing"]);
        assert!(document.can_remove_missing);
    }

    #[test]
    fn unidentifiable_entries_disable_removal_without_hiding_valid_siblings() {
        for entry in [
            "{name: Missing, type: service, command: run}",
            "{id: '', name: Empty, type: service, command: run}",
            "{id: '   ', name: Blank, type: service, command: run}",
            "{id: null, name: Null, type: service, command: run}",
            "{id: 7, name: Number, type: service, command: run}",
            "{id: [known], name: List, type: service, command: run}",
            "{id: {value: known}, name: Map, type: service, command: run}",
            "not-a-mapping",
            "[]",
            "null",
        ] {
            let text = format!(
                "sessions:\n  - {{id: known, name: Known, type: service, command: run}}\n  - {entry}\n"
            );
            let document = inspect_document(&text).expect("entry errors stay local");
            assert!(!document.can_remove_missing, "{entry}");
            assert_eq!(document.declared_ids, ["known"], "{entry}");
            assert!(document.ambiguous_ids.is_empty(), "{entry}");
            assert_eq!(document.loaded.sessions.len(), 1, "{entry}");
            assert_eq!(document.loaded.sessions[0].id, "known", "{entry}");
            assert_eq!(document.loaded.errors.len(), 1, "{entry}");
        }
    }

    #[test]
    fn duplicate_ids_are_trimmed_and_reported_once() {
        let text = "sessions:
  - {id: api, name: API, type: service, command: run}
  - {id: worker, name: Worker, type: service, command: run}
  - {id: ' api ', name: API again, type: service, command: other}
  - {id: api, name: API third, type: service, command: third}
  - {id: ' worker ', name: Worker again, type: service, command: other}
";
        let document = inspect_document(text).expect("duplicate ids are inspectable");
        assert_eq!(document.declared_ids, ["api", "worker"]);
        assert_eq!(document.ambiguous_ids, ["api", "worker"]);
        assert!(document.can_remove_missing);
        assert_eq!(document.loaded, load_from_str(text));
    }

    #[test]
    fn duplicate_detection_includes_entries_the_loader_cannot_deserialize() {
        let valid = "{id: existing, name: Existing, type: service, command: run}";
        let invalid = "{id: ' existing ', name: Invalid, type: service, command: []}";
        for (first, second) in [(valid, invalid), (invalid, valid)] {
            let text = format!("sessions:\n  - {first}\n  - {second}\n");
            let document = inspect_document(&text).expect("both entries declare an id");
            assert_eq!(document.declared_ids, ["existing"]);
            assert_eq!(document.ambiguous_ids, ["existing"]);
            assert_eq!(document.loaded.sessions.len(), 1);
            assert_eq!(document.loaded.errors.len(), 1);
            assert!(document.can_remove_missing);
        }
    }
}
