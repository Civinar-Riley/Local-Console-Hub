//! Service identities belonging to one explicit launcher start.
//!
//! Job membership authorizes the run, but only the configured executable and
//! argument prefix identify its service. A PID file can identify an exact
//! out-of-Job service created after this start; it never adopts an old instance.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::config::{LaunchBehavior, SessionConfig, SessionType};
use crate::process::{self, ExitStatus, ExternalProcess, ProcessIdentity, ProcessReading};

use super::core::split_command;
use super::runtime::{LaunchRuntime, ServiceMember, ServiceState, Timestamp};

struct TrackedMember {
    identity: ProcessIdentity,
    program: PathBuf,
    in_job: bool,
    process: Arc<ExternalProcess>,
}

pub(super) struct ServiceTracking {
    program: Option<PathBuf>,
    args: Vec<String>,
    pid_file: Option<PathBuf>,
    started_ticks: Option<u64>,
    deadline: Instant,
    members: Vec<TrackedMember>,
    snapshot: LaunchRuntime,
    ever_confirmed: bool,
}

impl ServiceTracking {
    /// Prepared before the entry is spawned, including the creation-time lower
    /// bound and the waiting budget. Persistent services and terminals opt out.
    pub(super) fn prepare(config: &SessionConfig, started: Timestamp) -> Option<Self> {
        let launch = config.launch.as_ref()?;
        if config.session_type != SessionType::Service
            || launch.behavior != LaunchBehavior::Launcher
        {
            return None;
        }
        let cwd = config.cwd.as_deref();
        let target = launch.target.as_ref();
        let program = target.and_then(|target| {
            crate::app::recommend::resolve_program(&target.program, cwd.and_then(Path::to_str))
                .and_then(|program| std::fs::canonicalize(program).ok())
        });
        let pid_file = target
            .and_then(|target| target.pid_file.as_ref())
            .map(|file| {
                let path = PathBuf::from(file);
                if path.is_absolute() {
                    path
                } else {
                    cwd.unwrap_or(Path::new(".")).join(path)
                }
            });
        Some(Self {
            program,
            args: target.map(|target| target.args.clone()).unwrap_or_default(),
            pid_file,
            started_ticks: started.filetime_ticks(),
            deadline: Instant::now() + Duration::from_secs(u64::from(launch.wait_seconds)),
            members: Vec::new(),
            snapshot: LaunchRuntime {
                entry_pid: None,
                entry_exit_code: None,
                entry_ended: false,
                service_state: ServiceState::Waiting,
                members: Vec::new(),
                reason: "正在等待本次启动的服务程序和参数得到确认".to_owned(),
                wait_seconds: launch.wait_seconds,
            },
            ever_confirmed: false,
        })
    }

    pub(super) fn set_entry(&mut self, pid: u32) {
        self.snapshot.entry_pid = Some(pid);
    }

    pub(super) fn snapshot(&self) -> LaunchRuntime {
        self.snapshot.clone()
    }

    pub(super) fn was_confirmed(&self) -> bool {
        self.ever_confirmed
    }

    pub(super) fn is_live(&self) -> bool {
        self.snapshot.service_state == ServiceState::Confirmed
            && self
                .members
                .iter()
                .any(|member| !member.process.wait(Duration::ZERO))
    }

    /// Liveness for ownership decisions also covers a failed stop whose
    /// diagnostic state is no longer confirmed.
    pub(super) fn holds_live_process(&self) -> bool {
        self.members
            .iter()
            .any(|member| !member.process.wait(Duration::ZERO))
    }

    /// Stable handles keep creation identities valid for resource and port
    /// attribution, even after the launcher's own process has ended.
    pub(super) fn live_identities(&self) -> Vec<ProcessIdentity> {
        self.members
            .iter()
            .filter(|member| !member.process.wait(Duration::ZERO))
            .map(|member| member.identity)
            .collect()
    }

    pub(super) fn entry_ended(&mut self, exit: Option<ExitStatus>) {
        if let Some(exit) = exit {
            self.snapshot.entry_ended = true;
            self.snapshot.entry_exit_code = exit.code;
        }
    }

