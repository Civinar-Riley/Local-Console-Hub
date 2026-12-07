//! On-demand auxiliary log commands. Their process trees, buffers and run
//! records are separate from Session Core's service runs.

use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::config::LogSource;
use crate::logging::viewer::{ViewerOutput, ViewerRunRecord};
use crate::logging::{
    self, LiveLogChunk, LiveLogCursor, LiveLogSource, LiveLogState, OutputSink, Stream,
    DEFAULT_CONTENT_BYTES,
};
use crate::process::{ManagedProcess, OutputMode, ProcessIdentity, ProcessSpec};
use crate::session::core::{split_command, SessionCore, SessionError};
use crate::session::runtime::{RunId, ServiceState, SessionRuntime};
use crate::session::state::SessionStatus;

const POLL_INTERVAL: Duration = Duration::from_millis(250);
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const HISTORY_LIMIT: usize = 32;

pub struct LogViewerState {
    shared: Arc<Shared>,
    stop: mpsc::Sender<()>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

struct Shared {
    core: SessionCore,
    slots: Mutex<BTreeMap<String, Arc<ViewerSlot>>>,
    shutting_down: AtomicBool,
}

#[derive(Default)]
struct ViewerSlot {
    // Serializes lifecycle operations only. Readers and output pumps never
    // take this lock; no registry/data lock is held during stop or drain.
    operation: Mutex<()>,
    current: Mutex<Option<ViewerRun>>,
    history: Mutex<VecDeque<ViewerRunRecord>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ViewerOwner {
    Owned(RunId),
    External(ProcessIdentity),
}

struct ViewerRun {
    owner: ViewerOwner,
    output: Arc<Mutex<ViewerOutput>>,
    process: Option<ManagedProcess>,
    pumps: Vec<JoinHandle<()>>,
}

struct ViewerSink(Arc<Mutex<ViewerOutput>>);

impl OutputSink for ViewerSink {
    fn take(&self, stream: Stream, bytes: &[u8]) {
        lock(&self.0).push(stream, bytes);
    }
}

impl LogViewerState {
    /// One worker observes all opened viewers. The process layer already owns
    /// each process's exit watcher; only active output streams need pumps.
    pub fn new(core: SessionCore) -> std::io::Result<Self> {
        let shared = Arc::new(Shared {
            core,
            slots: Mutex::new(BTreeMap::new()),
            shutting_down: AtomicBool::new(false),
        });
        let (stop, stopped) = mpsc::channel();
        let worker_shared = Arc::clone(&shared);
        let worker = std::thread::Builder::new()
            .name("lch-log-viewers".to_owned())
            .spawn(move || {
                while matches!(
                    stopped.recv_timeout(POLL_INTERVAL),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    worker_shared.poll();
                }
                worker_shared.close_all();
            })?;
        Ok(Self {
            shared,
            stop,
            worker: Mutex::new(Some(worker)),
        })
    }

    pub fn read(
        &self,
        session_id: &str,
        cursor: Option<&LiveLogCursor>,
        max_bytes: usize,
    ) -> Result<LiveLogChunk, SessionError> {
        const OPERATION: &str = "read_live_log";
        let runtime = self
            .shared
            .core
            .snapshot(session_id)
            .ok_or_else(|| SessionError::unknown_session(session_id, OPERATION))?;
        if runtime.logging.source == LogSource::Command {
            if let Some(slot) = lock(&self.shared.slots).get(session_id).cloned() {
                if let Some(output) = current_output(&slot) {
                    return read_output(&output, session_id, cursor, max_bytes);
                }
            }
            logging::content::page_limit(max_bytes).map_err(|error| {
                SessionError::failed(session_id, OPERATION, error.to_string(), None)
            })?;
            return Ok(closed_chunk(session_id, None));
        }
        let path = self.shared.core.log_file_path(session_id, None)?;
        logging::read_live_file(session_id, &path, cursor, max_bytes)
            .map_err(|error| SessionError::failed(session_id, OPERATION, error.to_string(), None))
    }

