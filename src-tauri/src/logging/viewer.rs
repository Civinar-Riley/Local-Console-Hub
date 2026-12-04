//! Bounded, memory-only output of an auxiliary log command. No service
//! lifecycle or persistence decision belongs here.

use crate::session::runtime::Timestamp;

use super::content::{align_utf8_start, complete_utf8_prefix, page_limit};
use super::{
    LiveLogChunk, LiveLogCursor, LiveLogSource, LiveLogState, LogError, Stream, TerminalBuffer,
    DEFAULT_BUFFER_LIMITS,
};

/// Separate from the service's run history; never written to disk or added to
/// the live-log IPC payload.
#[derive(Debug, Clone)]
pub struct ViewerRunRecord {
    pub run_id: String,
    pub started_at: Timestamp,
    pub ended_at: Option<Timestamp>,
    pub exit_code: Option<u32>,
    pub state: LiveLogState,
}

pub struct ViewerOutput {
    pub record: ViewerRunRecord,
    pub message: Option<String>,
    buffer: TerminalBuffer,
    pending: [Vec<u8>; 2],
}

impl ViewerOutput {
    pub fn new(run_id: String) -> Self {
        Self {
            record: ViewerRunRecord {
                run_id,
                started_at: Timestamp::now(),
                ended_at: None,
                exit_code: None,
                state: LiveLogState::Waiting,
            },
            message: None,
            buffer: TerminalBuffer::new(DEFAULT_BUFFER_LIMITS),
            pending: [Vec::new(), Vec::new()],
        }
    }

    pub fn connected(&mut self) {
        self.record.state = LiveLogState::Connected;
    }

    /// Assemble each pipe's partial character before interleaving the streams.
    /// stderr can arrive while stdout holds half of a UTF-8 character.
    pub fn push(&mut self, stream: Stream, bytes: &[u8]) {
        let pending = &mut self.pending[stream_index(stream)];
        pending.extend_from_slice(bytes);
        let complete = complete_utf8_prefix(pending);
        self.buffer.push(stream, &pending[..complete]);
        pending.drain(..complete);
    }

    pub fn drain(&mut self, stream: Stream) {
        let index = stream_index(stream);
        self.buffer.push(stream, &self.pending[index]);
        self.pending[index].clear();
    }

    pub fn finish(&mut self, state: LiveLogState, exit_code: Option<u32>, message: Option<String>) {
        self.record.state = state;
        self.record.ended_at.get_or_insert_with(Timestamp::now);
        self.record.exit_code = exit_code.or(self.record.exit_code);
        self.message = message;
    }

