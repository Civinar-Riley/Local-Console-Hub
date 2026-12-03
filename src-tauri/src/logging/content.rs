//! Bounded, read-only pages of a log already resolved by Session Core.
//!
//! Offsets count bytes in the file, never characters in the returned string.
//! ANSI escapes are preserved. Invalid UTF-8 is decoded lossily for display;
//! an incomplete trailing character is deferred so an append can complete it.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use super::error::LogError;

pub const DEFAULT_CONTENT_BYTES: usize = 128 * 1024;
pub const MAX_CONTENT_BYTES: usize = 1024 * 1024;

/// One display page, not a claim that the rest of the file has been searched.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogContent {
    pub session_id: String,
    /// The resolved run, or `None` when the configured external file is not
    /// associated with the current/last Hub run.
    pub run_id: Option<String>,
    pub path: String,
    pub text: String,
    /// Inclusive byte offset. May move back by up to three bytes when the
    /// requested offset falls inside a UTF-8 character.
    pub start_offset: u64,
    /// Exclusive byte offset; use this value for the next page or refresh.
    pub next_offset: u64,
    /// The opened file's size when this read started. Appends are for the next
    /// request; no watcher or file-rotation tracking is created here.
    pub total_bytes: u64,
    /// This page reached the observed end. Up to three incomplete UTF-8 bytes
    /// can remain after `next_offset`; a later refresh retries those bytes.
    pub end_of_file: bool,
    /// The requested offset exceeded the observed size, so this page restarted
    /// at zero. A client must discard the old displayed content in that case.
    pub reset: bool,
}

/// Read at most the capped page size, plus three bytes of UTF-8 look-behind.
/// `path` must come from Core's session/run ownership resolution, never IPC.
pub fn read_content(
    session_id: &str,
    run_id: Option<String>,
    path: &Path,
    offset: u64,
    max_bytes: usize,
) -> Result<LogContent, LogError> {
    const OPERATION: &str = "reading the log content";
    if max_bytes < 4 {
        return Err(LogError::new(
            OPERATION,
            "maxBytes must be at least 4 so a complete UTF-8 character fits in a page",
        ));
    }
    let limit = max_bytes.min(MAX_CONTENT_BYTES);
    let failure = |error: std::io::Error| {
        let message = match error.kind() {
            std::io::ErrorKind::NotFound => format!(
                "the log file is not on disk; it may have been cleaned up, removed, or not \
                 created yet — refresh the log information ({error})"
            ),
            std::io::ErrorKind::PermissionDenied => {
                format!("the log file cannot be read — check its read permissions ({error})")
            }
            _ => error.to_string(),
        };
        LogError::at(OPERATION, path, message)
    };

    let mut file = File::open(path).map_err(failure)?;
    let metadata = file.metadata().map_err(failure)?;
    if !metadata.is_file() {
        return Err(LogError::at(
            OPERATION,
            path,
            "the log path is not a regular file",
        ));
    }
    let total_bytes = metadata.len();
    let reset = offset > total_bytes;
    let offset = if reset { 0 } else { offset };
    let read_start = offset.saturating_sub(3);
    let prefix = (offset - read_start) as usize;
    let read_bytes = (total_bytes - read_start).min((prefix + limit) as u64);
    file.seek(SeekFrom::Start(read_start)).map_err(failure)?;
    let mut bytes = Vec::with_capacity(read_bytes as usize);
    file.take(read_bytes)
        .read_to_end(&mut bytes)
        .map_err(failure)?;
    if bytes.len() as u64 != read_bytes {
        return Err(LogError::at(
            OPERATION,
            path,
            "the log changed size while it was being read — refresh and read it again",
        ));
    }

    let mut start = prefix;
    while start > 0 && start < bytes.len() && bytes[start] & 0xc0 == 0x80 {
        start -= 1;
    }
    let end = (start + limit).min(bytes.len());
    let complete_end = start + complete_utf8_prefix(&bytes[start..end]);
    Ok(LogContent {
        session_id: session_id.to_owned(),
        run_id,
        path: path.display().to_string(),
        text: String::from_utf8_lossy(&bytes[start..complete_end]).into_owned(),
        start_offset: read_start + start as u64,
        next_offset: read_start + complete_end as u64,
        total_bytes,
        end_of_file: read_start + end as u64 == total_bytes,
        reset,
    })
}