    pub fn open(&self, session_id: &str) -> Result<LiveLogChunk, SessionError> {
        const OPERATION: &str = "open_log_viewer";
        if self.shared.shutting_down.load(Ordering::Acquire) {
            return Ok(closed_chunk(
                session_id,
                Some("Hub 正在退出，日志查看器已关闭。"),
            ));
        }
        let slot = lock(&self.shared.slots)
            .entry(session_id.to_owned())
            .or_default()
            .clone();
        let _operation = lock(&slot.operation);
        let config = self
            .shared
            .core
            .session_config(session_id)
            .ok_or_else(|| SessionError::unknown_session(session_id, OPERATION))?;
        if config.logging.source != LogSource::Command {
            return Err(SessionError::unsupported(
                session_id,
                OPERATION,
                "此应用没有配置独立日志命令。",
            ));
        }
        let runtime = self
            .shared
            .core
            .snapshot(session_id)
            .ok_or_else(|| SessionError::unknown_session(session_id, OPERATION))?;
        let owner = match viewer_owner(&runtime, self.shared.core.external_identity(session_id)) {
            Some(owner) => owner,
            None => {
                cleanup_current(
                    &slot,
                    LiveLogState::Closed,
                    Some("所属服务已经结束。".to_owned()),
                )
                .map_err(|message| SessionError::failed(session_id, OPERATION, message, None))?;
                return Ok(closed_chunk(
                    session_id,
                    Some("请先启动服务，再打开日志查看器。"),
                ));
            }
        };
        let active = {
            let current = lock(&slot.current);
            current
                .as_ref()
                .filter(|run| {
                    run.owner == owner
                        && run.process.as_ref().is_some_and(ManagedProcess::is_running)
                        && matches!(
                            lock(&run.output).record.state,
                            LiveLogState::Waiting | LiveLogState::Connected
                        )
                })
                .map(|run| Arc::clone(&run.output))
        };
        if let Some(output) = active {
            return read_output(&output, session_id, None, DEFAULT_CONTENT_BYTES);
        }
        // Clear the old tree before a replacement is allowed. Its data remains
        // readable while the potentially blocking stop and drain happen.
        retire_current(&slot)
            .map_err(|message| SessionError::failed(session_id, OPERATION, message, None))?;
        let previous = lock(&slot.current).take();
        if let Some(previous) = previous {
            let mut history = lock(&slot.history);
            history.push_back(lock(&previous.output).record.clone());
            while history.len() > HISTORY_LIMIT {
                history.pop_front();
            }
        }
        if self.shared.shutting_down.load(Ordering::Acquire) {
            return Ok(closed_chunk(
                session_id,
                Some("Hub 正在退出，日志查看器已关闭。"),
            ));
        }
        let output = Arc::new(Mutex::new(ViewerOutput::new(
            RunId::mint().as_str().to_owned(),
        )));
        *lock(&slot.current) = Some(ViewerRun {
            owner: owner.clone(),
            output: Arc::clone(&output),
            process: None,
            pumps: Vec::new(),
        });
        let spawn = || -> Result<ManagedProcess, String> {
            let command = config
                .logging
                .command
                .as_deref()
                .ok_or_else(|| "没有配置日志查看命令。".to_owned())?;
            let (program, args) = split_command(command)?;
            let cwd = config
                .logging
                .cwd
                .as_ref()
                .map(PathBuf::from)
                .or(config.cwd.clone())
                .ok_or_else(|| "日志查看器没有可用的工作目录。".to_owned())?;
            ManagedProcess::spawn(
                ProcessSpec::new(program, cwd)
                    .with_args(args)
                    .with_env(config.env.clone())
                    .with_output(OutputMode::Capture),
            )
            .map_err(|error| format!("日志查看器启动失败：{error}"))
        };
        match spawn() {
            Ok(process) => {
                let mut pumps = Vec::new();
                if let Some(streams) = process.take_output() {
                    for (stream, reader) in [
                        (Stream::Stdout, streams.stdout),
                        (Stream::Stderr, streams.stderr),
                    ] {
                        if let Some(reader) = reader {
                            let drained = Arc::clone(&output);
                            pumps.push(logging::pump(
                                reader,
                                stream,
                                ViewerSink(Arc::clone(&output)),
                                move || {
                                    lock(&drained).drain(stream);
                                },
                            ));
                        } else {
                            lock(&output).drain(stream);
                        }
                    }
                }
                lock(&output).connected();
                if let Some(run) = lock(&slot.current).as_mut() {
                    run.process = Some(process);
                    run.pumps = pumps;
                }
                // Starting a viewer does not reserve or start a service. If the
                // service changed while spawning, this viewer belongs to the old run.
                if self.shared.owner_changed_or_ended(session_id, &owner) {
                    cleanup_current(
                        &slot,
                        LiveLogState::Closed,
                        Some("所属服务已结束、重新启动或更换了关联实例。".to_owned()),
                    )
                    .map_err(|message| {
                        SessionError::failed(session_id, OPERATION, message, None)
                    })?;
                }
            }
            Err(message) => {
                lock(&output).finish(LiveLogState::Error, None, Some(message));
            }
        }
        read_output(&output, session_id, None, DEFAULT_CONTENT_BYTES)
    }