    pub fn read(
        &self,
        session_id: &str,
        cursor: Option<&LiveLogCursor>,
        max_bytes: usize,
    ) -> Result<LiveLogChunk, LogError> {
        let limit = page_limit(max_bytes)?;
        let chunks: Vec<_> = self.buffer.chunks().map(|chunk| chunk.bytes()).collect();
        let retained_bytes = self.buffer.bytes();
        let base = self.buffer.dropped_bytes();
        let total_bytes = base + retained_bytes as u64;
        let reset = cursor.is_some_and(|cursor| {
            cursor.viewer_run_id.as_deref() != Some(self.record.run_id.as_str())
                || cursor.file_id.is_some()
                || cursor.offset < base
                || cursor.offset > total_bytes
        });
        let offset = cursor
            .filter(|_| !reset)
            .map_or(base, |cursor| cursor.offset);
        let mut start = (offset - base) as usize;
        let mut chunk_start = 0;
        for bytes in &chunks {
            let chunk_end = chunk_start + bytes.len();
            if start < chunk_end {
                if start == 0 && base > 0 {
                    // Eviction can cut through a character. Skip only that
                    // retained prefix, never bytes belonging to another pipe.
                    while start < chunk_end && bytes[start - chunk_start] & 0xc0 == 0x80 {
                        start += 1;
                    }
                } else {
                    start = chunk_start + align_utf8_start(bytes, start - chunk_start);
                }
                break;
            }
            chunk_start = chunk_end;
        }
        let end = (start + limit).min(retained_bytes);
        let mut complete_end = start;
        let mut text = String::new();
        chunk_start = 0;
        for bytes in chunks {
            let chunk_end = chunk_start + bytes.len();
            let from = start.max(chunk_start);
            let to = end.min(chunk_end);
            if from < to {
                let page = &bytes[from - chunk_start..to - chunk_start];
                // push commits complete prefixes; drain commits a pipe's final
                // malformed suffix. Decode each committed chunk separately so
                // another pipe can neither complete it nor delay its display.
                let complete = if to == chunk_end {
                    page.len()
                } else {
                    complete_utf8_prefix(page)
                };
                text.push_str(&String::from_utf8_lossy(&page[..complete]));
                complete_end = from + complete;
            }
            if chunk_end >= end {
                break;
            }
            chunk_start = chunk_end;
        }
        let next_offset = base + complete_end as u64;
        Ok(LiveLogChunk {
            session_id: session_id.to_owned(),
            source: LiveLogSource::Command,
            viewer_run_id: Some(self.record.run_id.clone()),
            text,
            start_offset: base + start as u64,
            next_offset,
            total_bytes,
            has_more: complete_end < retained_bytes,
            reset,
            state: self.record.state,
            message: self.message.clone(),
            cursor: LiveLogCursor {
                offset: next_offset,
                viewer_run_id: Some(self.record.run_id.clone()),
                ..LiveLogCursor::default()
            },
        })
    }
}

