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
    let page = read_page(&mut file, total_bytes, offset, limit)
        .map_err(|error| LogError::at(OPERATION, path, error.to_string()))?;
    Ok(LogContent {
        session_id: session_id.to_owned(),
        run_id,
        path: path.display().to_string(),
        text: page.text,
        start_offset: page.start_offset,
        next_offset: page.next_offset,
        total_bytes,
        end_of_file: page.end_of_file,
        reset,
    })
}

struct ContentPage {
    text: String,
    start_offset: u64,
    next_offset: u64,
    end_of_file: bool,
}

/// Both historical pages and live following read the same opened handle and
/// defer incomplete trailing UTF-8. Identity checks never reopen the path.
fn read_page(
    file: &mut File,
    total_bytes: u64,
    offset: u64,
    limit: usize,
) -> std::io::Result<ContentPage> {
    let read_start = offset.saturating_sub(3);
    let prefix = (offset - read_start) as usize;
    let read_bytes = (total_bytes - read_start).min((prefix + limit) as u64);
    file.seek(SeekFrom::Start(read_start))?;
    let mut bytes = Vec::with_capacity(read_bytes as usize);
    file.take(read_bytes).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != read_bytes {
        return Err(std::io::Error::other(
            "the log changed size while it was being read — refresh and read it again",
        ));
    }
    let start = align_utf8_start(&bytes, prefix);
    let end = (start + limit).min(bytes.len());
    let complete_end = start + complete_utf8_prefix(&bytes[start..end]);
    Ok(ContentPage {
        text: String::from_utf8_lossy(&bytes[start..complete_end]).into_owned(),
        start_offset: read_start + start as u64,
        next_offset: read_start + complete_end as u64,
        end_of_file: read_start + end as u64 == total_bytes,
    })
}

/// Look behind only when the offset splits a valid character. An invalid
/// continuation byte is lossy text in its own right, not part of earlier text.
pub(crate) fn align_utf8_start(bytes: &[u8], offset: usize) -> usize {
    let mut start = offset;
    let earliest = offset.saturating_sub(3);
    while start > earliest && start < bytes.len() && bytes[start] & 0xc0 == 0x80 {
        start -= 1;
    }
    if start == offset {
        return offset;
    }
    let probe = &bytes[start..(start + 4).min(bytes.len())];
    let valid = std::str::from_utf8(probe).map_or_else(|error| error.valid_up_to(), str::len);
    if start + valid > offset {
        start
    } else {
        offset
    }
}

/// Keep malformed bytes available to the lossy decoder, but never turn a
/// character split by a page boundary (or an unfinished write) into U+FFFD.
pub(crate) fn complete_utf8_prefix(bytes: &[u8]) -> usize {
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

/// Opaque continuation returned by `read_live_log`; offsets are raw bytes.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveLogCursor {
    pub offset: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_id: Option<String>,
    /// At most 64 unmodified bytes before `offset`, encoded as base64.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewer_run_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LiveLogSource {
    File,
    Command,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LiveLogState {
    Waiting,
    Connected,
    Exited,
    Error,
    Closed,
}

/// A bounded display page. The source's connection state is independent of
/// the service lifecycle. Optional fields are omitted from the wire payload.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveLogChunk {
    pub session_id: String,
    pub source: LiveLogSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub viewer_run_id: Option<String>,
    pub text: String,
    pub start_offset: u64,
    pub next_offset: u64,
    pub total_bytes: u64,
    pub has_more: bool,
    pub reset: bool,
    pub state: LiveLogState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub cursor: LiveLogCursor,
}

impl LiveLogChunk {
    pub(crate) fn empty(
        session_id: &str,
        source: LiveLogSource,
        state: LiveLogState,
        cursor: Option<&LiveLogCursor>,
        message: Option<String>,
    ) -> Self {
        let cursor = cursor.cloned().unwrap_or_default();
        Self {
            session_id: session_id.to_owned(),
            source,
            viewer_run_id: cursor.viewer_run_id.clone(),
            text: String::new(),
            start_offset: cursor.offset,
            next_offset: cursor.offset,
            // No new size observation on a disconnected source; retain the
            // byte position already acknowledged by the caller.
            total_bytes: cursor.offset,
            has_more: false,
            reset: false,
            state,
            message,
            cursor,
        }
    }
}