    /// A delayed close can only stop the exact viewer the caller opened.
    pub fn close(&self, session_id: &str, viewer_run_id: &str) -> Result<(), SessionError> {
        let Some(slot) = lock(&self.shared.slots).get(session_id).cloned() else {
            return Ok(());
        };
        let _operation = lock(&slot.operation);
        let matches = current_output(&slot)
            .is_some_and(|output| lock(&output).record.run_id == viewer_run_id);
        if matches {
            cleanup_current(
                &slot,
                LiveLogState::Closed,
                Some("日志查看器已关闭。".to_owned()),
            )
            .map_err(|message| {
                SessionError::failed(session_id, "close_log_viewer", message, None)
            })?;
        }
        Ok(())
    }

    /// Called both from the real Hub exit event and Drop. No service operation
    /// is performed; only the independent viewer trees are reclaimed.
    pub fn shutdown(&self) {
        self.shared.shutting_down.store(true, Ordering::Release);
        let _ = self.stop.send(());
        let worker = lock(&self.worker).take();
        if let Some(worker) = worker {
            let _ = worker.join();
        }
    }
}

impl Drop for LogViewerState {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl Shared {
    fn owner_changed_or_ended(&self, session_id: &str, owner: &ViewerOwner) -> bool {
        owner_changed_or_ended(
            self.core.snapshot(session_id).as_ref(),
            self.core.external_identity(session_id),
            owner,
        )
    }

    fn poll(&self) {
        let slots: Vec<_> = lock(&self.slots)
            .iter()
            .map(|(id, slot)| (id.clone(), Arc::clone(slot)))
            .collect();
        for (session_id, slot) in slots {
            let Ok(_operation) = slot.operation.try_lock() else {
                continue;
            };
            let observation = {
                let current = lock(&slot.current);
                current.as_ref().map(|run| {
                    (
                        run.owner.clone(),
                        run.process.as_ref().and_then(ManagedProcess::exit_status),
                        lock(&run.output).record.state,
                    )
                })
            };
            let Some((owner, exit, state)) = observation else {
                continue;
            };
            if self.owner_changed_or_ended(&session_id, &owner) {
                if state != LiveLogState::Closed {
                    let _ = cleanup_current(
                        &slot,
                        LiveLogState::Closed,
                        Some("所属服务已结束、重新启动或更换了关联实例。".to_owned()),
                    );
                }
            } else if let Some(exit) = exit {
                let (state, message) = exit_state(exit.code);
                let _ = cleanup_current(&slot, state, Some(message));
            }
        }
    }

