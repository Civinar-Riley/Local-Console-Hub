//! Terminal commands (`docs/MVP_IMPLEMENTATION_SPEC.md` §6, §9; T07 #8).
//!
//! Three named operations, each one thing a terminal view does: read what it
//! needs to render a session's stream, type into it, and tell it how large the
//! view is. Like every other command here they are thin entry points onto
//! Session Core — no terminal state lives in this layer, so the window, the
//! tray and a future scheduler all act on the same truth.
//!
//! ## Why input and output travel base64-encoded
//!
//! A terminal's bytes are not text. A read from the console host can split a
//! multi-byte character, and both directions have to survive that: input
//! arrives as bytes the view decoded from a keystroke or a paste, and output
//! arrives as bytes the console produced. JSON has no byte string, and a
//! number array would triple the size of the high-volume output spec §14 is
//! about, so base64 is the transport.
//!
//! Output reaches the view as an event rather than a return value: a terminal
//! streams, and a command that returned output would be a poll. The
//! `terminal-output` payload carries the same batches
//! [`TerminalAttachment`] hands over, which is what lets a view attach to a
//! session that is already running without losing or repeating a byte.

use base64::Engine;
use tauri::State;

use crate::session::core::{SessionCore, SessionError, SessionErrorKind};
use crate::session::terminal::TerminalAttachment;

/// Everything a terminal view needs to render a session's stream from now on.
///
/// Answers for a session that is not running too, with the scrollback the last
/// run left behind: the view shows that under its "not running" state rather
/// than pretending there is nothing to see.
#[tauri::command]
pub fn attach_terminal(
    core: State<'_, SessionCore>,
    session_id: String,
) -> Result<TerminalAttachment, SessionError> {
    core.terminal_attachment(&session_id)
}

/// Send input to a session's terminal. Submission runs synchronously in IPC
/// arrival order; only waiting for the write receipt moves to the async runtime.
/// A plain async command would submit in task scheduling order instead.
///
/// `data` is base64-encoded bytes: keystrokes, a paste, or Ctrl+C (`0x03`).
/// Closing the session remains `stop_session` (spec §7).
pub fn terminal_write<R: tauri::Runtime>(invoke: tauri::ipc::Invoke<R>) -> bool {
    use tauri::ipc::{CommandArg, CommandItem, Invoke, InvokeError};

    let Invoke {
        message,
        resolver,
        acl,
    } = invoke;
    let submitted = (|| {
        let argument = |key| CommandItem {
            plugin: None,
            name: "terminal_write",
            key,
            message: &message,
            acl: &acl,
        };
        let core = State::<'_, SessionCore>::from_command(argument("core"))?;
        let session_id = String::from_command(argument("sessionId"))?;
        let data = String::from_command(argument("data"))?;
        let pending = submit_input(&core, &session_id, &data).map_err(InvokeError::from)?;
        Ok::<_, InvokeError>((session_id, pending))
    })();

    match submitted {
        Ok((session_id, pending)) => resolver.respond_async(async move {
            pending.await.map_err(|error| {
                InvokeError::from(SessionError::failed(
                    &session_id,
                    "terminal_write",
                    error.to_string(),
                    None,
                ))
            })
        }),
        Err(error) => resolver.invoke_error(error),
    }
    true
}

// Keep the normal generate_handler! registration while using Tauri's public
// InvokeResolver API for a synchronous submit plus an asynchronous response.
// #[command(async)] defers submission too and cannot preserve input order.
#[doc(hidden)]
#[macro_export]
macro_rules! __cmd__terminal_write {
    ($path:path, $invoke:ident) => {
        $path($invoke)
    };
}

#[doc(hidden)]
#[macro_export]
macro_rules! __tauri_command_name_terminal_write {
    () => {
        "terminal_write"
    };
}

pub use {__cmd__terminal_write, __tauri_command_name_terminal_write};

fn submit_input(
    core: &SessionCore,
    session_id: &str,
    data: &str,
) -> Result<crate::pty::PendingInput, SessionError> {
    const OPERATION: &str = "terminal_write";
    // Refuse oversized base64 before allocating a decoded copy. The PTY queue
    // applies the same 1 MiB bound to native callers and total pending bytes.
    const MAX_ENCODED_INPUT: usize = 1_398_104;
    if data.len() > MAX_ENCODED_INPUT {
        return Err(SessionError::failed(
            session_id,
            OPERATION,
            "terminal input exceeds the 1 MiB limit; paste smaller pieces",
            None,
        ));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|error| SessionError {
            kind: SessionErrorKind::Failed,
            session_id: session_id.to_owned(),
            operation: OPERATION.to_owned(),
            message: format!("the input sent to `{session_id}` is not base64-encoded: {error}"),
            from: None,
        })?;

    core.terminal_write_pending(session_id, &bytes)
}

/// Tell a session's terminal how large its view is.
///
/// A live terminal is resized; one that is not running remembers the size for
/// its next start, so a shell is born at the geometry its view has already
/// measured rather than at a default it will immediately leave.
#[tauri::command]
pub fn terminal_resize(
    core: State<'_, SessionCore>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), SessionError> {
    core.terminal_resize(&session_id, cols, rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_or_oversized_terminal_input_is_rejected_before_submission() {
        let core = SessionCore::without_listener();
        let malformed = submit_input(&core, "missing", "not valid base64!").unwrap_err();
        assert!(malformed.message.contains("not base64-encoded"));
        let oversized = submit_input(&core, "missing", &"A".repeat(1_398_108)).unwrap_err();
        assert!(oversized.message.contains("1 MiB limit"));
        let valid = submit_input(&core, "missing", "eA==").unwrap_err();
        assert_eq!(valid.kind, SessionErrorKind::UnknownSession);
    }
}