/// Keep malformed bytes available to the lossy decoder, but never turn a
/// character split by a page boundary (or an unfinished write) into U+FFFD.
fn complete_utf8_prefix(bytes: &[u8]) -> usize {
    let mut checked = 0;
    while checked < bytes.len() {
        match std::str::from_utf8(&bytes[checked..]) {
            Ok(_) => return bytes.len(),
            Err(error) => {
                checked += error.valid_up_to();
                match error.error_len() {
                    Some(invalid) => checked += invalid,
                    None => return checked,
                }
            }
        }
    }
    checked
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::logging::test_support::TempDir;
    use std::fs;
    use std::io::Write;

    fn page(path: &Path, offset: u64, limit: usize) -> LogContent {
        read_content("svc", Some("run-a".to_owned()), path, offset, limit).unwrap()
    }

    #[test]
    fn log_content_preserves_ansi_and_leaves_the_file_untouched() {
        let dir = TempDir::new();
        let path = dir.join("ansi.log");
        let original = b"\x1b[31mERROR\x1b[0m\r\nnext\rline\n";
        fs::write(&path, original).unwrap();
        let result = page(&path, 0, DEFAULT_CONTENT_BYTES);
        assert_eq!(result.text.as_bytes(), original);
        assert_eq!(result.session_id, "svc");
        assert_eq!(result.run_id.as_deref(), Some("run-a"));
        assert_eq!(result.path, path.display().to_string());
        assert_eq!(result.start_offset, 0);
        assert_eq!(result.next_offset, original.len() as u64);
        assert_eq!(result.total_bytes, original.len() as u64);
        assert!(result.end_of_file);
        assert!(!result.reset);
        assert_eq!(fs::read(path).unwrap(), original);
    }

    #[test]
    fn log_content_caps_large_pages_and_seeks_into_large_files() {
        let dir = TempDir::new();
        let path = dir.join("large.log");
        let total = (MAX_CONTENT_BYTES * 8 + 7) as u64;
        let mut file = File::create(&path).unwrap();
        file.set_len(total).unwrap();
        file.seek(SeekFrom::Start(total - 4)).unwrap();
        file.write_all(b"tail").unwrap();
        drop(file);

        let first = page(&path, 0, usize::MAX);
        assert_eq!(first.text.len(), MAX_CONTENT_BYTES);
        assert_eq!(first.next_offset, MAX_CONTENT_BYTES as u64);
        assert_eq!(first.total_bytes, total);
        assert!(!first.end_of_file);
        let tail = page(&path, total - 4, DEFAULT_CONTENT_BYTES);
        assert_eq!(tail.text, "tail");
        assert_eq!(tail.start_offset, total - 4);
        assert_eq!(tail.next_offset, total);
        assert!(tail.end_of_file);
    }

    #[test]
    fn log_content_utf8_pages_rebuild_the_original_without_replacement_characters() {
        let dir = TempDir::new();
        let path = dir.join("utf8.log");
        let original = "a中文🙂é\x1b[32m末尾\x1b[0m\n";
        fs::write(&path, original).unwrap();
        // Every page size exercises a different boundary, including the
        // smallest supported page with a four-byte character.
        for limit in 4..=original.len() {
            let mut offset = 0;
            let mut rebuilt = String::new();
            loop {
                let result = page(&path, offset, limit);
                assert_eq!(result.start_offset, offset);
                assert!(result.next_offset > offset);
                assert!(result.next_offset - result.start_offset <= limit as u64);
                assert!(!result.text.contains('\u{fffd}'));
                rebuilt.push_str(&result.text);
                offset = result.next_offset;
                if result.end_of_file {
                    break;
                }
            }
            assert_eq!(rebuilt, original, "page limit {limit}");
        }
    }

    #[test]
    fn log_content_aligns_offsets_inside_multibyte_characters() {
        let dir = TempDir::new();
        let path = dir.join("offset.log");
        let original = "a中🙂z";
        fs::write(&path, original).unwrap();
        for (offset, start) in [(2, 1), (3, 1), (5, 4), (6, 4), (7, 4)] {
            let result = page(&path, offset, 4);
            assert_eq!(result.start_offset, start);
            assert!(result.next_offset > offset);
            assert_eq!(
                result.text,
                original[start as usize..result.next_offset as usize]
            );
        }
    }

    #[test]
    fn log_content_defers_an_unfinished_character_until_an_append_completes_it() {
        let dir = TempDir::new();
        let path = dir.join("append.log");
        fs::write(&path, b"ok\xe4\xb8").unwrap();
        let first = page(&path, 0, 8);
        assert_eq!(first.text, "ok");
        assert_eq!(first.next_offset, 2);
        assert_eq!(first.total_bytes, 4);
        assert!(first.end_of_file);
        let pending = page(&path, first.next_offset, 8);
        assert!(pending.text.is_empty());
        assert_eq!(pending.next_offset, first.next_offset);
        assert!(pending.end_of_file);

        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"\xad!").unwrap();
        drop(file);
        let appended = page(&path, first.next_offset, 8);
        assert_eq!(appended.text, "中!");
        assert_eq!(appended.next_offset, 6);
        assert!(appended.end_of_file);
    }

    #[test]
    fn log_content_reports_empty_eof_and_restarts_after_a_truncate() {
        let dir = TempDir::new();
        let path = dir.join("truncate.log");
        fs::write(&path, b"old content").unwrap();
        let first = page(&path, 0, DEFAULT_CONTENT_BYTES);
        let eof = page(&path, first.next_offset, 4);
        assert!(eof.text.is_empty());
        assert_eq!(eof.start_offset, first.next_offset);
        assert_eq!(eof.next_offset, first.next_offset);
        assert!(eof.end_of_file);
        assert!(!eof.reset);

        fs::write(&path, b"new").unwrap();
        let reset = page(&path, first.next_offset, 4);
        assert!(reset.reset);
        assert_eq!(reset.start_offset, 0);
        assert_eq!(reset.text, "new");
        assert_eq!(reset.next_offset, 3);
        assert_eq!(reset.total_bytes, 3);
        assert!(reset.end_of_file);

        fs::write(&path, b"").unwrap();
        let empty = page(&path, u64::MAX, 4);
        assert!(empty.text.is_empty());
        assert!(empty.reset);
        assert_eq!(empty.start_offset, 0);
        assert_eq!(empty.next_offset, 0);
        assert_eq!(empty.total_bytes, 0);
        assert!(empty.end_of_file);
    }

    #[test]
    fn log_content_reports_missing_files_and_invalid_page_sizes() {
        let dir = TempDir::new();
        let path = dir.join("missing.log");
        let missing = read_content("svc", None, &path, 0, 4).unwrap_err();
        assert!(missing.message.contains("not on disk"));
        assert!(missing.message.contains("cleaned up"));
        assert_eq!(missing.path, Some(path.display().to_string()));
        for limit in 0..4 {
            let invalid = read_content("svc", None, &path, 0, limit).unwrap_err();
            assert!(invalid.message.contains("maxBytes"));
        }
    }

    #[test]
    fn log_content_malformed_utf8_does_not_hide_later_text_or_change_disk_bytes() {
        let dir = TempDir::new();
        let path = dir.join("invalid.log");
        let original = b"a\xff\x1b[31mb\n";
        fs::write(&path, original).unwrap();
        let result = page(&path, 0, DEFAULT_CONTENT_BYTES);
        assert_eq!(result.text, "a\u{fffd}\x1b[31mb\n");
        assert_eq!(result.next_offset, original.len() as u64);
        assert!(result.end_of_file);
        assert_eq!(fs::read(path).unwrap(), original);
    }
}