fn stream_index(stream: Stream) -> usize {
    match stream {
        Stream::Stdout => 0,
        Stream::Stderr => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn viewer_reassembles_utf8_per_pipe_and_preserves_ansi() {
        let mut output = ViewerOutput::new("viewer-a".to_owned());
        output.connected();
        output.push(Stream::Stdout, b"\x1b[31m\xe4\xb8");
        output.push(Stream::Stderr, b"error\n");
        let first = output.read("svc", None, 1024).unwrap();
        assert_eq!(first.text, "\x1b[31merror\n");
        output.push(Stream::Stdout, b"\xad\x1b[0m");
        let next = output.read("svc", Some(&first.cursor), 1024).unwrap();
        assert_eq!(next.text, "中\x1b[0m");
        output.drain(Stream::Stdout);
        output.drain(Stream::Stderr);
        output.finish(LiveLogState::Exited, Some(0), None);
        assert!(output.record.ended_at.is_some());
        assert_eq!(output.record.exit_code, Some(0));
        assert_eq!(
            output.read("svc", None, 1024).unwrap().state,
            LiveLogState::Exited
        );
    }

    #[test]
    fn viewer_pages_are_utf8_complete_and_reset_for_a_new_viewer() {
        let mut output = ViewerOutput::new("new".to_owned());
        let original = "a中文🙂é\x1b[32m末尾\x1b[0m\n";
        output.push(Stream::Stdout, original.as_bytes());
        for limit in 4..original.len() {
            let mut cursor = LiveLogCursor {
                viewer_run_id: Some("old".to_owned()),
                ..LiveLogCursor::default()
            };
            let mut text = String::new();
            loop {
                let page = output.read("svc", Some(&cursor), limit).unwrap();
                assert_eq!(page.reset, cursor.viewer_run_id.as_deref() == Some("old"));
                assert!(page.next_offset > cursor.offset);
                text.push_str(&page.text);
                cursor = page.cursor;
                if !page.has_more {
                    break;
                }
            }
            assert_eq!(text, original);
        }
    }

    #[test]
    fn viewer_evicts_old_bytes_and_lines_and_reports_the_retained_range() {
        let mut output = ViewerOutput::new("bounded".to_owned());
        output.push(Stream::Stdout, b"old\n");
        let before = output.read("svc", None, 1024).unwrap();
        output.push(
            Stream::Stdout,
            &vec![b'a'; DEFAULT_BUFFER_LIMITS.max_bytes * 2],
        );
        let bytes = output
            .read("svc", Some(&before.cursor), usize::MAX)
            .unwrap();
        assert!(bytes.reset);
        assert!(bytes.start_offset > 0);
        assert!(bytes.text.len() <= DEFAULT_BUFFER_LIMITS.max_bytes);
        output.push(
            Stream::Stderr,
            &b"x\n".repeat(DEFAULT_BUFFER_LIMITS.max_lines * 2),
        );
        let lines = output.read("svc", Some(&bytes.cursor), usize::MAX).unwrap();
        assert!(lines.text.bytes().filter(|byte| *byte == b'\n').count() <= 5000);
        assert!(output.buffer.bytes() <= DEFAULT_BUFFER_LIMITS.max_bytes);
    }

    #[test]
    fn viewer_pipe_eof_flushes_its_suffix_without_waiting_for_the_other_pipe() {
        let mut output = ViewerOutput::new("one-pipe-ended".to_owned());
        output.connected();
        output.push(Stream::Stdout, b"out\n\xe4\xb8");
        let before = output.read("svc", None, 64).unwrap();
        assert_eq!(before.text, "out\n");
        output.drain(Stream::Stdout);
        let ended = output.read("svc", Some(&before.cursor), 64).unwrap();
        assert_eq!(ended.text, "\u{fffd}");
        assert_eq!(ended.next_offset, 6);
        assert_eq!(ended.state, LiveLogState::Connected);
        assert!(!ended.has_more);

        // The continuation byte on stderr must not combine with stdout's
        // ended suffix, or make its already acknowledged bytes appear again.
        output.push(Stream::Stderr, b"\xadnext\n");
        let next = output.read("svc", Some(&ended.cursor), 64).unwrap();
        assert_eq!(next.start_offset, ended.next_offset);
        assert_eq!(next.text, "\u{fffd}next\n");
        assert_eq!(next.next_offset, 12);
        let mut cursor = None;
        let mut rebuilt = String::new();
        loop {
            let page = output.read("svc", cursor.as_ref(), 4).unwrap();
            rebuilt.push_str(&page.text);
            let has_more = page.has_more;
            cursor = Some(page.cursor);
            if !has_more {
                break;
            }
        }
        assert_eq!(rebuilt, "out\n\u{fffd}\u{fffd}next\n");
    }

    #[test]
    fn viewer_malformed_continuation_pages_never_replay_acknowledged_bytes() {
        let mut output = ViewerOutput::new("malformed".to_owned());
        let original = b"\x80\x80\x80\x80\x80\x80\x80\x80tail";
        output.push(Stream::Stdout, original);
        let mut cursor = None;
        let mut rebuilt = String::new();
        let mut offset = 0;
        while offset < original.len() as u64 {
            let page = output.read("svc", cursor.as_ref(), 4).unwrap();
            assert_eq!(page.start_offset, offset);
            assert_eq!(page.next_offset, offset + 4);
            rebuilt.push_str(&page.text);
            offset = page.next_offset;
            cursor = Some(page.cursor);
        }
        assert_eq!(rebuilt, String::from_utf8_lossy(original));
    }

    #[test]
    fn viewer_retains_failure_output_and_flushes_a_final_incomplete_character() {
        let mut output = ViewerOutput::new("failed".to_owned());
        output.push(Stream::Stderr, b"denied\n\xe4\xb8");
        assert_eq!(output.read("svc", None, 64).unwrap().text, "denied\n");
        output.drain(Stream::Stderr);
        output.drain(Stream::Stdout);
        output.finish(
            LiveLogState::Error,
            Some(7),
            Some("查看器退出，退出码 7。".to_owned()),
        );
        let page = output.read("svc", None, 64).unwrap();
        assert_eq!(page.state, LiveLogState::Error);
        assert_eq!(page.text, "denied\n\u{fffd}");
        assert_eq!(page.next_offset, 9);
        assert!(!page.has_more);
    }
}