    /// The deadline bounds the waiting state, not observation. Keep reading
    /// only this Job and the explicitly named PID file after a timeout.
    pub(super) fn refresh(&mut self, job: Result<Vec<u32>, String>, entry: Option<ExitStatus>) {
        self.entry_ended(entry);
        if self.snapshot.service_state == ServiceState::Exited {
            return;
        }
        let job_empty = job.as_ref().is_ok_and(Vec::is_empty);
        let mut reason = if self.program.is_some() {
            "本次进程组中尚未发现符合程序路径和参数前缀的服务".to_owned()
        } else {
            "无法找到配置的服务程序路径，尚未确认运行对象".to_owned()
        };
        let tree_readable = job.is_ok();
        match job {
            Ok(pids) => {
                for pid in pids {
                    if Some(pid) == self.snapshot.entry_pid {
                        continue;
                    }
                    // The retained handle keeps this PID from being reused;
                    // unchanged members need no repeated command-line read.
                    if self
                        .members
                        .iter()
                        .any(|member| member.identity.pid() == pid)
                    {
                        continue;
                    }
                    if let Err(problem) = self.consider(process::read_process(pid), true) {
                        reason = problem;
                    }
                }
            }
            Err(error) => reason = format!("无法读取本次进程组：{error}"),
        }
        if let Some(path) = &self.pid_file {
            match read_pid_file(path) {
                Ok(pid) if Some(pid) != self.snapshot.entry_pid => {
                    if let Err(problem) = self.consider(process::read_process(pid), false) {
                        reason = format!("PID 文件中的服务尚未确认：{problem}");
                    }
                }
                Ok(_) => reason = "PID 文件指向启动入口，尚未确认实际服务".to_owned(),
                Err(error) => reason = error,
            }
        }
        self.update_members();
        if !self.snapshot.members.is_empty() {
            self.ever_confirmed = true;
            self.snapshot.service_state = ServiceState::Confirmed;
            self.snapshot.reason = format!(
                "已确认本次启动的 {} 个服务进程",
                self.snapshot.members.len()
            );
        } else if self.ever_confirmed && tree_readable {
            self.mark_exited("已确认的服务进程已全部退出");
        } else if Instant::now() >= self.deadline {
            if self.snapshot.entry_ended && job_empty && self.pid_file.is_none() {
                self.mark_exited("等待结束仍未确认服务，启动入口已结束且本次进程组已清空");
            } else {
                // An unreadable Job or unresolved PID-file target is not proof
                // of an exit. Keep its ownership and continue observing.
                self.snapshot.service_state = ServiceState::Unconfirmed;
                self.snapshot.reason = format!(
                    "等待 {} 秒后仍未确认服务：{reason}；请检查配置并手动停止本次运行后再启动",
                    self.snapshot.wait_seconds
                );
            }
        } else {
            self.snapshot.reason = reason;
        }
    }

    fn consider(&mut self, reading: ProcessReading, in_job: bool) -> Result<(), String> {
        let program = self.program.as_ref().ok_or("服务程序路径无法解析")?;
        let identity =
            matching_identity(program, &self.args, self.started_ticks, &reading, !in_job)?;
        if self
            .members
            .iter()
            .any(|member| member.identity == identity)
        {
            return Ok(());
        }
        let process = ExternalProcess::open(identity).map_err(|error| error.to_string())?;
        if process.wait(Duration::ZERO) {
            return Err(format!(
                "进程 {} 已经退出，未确认其为正在运行的服务",
                identity.pid()
            ));
        }
        self.members.push(TrackedMember {
            identity,
            program: reading.image_path.expect("matching_identity checked image"),
            in_job,
            process: Arc::new(process),
        });
        Ok(())
    }

    fn update_members(&mut self) {
        self.snapshot.members = self
            .members
            .iter()
            .filter(|member| !member.process.wait(Duration::ZERO))
            .map(|member| ServiceMember {
                pid: member.identity.pid(),
                created_at: member.identity.created_at().to_string(),
                program: member.program.display().to_string(),
                owned: member.in_job,
            })
            .collect();
    }