    fn close_all(&self) {
        let slots: Vec<_> = lock(&self.slots).values().cloned().collect();
        for slot in slots {
            let _operation = lock(&slot.operation);
            let _ = cleanup_current(
                &slot,
                LiveLogState::Closed,
                Some("Hub 正在退出，日志查看器已关闭。".to_owned()),
            );
        }
    }
}

/// Waiting/unconfirmed launcher ownership and an in-flight stop are not claims
/// that the service has ended. A failed stop must retain its log connection.
/// In particular, a launcher root's exit is never used as the viewer lifetime.
fn owner_ended(runtime: &SessionRuntime) -> bool {
    if matches!(
        runtime.status,
        SessionStatus::Stopped | SessionStatus::Exited
    ) {
        return true;
    }
    if let Some(launch) = &runtime.launch {
        return launch.service_state == ServiceState::Exited;
    }
    runtime.status == SessionStatus::Error && runtime.pid.is_none()
}

fn viewer_owner(
    runtime: &SessionRuntime,
    external: Option<ProcessIdentity>,
) -> Option<ViewerOwner> {
    if owner_ended(runtime) {
        return None;
    }
    if runtime.external {
        external
            .filter(|identity| runtime.pid == Some(identity.pid()))
            .map(ViewerOwner::External)
    } else {
        runtime.run_id.clone().map(ViewerOwner::Owned)
    }
}

fn owner_changed_or_ended(
    runtime: Option<&SessionRuntime>,
    external: Option<ProcessIdentity>,
    owner: &ViewerOwner,
) -> bool {
    runtime
        .and_then(|runtime| viewer_owner(runtime, external))
        .as_ref()
        != Some(owner)
}

fn current_output(slot: &ViewerSlot) -> Option<Arc<Mutex<ViewerOutput>>> {
    lock(&slot.current)
        .as_ref()
        .map(|run| Arc::clone(&run.output))
}

fn read_output(
    output: &Mutex<ViewerOutput>,
    session_id: &str,
    cursor: Option<&LiveLogCursor>,
    max_bytes: usize,
) -> Result<LiveLogChunk, SessionError> {
    lock(output)
        .read(session_id, cursor, max_bytes)
        .map_err(|error| SessionError::failed(session_id, "read_live_log", error.to_string(), None))
}

fn closed_chunk(session_id: &str, message: Option<&str>) -> LiveLogChunk {
    LiveLogChunk::empty(
        session_id,
        LiveLogSource::Command,
        LiveLogState::Closed,
        None,
        message.map(str::to_owned),
    )
}

fn exit_state(code: Option<u32>) -> (LiveLogState, String) {
    match code {
        Some(0) => (
            LiveLogState::Exited,
            "日志查看器已退出（退出码 0）。".to_owned(),
        ),
        Some(code) => (
            LiveLogState::Error,
            format!("日志查看器退出，退出码 {code}。可以重新打开日志查看。"),
        ),
        None => (
            LiveLogState::Exited,
            "日志查看器已退出，未取得退出码。".to_owned(),
        ),
    }
}

/// Keep an already completed run's outcome in its independent memory history.
fn retire_current(slot: &ViewerSlot) -> Result<(), String> {
    let exit = {
        let current = lock(&slot.current);
        let Some(run) = current.as_ref() else {
            return Ok(());
        };
        if run.process.is_none() && run.pumps.is_empty() {
            return Ok(());
        }
        run.process.as_ref().and_then(ManagedProcess::exit_status)
    };
    let (state, message) = match exit {
        Some(exit) => {
            let (state, message) = exit_state(exit.code);
            (state, Some(message))
        }
        None => (LiveLogState::Closed, None),
    };
    cleanup_current(slot, state, message)
}

fn cleanup_current(
    slot: &ViewerSlot,
    state: LiveLogState,
    message: Option<String>,
) -> Result<(), String> {
    let (output, process, mut pumps) = {
        let mut current = lock(&slot.current);
        let Some(run) = current.as_mut() else {
            return Ok(());
        };
        (
            Arc::clone(&run.output),
            run.process.take(),
            std::mem::take(&mut run.pumps),
        )
    };
    // All data locks have been released before touching the process or pipes.
    let exit_code = match process.as_ref().map(ManagedProcess::force_stop).transpose() {
        Ok(report) => report.and_then(|report| report.exit.code),
        Err(error) => {
            let message = format!("日志查看器未能完全结束：{error}");
            if let Some(run) = lock(&slot.current).as_mut() {
                run.process = process;
                run.pumps = pumps;
            }
            lock(&output).finish(LiveLogState::Error, None, Some(message.clone()));
            return Err(message);
        }
    };
    let deadline = Instant::now() + DRAIN_TIMEOUT;
    while pumps.iter().any(|pump| !pump.is_finished()) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    if pumps.iter().any(|pump| !pump.is_finished()) {
        let message = "日志查看器已结束，但输出尚未读取完毕；稍后可重试关闭。".to_owned();
        if let Some(run) = lock(&slot.current).as_mut() {
            run.process = process;
            run.pumps = pumps;
        }
        lock(&output).finish(LiveLogState::Error, exit_code, Some(message.clone()));
        return Err(message);
    }
    for pump in pumps.drain(..) {
        let _ = pump.join();
    }
    lock(&output).finish(state, exit_code, message);
    Ok(())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{
        DisplayMode, EffectiveLogMode, EffectiveLogging, LifecycleOwner, SessionConfig, SessionType,
    };
    use crate::logging::test_support::TempDir;
    use crate::session::core::NoopSink;
    use crate::session::runtime::LaunchRuntime;

    fn logging() -> EffectiveLogging {
        EffectiveLogging {
            mode: EffectiveLogMode::Off,
            source: LogSource::Command,
            external_path: None,
            command: Some("viewer".to_owned()),
            cwd: None,
        }
    }

    fn config(cwd: PathBuf) -> SessionConfig {
        SessionConfig {
            id: "svc".to_owned(),
            name: "Service".to_owned(),
            session_type: SessionType::Service,
            cwd: Some(cwd),
            command: Some("service".to_owned()),
            url: None,
            port: None,
            purpose: None,
            close_impact: None,
            shell: None,
            initial_command: None,
            display: DisplayMode::Internal,
            lifecycle: LifecycleOwner::Managed,
            launch: None,
            retry: None,
            env: std::collections::BTreeMap::new(),
            logging: logging(),
        }
    }

    #[test]
    fn unopened_viewer_read_and_open_of_a_stopped_service_never_start_the_service() {
        let dir = TempDir::new();
        let core = SessionCore::new(Arc::new(NoopSink));
        core.register(config(dir.path().to_path_buf())).unwrap();
        let viewers = LogViewerState::new(core.clone()).unwrap();
        let page = viewers.read("svc", None, 64).unwrap();
        assert_eq!(page.state, LiveLogState::Closed);
        assert_eq!(page.source, LiveLogSource::Command);
        assert!(page.viewer_run_id.is_none());
        assert!(page.cursor.file_id.is_none());
        assert!(page.cursor.anchor.is_none());
        assert!(page.text.is_empty());
        assert_eq!(viewers.open("svc").unwrap().state, LiveLogState::Closed);
        let status = core.log_status("svc").unwrap();
        assert_eq!(status.source, LogSource::Command);
        assert_eq!(status.state, logging::LogState::Off);
        assert!(status.log_file.is_none());
        assert!(!status.log_file_present);
        assert!(status.external_log.is_none());
        let historical = core.read_log_content("svc", None, 0, 64).unwrap_err();
        assert_eq!(historical.operation, "read_log_content");
        assert_eq!(
            historical.kind,
            crate::session::core::SessionErrorKind::Failed
        );
        assert!(core.snapshot("svc").unwrap().run_id.is_none());
        assert!(core.snapshot("svc").unwrap().pid.is_none());
        viewers.close("svc", "never-opened").unwrap();
    }

    #[test]
    fn viewer_owner_lifetime_ignores_launcher_exit_and_waiting_state() {
        let owner = RunId::mint();
        let mut runtime = SessionRuntime::stopped("svc", logging());
        runtime.run_id = Some(owner.clone());
        runtime.status = SessionStatus::Starting;
        runtime.launch = Some(LaunchRuntime {
            entry_pid: None,
            entry_exit_code: Some(0),
            entry_ended: true,
            service_state: ServiceState::Waiting,
            members: Vec::new(),
            reason: "waiting for the service".to_owned(),
            wait_seconds: 30,
        });
        for state in [
            ServiceState::Waiting,
            ServiceState::Unconfirmed,
            ServiceState::Confirmed,
        ] {
            runtime.launch.as_mut().unwrap().service_state = state;
            for status in [
                SessionStatus::Starting,
                SessionStatus::Running,
                SessionStatus::Error,
            ] {
                runtime.status = status;
                assert!(!owner_changed_or_ended(
                    Some(&runtime),
                    None,
                    &ViewerOwner::Owned(owner.clone())
                ));
            }
        }
        runtime.launch.as_mut().unwrap().service_state = ServiceState::Exited;
        assert!(owner_changed_or_ended(
            Some(&runtime),
            None,
            &ViewerOwner::Owned(owner.clone())
        ));
        runtime.launch.as_mut().unwrap().service_state = ServiceState::Confirmed;
        runtime.status = SessionStatus::Stopping;
        assert!(!owner_changed_or_ended(
            Some(&runtime),
            None,
            &ViewerOwner::Owned(owner.clone())
        ));
        runtime.status = SessionStatus::Running;
        runtime.run_id = Some(RunId::mint());
        assert!(owner_changed_or_ended(
            Some(&runtime),
            None,
            &ViewerOwner::Owned(owner.clone())
        ));
        assert!(owner_changed_or_ended(
            None,
            None,
            &ViewerOwner::Owned(owner.clone())
        ));
        runtime.launch = None;
        runtime.status = SessionStatus::Error;
        runtime.pid = None;
        assert!(owner_ended(&runtime));
    }

    #[test]
    fn viewer_keeps_following_during_a_stop_and_after_a_failed_stop() {
        let owner = RunId::mint();
        let mut runtime = SessionRuntime::stopped("svc", logging());
        runtime.run_id = Some(owner.clone());
        runtime.pid = Some(42);
        let owner = ViewerOwner::Owned(owner);
        for status in [SessionStatus::Stopping, SessionStatus::Error] {
            runtime.status = status;
            assert!(!owner_changed_or_ended(Some(&runtime), None, &owner));
        }
        runtime.status = SessionStatus::Exited;
        assert!(owner_changed_or_ended(Some(&runtime), None, &owner));
    }

    #[test]
    fn external_viewer_owner_requires_the_exact_confirmed_identity() {
        let identity = ProcessIdentity::for_test(42, 100);
        let mut runtime = SessionRuntime::stopped("svc", logging());
        runtime.status = SessionStatus::Running;
        runtime.external = true;
        runtime.pid = Some(identity.pid());
        let owner = ViewerOwner::External(identity);
        assert_eq!(viewer_owner(&runtime, Some(identity)), Some(owner.clone()));
        assert!(runtime.run_id.is_none());
        assert!(!owner_changed_or_ended(
            Some(&runtime),
            Some(identity),
            &owner
        ));
        assert!(owner_changed_or_ended(Some(&runtime), None, &owner));
        let reused = ProcessIdentity::for_test(identity.pid(), identity.created_at() + 1);
        assert!(owner_changed_or_ended(Some(&runtime), Some(reused), &owner));
        runtime.pid = Some(43);
        assert!(viewer_owner(&runtime, Some(identity)).is_none());
        runtime.pid = Some(identity.pid());
        runtime.external = false;
        runtime.run_id = Some(RunId::mint());
        assert!(owner_changed_or_ended(
            Some(&runtime),
            Some(identity),
            &owner
        ));
        runtime.external = true;
        runtime.status = SessionStatus::Exited;
        assert!(viewer_owner(&runtime, Some(identity)).is_none());
    }

    #[cfg(windows)]
    mod windows {
        use super::*;
        use std::fs;
        use std::io::Write;

        struct Fixture {
            viewers: LogViewerState,
            core: SessionCore,
            dir: TempDir,
        }

        impl Fixture {
            fn new(viewer: &str) -> Self {
                let dir = TempDir::new();
                fs::write(dir.join("viewer-test-fixture"), b"test").unwrap();
                let mut config = config(dir.path().to_path_buf());
                config.command = Some(child_command("fixture_service"));
                config.logging.command = Some(viewer.to_owned());
                let core = SessionCore::new(Arc::new(NoopSink));
                core.register(config).unwrap();
                let viewers = LogViewerState::new(core.clone()).unwrap();
                core.start("svc").unwrap();
                let fixture = Self { viewers, core, dir };
                wait_until(|| fs::read(fixture.dir.join("service-starts")).is_ok());
                fixture
            }

            fn page(&self) -> LiveLogChunk {
                self.viewers
                    .read("svc", None, DEFAULT_CONTENT_BYTES)
                    .unwrap()
            }

            fn wait_state(&self, state: LiveLogState) -> LiveLogChunk {
                wait_until(|| self.page().state == state);
                self.page()
            }
        }

        impl Drop for Fixture {
            fn drop(&mut self) {
                self.viewers.shutdown();
                let _ = self.core.force_stop("svc");
            }
        }

        fn child_command(test: &str) -> String {
            format!(
                "\"{}\" --exact app::log_viewer::tests::windows::{test} --ignored --nocapture",
                std::env::current_exe().unwrap().display()
            )
        }

        fn wait_until(mut predicate: impl FnMut() -> bool) {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !predicate() {
                assert!(
                    Instant::now() < deadline,
                    "timed out waiting for the viewer"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        fn fixture_enabled() -> bool {
            std::env::current_dir()
                .unwrap()
                .join("viewer-test-fixture")
                .is_file()
        }

        fn stay_alive() {
            loop {
                std::thread::sleep(Duration::from_secs(1));
            }
        }

        // These entry points run only in an explicit subprocess and a private
        // fixture directory. Including ignored tests in another run is a no-op.
        #[test]
        #[ignore = "subprocess fixture"]
        fn fixture_service() {
            if !fixture_enabled() {
                return;
            }
            let mut starts = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open("service-starts")
                .unwrap();
            starts.write_all(b"start\n").unwrap();
            drop(starts);
            stay_alive();
        }

        #[test]
        #[ignore = "subprocess fixture"]
        fn fixture_streams() {
            if !fixture_enabled() {
                return;
            }
            let mut stdout = std::io::stdout();
            let mut stderr = std::io::stderr();
            stdout.write_all(b"viewer-out\n\xe4\xb8").unwrap();
            stdout.flush().unwrap();
            stderr.write_all(b"viewer-err\n").unwrap();
            stderr.flush().unwrap();
            std::thread::sleep(Duration::from_millis(50));
            stdout.write_all(b"\xad\n").unwrap();
            stdout.flush().unwrap();
            stay_alive();
        }

        #[test]
        #[ignore = "subprocess fixture"]
        fn fixture_exit() {
            if !fixture_enabled() {
                return;
            }
            std::io::stdout().write_all(b"final stdout\n").unwrap();
            std::io::stderr().write_all(b"final stderr\n").unwrap();
            std::io::stdout().flush().unwrap();
            std::io::stderr().flush().unwrap();
            std::process::exit(0);
        }

        #[test]
        #[ignore = "subprocess fixture"]
        fn fixture_failure() {
            if !fixture_enabled() {
                return;
            }
            std::io::stderr()
                .write_all(b"viewer connection failed\n")
                .unwrap();
            std::io::stderr().flush().unwrap();
            std::process::exit(7);
        }

        #[test]
        fn viewer_reopen_and_old_close_never_restart_or_stop_the_service() {
            let fixture = Fixture::new(&child_command("fixture_streams"));
            let service = fixture.core.snapshot("svc").unwrap();
            let status = fixture.core.log_status("svc").unwrap();
            assert_eq!(status.source, LogSource::Command);
            assert!(status.log_file.is_none());
            assert!(!status.log_file_present);
            let history_error = fixture
                .core
                .read_log_content("svc", service.run_id.as_ref().map(RunId::as_str), 0, 64)
                .unwrap_err();
            assert_eq!(history_error.operation, "read_log_content");
            assert_eq!(
                history_error.kind,
                crate::session::core::SessionErrorKind::Failed
            );
            let first = fixture.viewers.open("svc").unwrap();
            let first_id = first.viewer_run_id.unwrap();
            let again = fixture.viewers.open("svc").unwrap();
            assert_eq!(again.viewer_run_id.as_deref(), Some(first_id.as_str()));
            wait_until(|| {
                let text = fixture.page().text;
                text.contains("viewer-out") && text.contains("viewer-err") && text.contains('中')
            });
            assert!(!fixture.page().text.contains('\u{fffd}'));
            fixture.viewers.close("svc", &first_id).unwrap();
            assert_eq!(fixture.page().state, LiveLogState::Closed);
            assert!(fixture.page().text.contains("viewer-out"));
            assert_eq!(fixture.core.snapshot("svc").unwrap().run_id, service.run_id);
            assert_eq!(
                fixture.core.snapshot("svc").unwrap().status,
                SessionStatus::Running
            );
            let replacement = fixture.viewers.open("svc").unwrap();
            assert_ne!(
                replacement.viewer_run_id.as_deref(),
                Some(first_id.as_str())
            );
            fixture.viewers.close("svc", &first_id).unwrap();
            assert_eq!(fixture.page().viewer_run_id, replacement.viewer_run_id);
            assert_eq!(fixture.page().state, LiveLogState::Connected);
            fixture.viewers.shutdown();
            assert_eq!(fixture.page().state, LiveLogState::Closed);
            assert_eq!(fixture.core.snapshot("svc").unwrap().run_id, service.run_id);
            assert_eq!(
                fixture.core.snapshot("svc").unwrap().status,
                SessionStatus::Running
            );
            assert_eq!(
                fs::read(fixture.dir.join("service-starts")).unwrap(),
                b"start\n"
            );
        }

        #[test]
        fn external_service_viewer_follows_association_without_granting_service_stop() {
            use crate::app::{activation, external::native_tests::Fixture as ExternalFixture};
            use crate::config::{LaunchBehavior, LaunchConfig, ServiceTarget};

            let dir = TempDir::new();
            fs::write(dir.join("viewer-test-fixture"), b"test").unwrap();
            let external = ExternalFixture::new("external-viewer");
            let mut first = external.start_listed();
            let mut config = external.config();
            let (program, args) = split_command(config.command.as_deref().unwrap()).unwrap();
            config.id = "svc".to_owned();
            config.display = DisplayMode::Internal;
            config.lifecycle = LifecycleOwner::Managed;
            config.launch = Some(LaunchConfig {
                behavior: LaunchBehavior::Launcher,
                target: Some(ServiceTarget {
                    program: program.display().to_string(),
                    args,
                    pid_file: None,
                }),
                wait_seconds: 5,
            });
            config.logging = logging();
            config.logging.command = Some(child_command("fixture_streams"));
            config.logging.cwd = Some(dir.path().display().to_string());
            let core = SessionCore::without_listener();
            core.register(config).unwrap();
            let associated = activation::open(&core, "svc").unwrap();
            assert!(associated.activation.runtime.external);
            assert!(associated.activation.runtime.run_id.is_none());
            let viewers = LogViewerState::new(core.clone()).unwrap();
            let opened = viewers.open("svc").unwrap();
            let first_viewer = opened.viewer_run_id.unwrap();
            assert_eq!(opened.state, LiveLogState::Connected);
            wait_until(|| {
                viewers
                    .read("svc", None, DEFAULT_CONTENT_BYTES)
                    .unwrap()
                    .text
                    .contains("viewer-out")
            });
            assert_eq!(
                viewers.open("svc").unwrap().viewer_run_id.as_deref(),
                Some(first_viewer.as_str())
            );
            assert!(core.force_stop("svc").is_err());
            assert!(core.restart("svc").is_err());
            viewers.close("svc", &first_viewer).unwrap();
            assert!(first.is_alive());
            let replacement = viewers.open("svc").unwrap().viewer_run_id.unwrap();
            assert_ne!(replacement, first_viewer);
            let slot = lock(&viewers.shared.slots).get("svc").unwrap().clone();
            let mut second = external.start_listed();
            let identity = crate::process::read_process(second.pid())
                .identity()
                .unwrap();
            core.release_adopted("svc").unwrap();
            activation::associate(&core, "svc", identity.pid(), identity.created_at()).unwrap();
            wait_until(|| {
                let current = lock(&slot.current);
                let run = current.as_ref().unwrap();
                run.process.is_none() && lock(&run.output).record.state == LiveLogState::Closed
            });
            assert_eq!(core.external_identity("svc"), Some(identity));
            assert!(first.is_alive());
            assert!(second.is_alive());
            let released = viewers.open("svc").unwrap();
            assert_ne!(
                released.viewer_run_id.as_deref(),
                Some(replacement.as_str())
            );
            core.release_adopted("svc").unwrap();
            wait_until(|| {
                let current = lock(&slot.current);
                let run = current.as_ref().unwrap();
                run.process.is_none() && lock(&run.output).record.state == LiveLogState::Closed
            });
            assert!(
                second.is_alive(),
                "releasing an association closes only its viewer"
            );
            activation::associate(&core, "svc", identity.pid(), identity.created_at()).unwrap();
            assert!(viewers.open("svc").unwrap().viewer_run_id.is_some());
            drop(second);
            wait_until(|| {
                let current = lock(&slot.current);
                let run = current.as_ref().unwrap();
                run.process.is_none() && lock(&run.output).record.state == LiveLogState::Closed
            });
            assert!(core.external_identity("svc").is_none());
            assert!(core.snapshot("svc").unwrap().run_id.is_none());
            assert!(first.is_alive());
        }

        #[test]
        fn viewer_natural_exit_and_failure_keep_output_and_service_running() {
            for (child, state, code, text) in [
                ("fixture_exit", LiveLogState::Exited, 0, "final stdout"),
                (
                    "fixture_failure",
                    LiveLogState::Error,
                    7,
                    "viewer connection failed",
                ),
            ] {
                let fixture = Fixture::new(&child_command(child));
                let service_run = fixture.core.snapshot("svc").unwrap().run_id;
                fixture.viewers.open("svc").unwrap();
                let page = fixture.wait_state(state);
                assert!(page.text.contains(text));
                if code == 0 {
                    assert!(page.text.contains("final stderr"));
                }
                let slot = lock(&fixture.viewers.shared.slots)
                    .get("svc")
                    .unwrap()
                    .clone();
                let output = current_output(&slot).unwrap();
                assert_eq!(lock(&output).record.exit_code, Some(code));
                assert!(lock(&output).record.ended_at.is_some());
                fixture.viewers.open("svc").unwrap();
                assert_eq!(lock(&slot.history).back().unwrap().state, state);
                assert_eq!(lock(&slot.history).back().unwrap().exit_code, Some(code));
                assert_eq!(fixture.core.snapshot("svc").unwrap().run_id, service_run);
                assert_eq!(
                    fixture.core.snapshot("svc").unwrap().status,
                    SessionStatus::Running
                );
            }
        }

        #[test]
        fn viewer_spawn_failure_is_readable_without_touching_the_service() {
            let fixture = Fixture::new("lch-nonexistent-log-viewer.exe");
            let run = fixture.core.snapshot("svc").unwrap().run_id;
            let opened = fixture.viewers.open("svc").unwrap();
            assert_eq!(opened.state, LiveLogState::Error);
            assert!(opened.viewer_run_id.is_some());
            assert!(opened.message.is_some());
            assert_eq!(fixture.page().state, LiveLogState::Error);
            assert_eq!(fixture.core.snapshot("svc").unwrap().run_id, run);
            assert_eq!(
                fixture.core.snapshot("svc").unwrap().status,
                SessionStatus::Running
            );
        }

        #[test]
        fn viewer_is_cleaned_up_after_service_restart_without_ui_reads() {
            let fixture = Fixture::new(&child_command("fixture_streams"));
            let old = fixture.viewers.open("svc").unwrap().viewer_run_id.unwrap();
            let slot = lock(&fixture.viewers.shared.slots)
                .get("svc")
                .unwrap()
                .clone();
            fixture.core.force_stop("svc").unwrap();
            fixture.core.start("svc").unwrap();
            wait_until(|| {
                let current = lock(&slot.current);
                let run = current.as_ref().unwrap();
                run.process.is_none() && lock(&run.output).record.state == LiveLogState::Closed
            });
            let next = fixture.viewers.open("svc").unwrap();
            assert_ne!(next.viewer_run_id.as_deref(), Some(old.as_str()));
            fixture.viewers.close("svc", &old).unwrap();
            assert_eq!(fixture.page().state, LiveLogState::Connected);
        }
    }
}