pub(crate) fn page_limit(max_bytes: usize) -> Result<usize, LogError> {
    if max_bytes < 4 {
        return Err(LogError::new(
            "reading the live log",
            "maxBytes must be at least 4 so a complete UTF-8 character fits in a page",
        ));
    }
    Ok(max_bytes.min(MAX_CONTENT_BYTES))
}

/// Follow a resolved file without keeping it open between requests. A first
/// read, replacement, or truncated file starts at its bounded tail. A missing
/// file is retryable and preserves the previous identity for rotation checks.
pub fn read_live_file(
    session_id: &str,
    path: &Path,
    cursor: Option<&LiveLogCursor>,
    max_bytes: usize,
) -> Result<LiveLogChunk, LogError> {
    let limit = page_limit(max_bytes)?;
    let read = || -> std::io::Result<LiveLogChunk> {
        let mut file = File::open(path)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(std::io::Error::other("the log path is not a regular file"));
        }
        let total_bytes = metadata.len();
        let file_id = file_identity(&file)?;
        let mut reset = cursor.is_some_and(|cursor| {
            cursor.offset > total_bytes
                || cursor.viewer_run_id.is_some()
                || cursor.file_id.as_ref().is_some_and(|id| *id != file_id)
        });
        if let Some(cursor) = cursor.filter(|_| !reset) {
            if let Some(anchor) = &cursor.anchor {
                reset = *anchor != file_anchor(&mut file, cursor.offset)?;
            }
        }
        let offset = match cursor {
            Some(cursor) if !reset && cursor.file_id.is_some() => cursor.offset,
            // Waiting/error responses before the first successful open have
            // no file identity. Their retry is still the initial bounded tail,
            // not a request to replay a newly created file from byte zero.
            _ => total_bytes.saturating_sub(limit as u64),
        };
        let page = read_page(&mut file, total_bytes, offset, limit)?;
        let anchor = file_anchor(&mut file, page.next_offset)?;
        Ok(LiveLogChunk {
            session_id: session_id.to_owned(),
            source: LiveLogSource::File,
            viewer_run_id: None,
            text: page.text,
            start_offset: page.start_offset,
            next_offset: page.next_offset,
            total_bytes,
            has_more: !page.end_of_file,
            reset,
            state: LiveLogState::Connected,
            message: None,
            cursor: LiveLogCursor {
                offset: page.next_offset,
                file_id: Some(file_id),
                anchor: Some(anchor),
                viewer_run_id: None,
            },
        })
    };
    Ok(match read() {
        Ok(chunk) => chunk,
        Err(error) => {
            let (state, message) = match error.kind() {
                std::io::ErrorKind::NotFound => (
                    LiveLogState::Waiting,
                    "日志文件尚未出现，继续刷新即可等待文件创建。".to_owned(),
                ),
                std::io::ErrorKind::PermissionDenied => (
                    LiveLogState::Error,
                    format!("无法读取日志文件，请检查读取权限：{error}"),
                ),
                _ => (LiveLogState::Error, format!("读取日志文件失败：{error}")),
            };
            LiveLogChunk::empty(
                session_id,
                LiveLogSource::File,
                state,
                cursor,
                Some(message),
            )
        }
    })
}

fn file_anchor(file: &mut File, offset: u64) -> std::io::Result<String> {
    use base64::Engine;
    let count = offset.min(64) as usize;
    let mut bytes = [0u8; 64];
    file.seek(SeekFrom::Start(offset - count as u64))?;
    file.read_exact(&mut bytes[..count])?;
    Ok(base64::engine::general_purpose::STANDARD.encode(&bytes[..count]))
}

#[cfg(windows)]
fn file_identity(file: &File) -> std::io::Result<String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // The identity is taken from the same opened handle used for the page.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(format!(
        "{:08x}-{:08x}{:08x}",
        info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow
    ))
}

#[cfg(unix)]
fn file_identity(file: &File) -> std::io::Result<String> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok(format!("{}-{}", metadata.dev(), metadata.ino()))
}