    /// The Job stop is a separate barrier. Outside it, only exact confirmed
    /// PID-file targets are authorized, and every one must finish before restart.
    pub(super) fn stop_outside(&self, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        let mut failures = Vec::new();
        for member in self.members.iter().filter(|member| !member.in_job) {
            if let Err(error) = member.process.stop_confirmed(
                member.identity,
                &member.program,
                deadline.saturating_duration_since(Instant::now()),
            ) {
                failures.push(error.to_string());
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(failures.join("; "))
        }
    }

    /// Job accounting can become empty before each process handle is signalled.
    /// Restart also checks those handles, so cross both barriers before success.
    pub(super) fn confirm_exited(&self, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        for member in &self.members {
            if !member
                .process
                .wait(deadline.saturating_duration_since(Instant::now()))
            {
                return Err(format!(
                    "服务进程 {} 尚未确认退出，请重试停止本次运行",
                    member.identity.pid()
                ));
            }
        }
        Ok(())
    }

    pub(super) fn mark_exited(&mut self, reason: &str) {
        self.update_members();
        self.snapshot.service_state = ServiceState::Exited;
        self.snapshot.reason = reason.to_owned();
    }

    /// A launcher returning zero is not the service's exit code. Prefer a
    /// known failure from a member, otherwise retain a known member exit.
    pub(super) fn exit_code(&self) -> Option<u32> {
        let codes: Vec<_> = self
            .members
            .iter()
            .filter(|member| member.process.wait(Duration::ZERO))
            .filter_map(|member| member.process.exit_code())
            .collect();
        codes
            .iter()
            .copied()
            .find(|code| *code != 0)
            .or_else(|| codes.first().copied())
    }
}

fn read_pid_file(path: &Path) -> Result<u32, String> {
    let file = std::fs::File::open(path)
        .map_err(|error| format!("尚未读到 PID 文件 `{}`：{error}", path.display()))?;
    let mut text = String::new();
    file.take(65)
        .read_to_string(&mut text)
        .map_err(|error| format!("无法读取 PID 文件 `{}`：{error}", path.display()))?;
    if text.len() > 64 {
        return Err(format!("PID 文件 `{}` 应只包含一个进程号", path.display()));
    }
    text.trim()
        .parse::<u32>()
        .ok()
        .filter(|pid| *pid != 0)
        .ok_or_else(|| format!("PID 文件 `{}` 没有有效进程号", path.display()))
}

fn matching_identity(
    program: &Path,
    args: &[String],
    started_ticks: Option<u64>,
    reading: &ProcessReading,
    outside: bool,
) -> Result<ProcessIdentity, String> {
    let identity = reading.identity().ok_or("无法读取进程创建时间")?;
    let started = started_ticks.ok_or("无法确定本次启动时间")?;
    if identity.created_at() < started || identity.created_at() == u64::MAX {
        return Err("进程早于本次启动，不能作为本次新服务；已有实例应走外部关联".to_owned());
    }
    let image = reading
        .image_path
        .as_deref()
        .ok_or("无法读取程序完整路径")?;
    if !process::same_image_path(program, image) {
        return Err("程序路径与指定服务不一致".to_owned());
    }
    if outside && args.is_empty() {
        return Err("树外服务需要明确的程序和参数，PID 文件本身不足以确认".to_owned());
    }
    if !args.is_empty() {
        let line = reading.command_line.as_deref().ok_or("无法读取服务参数")?;
        let (_, actual) = split_command(line).map_err(|_| "无法解析服务参数")?;
        if !actual.starts_with(args) {
            return Err("程序参数不符合指定前缀".to_owned());
        }
    }
    Ok(identity)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reading(pid: u32, created: u64, image: &str, args: &str) -> ProcessReading {
        ProcessReading {
            pid,
            created_at: Some(created),
            file_name: "worker.exe".to_owned(),
            image_path: Some(PathBuf::from(image)),
            command_line: Some(format!("\"{image}\" {args}")),
        }
    }

    #[test]
    fn service_match_requires_full_path_time_and_argument_token_prefix() {
        let program = Path::new("C:/app/worker.exe");
        let args = vec![
            "service".to_owned(),
            "--profile".to_owned(),
            "one".to_owned(),
        ];
        let first = reading(
            10,
            101,
            r"C:\app\WORKER.exe",
            "service --profile one --worker 1",
        );
        let second = reading(
            11,
            102,
            "C:/app/worker.exe",
            "service --profile one --worker 2",
        );
        assert!(matching_identity(program, &args, Some(100), &first, false).is_ok());
        assert!(matching_identity(program, &args, Some(100), &second, false).is_ok());
        for wrong in [
            reading(12, 99, "C:/app/worker.exe", "service --profile one"),
            reading(12, 103, "D:/other/worker.exe", "service --profile one"),
            reading(12, 103, "C:/app/worker.exe", "viewer --profile one"),
            reading(12, 103, "C:/app/worker.exe", "service --profile one-more"),
        ] {
            assert!(matching_identity(program, &args, Some(100), &wrong, false).is_err());
        }
    }

    #[test]
    fn pid_file_cannot_confirm_stale_wrong_or_unreadable_identity() {
        let program = Path::new("C:/app/worker.exe");
        let args = vec!["service".to_owned()];
        let current = reading(20, 100, "C:/app/worker.exe", "service");
        assert!(matching_identity(program, &args, Some(100), &current, true).is_ok());
        assert!(matching_identity(program, &[], Some(100), &current, true).is_err());
        assert!(matching_identity(program, &args, None, &current, true).is_err());
        for wrong in [
            ProcessReading {
                created_at: None,
                ..current.clone()
            },
            ProcessReading {
                created_at: Some(99),
                ..current.clone()
            },
            ProcessReading {
                image_path: None,
                ..current.clone()
            },
            ProcessReading {
                image_path: Some(PathBuf::from("D:/app/worker.exe")),
                ..current.clone()
            },
            ProcessReading {
                command_line: None,
                ..current.clone()
            },
            ProcessReading {
                command_line: Some("worker.exe viewer".to_owned()),
                ..current.clone()
            },
        ] {
            assert!(matching_identity(program, &args, Some(100), &wrong, true).is_err());
        }
    }

    #[cfg(windows)]
    #[test]
    fn service_match_resolves_existing_image_short_names_and_directory_aliases() {
        use crate::app::external::native_tests::Fixture;
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

        let fixture = Fixture::new("service-image-path");
        let config = fixture.config();
        let (program, args) = split_command(config.command.as_deref().unwrap()).unwrap();
        // prepare() canonicalizes the target; Windows can report the process
        // image using the launch path's short directory names instead.
        let expected = program.canonicalize().unwrap();
        let input: Vec<u16> = program.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut buffer = vec![0u16; 32_768];
        let size =
            unsafe { GetShortPathNameW(input.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) }
                as usize;
        assert!(
            size > 0 && size < buffer.len(),
            "read the existing image's short path"
        );
        let short = PathBuf::from(std::ffi::OsString::from_wide(&buffer[..size]));
        // Even on volumes without short names, this existing directory alias
        // must resolve to the same image rather than fail a spelling comparison.
        let dotted = program
            .parent()
            .unwrap()
            .join(".")
            .join(program.file_name().unwrap());
        for image in [&program, &short, &dotted] {
            let candidate = reading(10, 101, image.to_str().unwrap(), "-n 120 127.0.0.1");
            for outside in [false, true] {
                assert!(
                    matching_identity(&expected, &args, Some(100), &candidate, outside).is_ok(),
                    "target {} must match image {} (outside={outside})",
                    expected.display(),
                    image.display(),
                );
            }
        }

        let other = Fixture::new("other-service-image");
        let other_config = other.config();
        let (other_program, _) = split_command(other_config.command.as_deref().unwrap()).unwrap();
        for image in [other_program, program.with_file_name("missing.exe")] {
            let candidate = reading(10, 101, image.to_str().unwrap(), "-n 120 127.0.0.1");
            assert_eq!(
                matching_identity(&expected, &args, Some(100), &candidate, false),
                Err("程序路径与指定服务不一致".to_owned()),
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn failed_pid_file_stop_keeps_identity_until_a_verified_exit_barrier() {
        use crate::app::external::native_tests::{Fixture, KillOnDrop};
        use crate::config::{LaunchConfig, ServiceTarget};

        let fixture = Fixture::new("pid-file-stop");
        let mut config = fixture.config();
        let (program, args) = split_command(config.command.as_deref().unwrap()).unwrap();
        config.launch = Some(LaunchConfig {
            behavior: LaunchBehavior::Launcher,
            target: Some(ServiceTarget {
                program: program.display().to_string(),
                args,
                pid_file: None,
            }),
            wait_seconds: 5,
        });
        let mut tracking = ServiceTracking::prepare(&config, Timestamp::now()).unwrap();
        let mut child = KillOnDrop(fixture.start());
        tracking
            .consider(process::read_process(child.pid()), false)
            .unwrap();
        tracking.refresh(Ok(Vec::new()), None);
        assert_eq!(tracking.snapshot.service_state, ServiceState::Confirmed);
        let identity = tracking.members[0].identity;
        let handle = Arc::clone(&tracking.members[0].process);
        tracking.members[0].program = program.with_file_name("wrong.exe");
        assert!(tracking.stop_outside(Duration::from_secs(1)).is_err());
        assert!(child.is_alive());
        assert_eq!(tracking.members[0].identity, identity);
        assert_ne!(tracking.snapshot.service_state, ServiceState::Exited);
        // Restoring the expected executable permits the same retained handle
        // to complete the barrier. A different creation time never does.
        assert!(handle
            .stop_confirmed(
                ProcessIdentity::for_test(identity.pid(), identity.created_at() + 1),
                &program,
                Duration::from_secs(1),
            )
            .is_err());
        assert!(child.is_alive());
        tracking.members[0].program = program;
        tracking.stop_outside(Duration::from_secs(5)).unwrap();
        assert!(handle.wait(Duration::ZERO));
    }

    #[cfg(windows)]
    #[test]
    fn confirmed_job_members_must_signal_before_stop_is_complete() {
        use crate::app::external::native_tests::{Fixture, KillOnDrop};
        use crate::config::{LaunchConfig, ServiceTarget};

        let fixture = Fixture::new("job-member-exit");
        let mut config = fixture.config();
        let (program, args) = split_command(config.command.as_deref().unwrap()).unwrap();
        config.launch = Some(LaunchConfig {
            behavior: LaunchBehavior::Launcher,
            target: Some(ServiceTarget {
                program: program.display().to_string(),
                args,
                pid_file: None,
            }),
            wait_seconds: 5,
        });
        let mut tracking = ServiceTracking::prepare(&config, Timestamp::now()).unwrap();
        let child = KillOnDrop(fixture.start());
        tracking
            .consider(process::read_process(child.pid()), true)
            .unwrap();
        assert!(tracking.confirm_exited(Duration::ZERO).is_err());
        assert!(tracking.holds_live_process());
        let member = &tracking.members[0];
        member
            .process
            .stop_confirmed(member.identity, &member.program, Duration::from_secs(5))
            .unwrap();
        tracking.confirm_exited(Duration::ZERO).unwrap();
        assert!(!tracking.holds_live_process());
    }

    fn waiting_tracking() -> ServiceTracking {
        ServiceTracking {
            program: Some(PathBuf::from("C:/app/worker.exe")),
            args: vec!["service".to_owned()],
            pid_file: None,
            started_ticks: Some(100),
            deadline: Instant::now(),
            members: Vec::new(),
            snapshot: LaunchRuntime {
                entry_pid: Some(1),
                entry_exit_code: None,
                entry_ended: false,
                service_state: ServiceState::Waiting,
                members: Vec::new(),
                reason: String::new(),
                wait_seconds: 1,
            },
            ever_confirmed: false,
        }
    }

    #[test]
    fn timeout_keeps_observing_entry_and_job_until_the_owned_group_is_empty() {
        let mut tracking = waiting_tracking();
        tracking.refresh(Ok(vec![1]), None);
        assert_eq!(tracking.snapshot.service_state, ServiceState::Unconfirmed);
        assert!(!tracking.snapshot.entry_ended);
        assert!(!tracking.is_live());
        assert_eq!(tracking.exit_code(), None);
        tracking.refresh(
            Err("job unavailable after timeout".to_owned()),
            Some(ExitStatus { code: Some(0) }),
        );
        assert_eq!(tracking.snapshot.service_state, ServiceState::Unconfirmed);
        assert!(tracking
            .snapshot
            .reason
            .contains("job unavailable after timeout"));
        assert_eq!(tracking.snapshot.entry_exit_code, Some(0));
        assert!(tracking.snapshot.entry_ended);
        tracking.refresh(Ok(Vec::new()), None);
        assert_eq!(tracking.snapshot.service_state, ServiceState::Exited);
        assert!(tracking.snapshot.reason.contains("未确认服务"));
        assert_eq!(
            tracking.exit_code(),
            None,
            "entry zero is not a service success"
        );
    }

    #[test]
    fn empty_job_with_an_unresolved_pid_file_does_not_claim_service_exit() {
        let mut tracking = waiting_tracking();
        let dir = crate::logging::test_support::TempDir::new();
        tracking.pid_file = Some(dir.join("missing.pid"));
        for _ in 0..2 {
            tracking.refresh(Ok(Vec::new()), Some(ExitStatus { code: Some(0) }));
            assert_eq!(tracking.snapshot.service_state, ServiceState::Unconfirmed);
            assert!(tracking.snapshot.reason.contains("PID 文件"));
        }
    }
}