#[cfg(not(any(unix, windows)))]
fn file_identity(_file: &File) -> std::io::Result<String> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "file identity is unavailable on this platform",
    ))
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
    fn live_file_waits_for_creation_and_follows_appends_from_eof() {
        let dir = TempDir::new();
        let path = dir.join("late.log");
        let waiting = read_live_file("svc", &path, None, 64).unwrap();
        assert_eq!(waiting.state, LiveLogState::Waiting);
        fs::write(&path, b"first\n").unwrap();
        let first = read_live_file("svc", &path, Some(&waiting.cursor), 64).unwrap();
        assert_eq!(first.state, LiveLogState::Connected);
        assert_eq!(first.text, "first\n");
        let eof = read_live_file("svc", &path, Some(&first.cursor), 64).unwrap();
        assert!(eof.text.is_empty());
        assert!(!eof.has_more);
        assert!(!eof.reset);
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"next\n").unwrap();
        let next = read_live_file("svc", &path, Some(&eof.cursor), 64).unwrap();
        assert_eq!(next.start_offset, 6);
        assert_eq!(next.text, "next\n");
        assert!(!next.reset);
        assert_eq!(fs::read(path).unwrap(), b"first\nnext\n");
    }

    #[test]
    fn live_file_first_success_after_waiting_starts_at_the_bounded_tail() {
        let dir = TempDir::new();
        let path = dir.join("late-large.log");
        let waiting = read_live_file("svc", &path, None, 8).unwrap();
        assert_eq!(waiting.state, LiveLogState::Waiting);
        assert!(waiting.cursor.file_id.is_none());
        fs::write(&path, b"older output\nlatest!\n").unwrap();
        let first = read_live_file("svc", &path, Some(&waiting.cursor), 8).unwrap();
        assert_eq!(first.state, LiveLogState::Connected);
        assert_eq!(first.text, "latest!\n");
        assert_eq!(first.start_offset, first.total_bytes - 8);
        assert!(!first.has_more);
        let mut append = fs::OpenOptions::new().append(true).open(&path).unwrap();
        append.write_all(b"next\n").unwrap();
        let next = read_live_file("svc", &path, Some(&first.cursor), 8).unwrap();
        assert_eq!(next.text, "next\n");
        assert_eq!(next.start_offset, first.next_offset);
        assert!(!next.reset);
    }

    #[test]
    fn live_file_detects_equal_length_equal_content_rotation_by_identity() {
        let dir = TempDir::new();
        let path = dir.join("rotate.log");
        fs::write(&path, b"same bytes\n").unwrap();
        let first = read_live_file("svc", &path, None, 64).unwrap();
        fs::rename(&path, dir.join("rotate.old")).unwrap();
        let gap = read_live_file("svc", &path, Some(&first.cursor), 64).unwrap();
        assert_eq!(gap.state, LiveLogState::Waiting);
        assert_eq!(gap.cursor, first.cursor);
        fs::write(&path, b"same bytes\n").unwrap();
        let rotated = read_live_file("svc", &path, Some(&gap.cursor), 64).unwrap();
        assert!(rotated.reset);
        assert_eq!(rotated.start_offset, 0);
        assert_eq!(rotated.text, "same bytes\n");
        assert_ne!(rotated.cursor.file_id, first.cursor.file_id);
    }

    #[test]
    fn live_file_detects_copytruncate_even_when_it_regrows_past_the_cursor() {
        use base64::Engine;
        let dir = TempDir::new();
        let path = dir.join("truncate.log");
        fs::write(&path, b"old contents\n").unwrap();
        let first = read_live_file("svc", &path, None, 64).unwrap();
        fs::write(&path, b"completely different and longer output\n").unwrap();
        let changed = read_live_file("svc", &path, Some(&first.cursor), 8).unwrap();
        assert!(changed.reset);
        assert_eq!(changed.cursor.file_id, first.cursor.file_id);
        assert_eq!(changed.start_offset, changed.total_bytes - 8);
        assert_eq!(changed.text, " output\n");
        let anchor = base64::engine::general_purpose::STANDARD
            .decode(changed.cursor.anchor.as_deref().unwrap())
            .unwrap();
        let bytes = fs::read(&path).unwrap();
        assert_eq!(anchor, bytes);
        assert!(anchor.len() <= 64);
        fs::write(&path, b"new").unwrap();
        let shrunk = read_live_file("svc", &path, Some(&changed.cursor), 64).unwrap();
        assert!(shrunk.reset);
        assert_eq!(shrunk.start_offset, 0);
        assert_eq!(shrunk.text, "new");
    }

    #[test]
    fn live_file_caps_initial_tail_and_raw_anchor() {
        use base64::Engine;
        let dir = TempDir::new();
        let path = dir.join("bounded.log");
        let total = MAX_CONTENT_BYTES as u64 * 4;
        File::create(&path).unwrap().set_len(total).unwrap();
        let page = read_live_file("svc", &path, None, usize::MAX).unwrap();
        assert_eq!(page.text.len(), MAX_CONTENT_BYTES);
        assert_eq!(page.start_offset, total - MAX_CONTENT_BYTES as u64);
        assert_eq!(page.next_offset, total);
        assert!(!page.has_more);
        let anchor = base64::engine::general_purpose::STANDARD
            .decode(page.cursor.anchor.as_deref().unwrap())
            .unwrap();
        assert_eq!(anchor, [0; 64]);
        for invalid in 0..4 {
            assert!(read_live_file("svc", &path, None, invalid).is_err());
        }
    }

    #[test]
    fn live_file_pages_and_unfinished_appends_preserve_utf8() {
        let dir = TempDir::new();
        let path = dir.join("utf8-live.log");
        let original = "a中文🙂é\x1b[31m末尾\x1b[0m\n";
        fs::write(&path, original).unwrap();
        for limit in 4..original.len() {
            let mut cursor = read_live_file("svc", &path, None, original.len())
                .unwrap()
                .cursor;
            cursor.offset = 0;
            cursor.anchor = None;
            let mut text = String::new();
            loop {
                let page = read_live_file("svc", &path, Some(&cursor), limit).unwrap();
                assert!(!page.reset);
                assert!(page.next_offset > cursor.offset);
                text.push_str(&page.text);
                cursor = page.cursor;
                if !page.has_more {
                    break;
                }
            }
            assert_eq!(text, original);
        }
        fs::write(&path, b"ok\xe4\xb8").unwrap();
        let first = read_live_file("svc", &path, None, 8).unwrap();
        assert_eq!(first.text, "ok");
        assert_eq!(first.next_offset, 2);
        assert!(!first.has_more);
        let mut append = fs::OpenOptions::new().append(true).open(&path).unwrap();
        append.write_all(b"\xad!").unwrap();
        let completed = read_live_file("svc", &path, Some(&first.cursor), 8).unwrap();
        assert_eq!(completed.text, "中!");
        assert!(!completed.reset);
    }

    #[cfg(windows)]
    #[test]
    fn live_file_reports_an_unreadable_file_and_recovers_when_released() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = TempDir::new();
        let path = dir.join("exclusive.log");
        fs::write(&path, b"retained").unwrap();
        let exclusive = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        let blocked = read_live_file("svc", &path, None, 64).unwrap();
        assert_eq!(blocked.state, LiveLogState::Error);
        assert!(blocked.message.is_some());
        drop(exclusive);
        let connected = read_live_file("svc", &path, Some(&blocked.cursor), 64).unwrap();
        assert_eq!(connected.state, LiveLogState::Connected);
        assert_eq!(connected.text, "retained");
    }

    #[test]
    fn log_content_malformed_continuation_pages_never_replay_acknowledged_bytes() {
        let dir = TempDir::new();
        let path = dir.join("invalid-pages.log");
        let original = b"\x80\x80\x80\x80\x80\x80\x80\x80tail";
        fs::write(&path, original).unwrap();
        let mut cursor = read_live_file("svc", &path, None, 64).unwrap().cursor;
        cursor.offset = 0;
        cursor.anchor = None;
        let mut rebuilt = String::new();
        while cursor.offset < original.len() as u64 {
            let historical = page(&path, cursor.offset, 4);
            let live = read_live_file("svc", &path, Some(&cursor), 4).unwrap();
            assert_eq!(historical.start_offset, cursor.offset);
            assert_eq!(live.start_offset, cursor.offset);
            assert_eq!(historical.next_offset, cursor.offset + 4);
            assert_eq!(live.next_offset, historical.next_offset);
            assert_eq!(live.text, historical.text);
            rebuilt.push_str(&live.text);
            cursor = live.cursor;
        }
        assert_eq!(rebuilt, String::from_utf8_lossy(original));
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
