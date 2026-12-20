// Supervises local compiler and target processes
// Drains bounded output while tracking deadlines and cancellation
// Reaps the owned process group before returning a result

#[cfg(test)]
use std::io::PipeReader;
use std::io::{self, PipeWriter, Read};
use std::os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command};
use std::sync::{
    Arc, OnceLock,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

#[cfg(test)]
use nix::fcntl::SealFlag;
use nix::fcntl::{FcntlArg, OFlag, fcntl};
#[cfg(test)]
use nix::sys::memfd::{MFdFlags, memfd_create};
use nix::sys::wait::{Id, WaitPidFlag, WaitStatus, waitid};

use crate::event_archive::{ArchiveSpool, EVENT_PACKET_BYTES};
use crate::recorder_transport::{Channel, HEADER_BYTES, MAX_SLOTS, SLOT_BYTES};

#[path = "process/runner.rs"]
mod runner;
use runner::run_inner;

#[cfg(target_os = "linux")]
#[path = "process/identity.rs"]
pub(crate) mod identity;

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[path = "process/tasks.rs"]
pub(crate) mod tasks;

#[cfg(not(target_os = "linux"))]
mod identity {
    use std::io;
    use std::os::fd::OwnedFd;
    use std::process::{Child, Command};
    use std::time::{Duration, Instant};

    pub(super) struct Bootstrap;
    impl Bootstrap {
        pub(super) fn install(
            _: &mut Command,
            _: Instant,
            _: Duration,
            _: impl Fn(&OwnedFd),
        ) -> io::Result<Self> {
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "safe process groups require Linux pidfds",
            ))
        }
        pub(super) fn spawn(
            &self,
            _: &mut Command,
            _: Instant,
            _: Duration,
        ) -> io::Result<(Child, OwnedFd, ())> {
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "safe process groups require Linux pidfds",
            ))
        }
    }
    pub(super) fn signal(_: &OwnedFd, _: i32, _: bool) -> io::Result<()> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "safe process groups require Linux pidfds",
        ))
    }
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[path = "process/launch.rs"]
pub(crate) mod launch;

#[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
pub(crate) mod launch {
    pub(crate) struct PreparedLaunch;
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub deadline: Duration,
    pub output_bytes: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Termination {
    Exited(i32),
    Signaled(i32),
    Deadline,
    Canceled,
    Unknown,
}

static CANCELED: OnceLock<Arc<AtomicBool>> = OnceLock::new();
static SIGNAL_INIT: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Registers cancellation handlers for interrupt and termination signals
///
/// # Errors
///
/// Returns an error if a signal handler cannot be registered
pub fn install_signal_handlers() -> io::Result<()> {
    if CANCELED.get().is_some() {
        return Ok(());
    }
    let _guard = SIGNAL_INIT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if CANCELED.get().is_some() {
        return Ok(());
    }
    let canceled = Arc::new(AtomicBool::new(false));
    let sigint = signal_hook::flag::register(signal_hook::consts::SIGINT, Arc::clone(&canceled))?;
    if let Err(error) =
        signal_hook::flag::register(signal_hook::consts::SIGTERM, Arc::clone(&canceled))
    {
        signal_hook::low_level::unregister(sigint);
        return Err(error);
    }
    let _ = CANCELED.set(canceled);
    Ok(())
}

pub fn cancellation_requested() -> bool {
    CANCELED
        .get()
        .is_some_and(|flag| flag.load(Ordering::Relaxed))
}

pub(crate) fn acknowledge_cancellation() {
    if let Some(flag) = CANCELED.get() {
        flag.store(false, Ordering::Relaxed);
    }
}

#[derive(Default, Clone, Copy, PartialEq, Eq)]
pub struct TruncatedStreams(u8);

impl TruncatedStreams {
    const STDOUT: u8 = 1 << 0;
    const STDERR: u8 = 1 << 1;
    const RAW: u8 = 1 << 2;
    const FAILED_CHECKS: u8 = 1 << 3;
    const NATIVE: u8 = 1 << 4;

    const fn has(self, mask: u8) -> bool {
        self.0 & mask != 0
    }

    const fn set(&mut self, mask: u8, value: bool) {
        if value {
            self.0 |= mask;
        } else {
            self.0 &= !mask;
        }
    }

    #[must_use]
    pub const fn stdout(self) -> bool {
        self.has(Self::STDOUT)
    }

    #[must_use]
    pub const fn stderr(self) -> bool {
        self.has(Self::STDERR)
    }

    #[must_use]
    pub const fn raw(self) -> bool {
        self.has(Self::RAW)
    }

    #[must_use]
    pub const fn failed_checks(self) -> bool {
        self.has(Self::FAILED_CHECKS)
    }

    #[must_use]
    pub const fn native(self) -> bool {
        self.has(Self::NATIVE)
    }

    pub(crate) const fn set_stdout(&mut self, value: bool) {
        self.set(Self::STDOUT, value);
    }

    pub(crate) const fn set_stderr(&mut self, value: bool) {
        self.set(Self::STDERR, value);
    }

    pub(crate) const fn set_raw(&mut self, value: bool) {
        self.set(Self::RAW, value);
    }

    pub(crate) const fn set_failed_checks(&mut self, value: bool) {
        self.set(Self::FAILED_CHECKS, value);
    }

    pub(crate) const fn set_native(&mut self, value: bool) {
        self.set(Self::NATIVE, value);
    }
}

impl std::fmt::Debug for TruncatedStreams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TruncatedStreams")
            .field("stdout", &self.stdout())
            .field("stderr", &self.stderr())
            .field("raw", &self.raw())
            .field("failed_checks", &self.failed_checks())
            .field("native", &self.native())
            .finish()
    }
}

#[derive(Debug)]
pub struct Result {
    pub pid: u32,
    pub termination: Termination,
    pub elapsed: Duration,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub raw: Vec<u8>,
    pub failed_checks: Vec<u8>,
    pub native: Vec<u8>,
    pub truncated: TruncatedStreams,
    pub process_boundary_marker: Option<bool>,
    pub(crate) launch_receipt: Option<serde_json::Value>,
    pub(crate) wait_evidence: Option<crate::wait_snapshot::WaitSample>,
}

struct Job(JobState);

enum JobState {
    Live { child: Child, pidfd: OwnedFd },
    Reaped,
}

enum RunPhase {
    Running,
    Draining { stopped_at: Instant },
}

struct Channels<'a> {
    events: EventChannel,
    native: NativeChannel,
    raw_limit: usize,
    native_limit: usize,
    child_fds: (Option<PipeWriter>, OwnedFd, OwnedFd),
    archive: Option<&'a mut ArchiveSpool>,
}

pub struct ArchiveCapture<'a> {
    pub spool: Option<&'a mut ArchiveSpool>,
    pub limit: u64,
}

enum EventChannel {
    Shared(Channel),
    #[cfg(test)]
    Fixture(PipeReader),
}

enum NativeChannel {
    Shared(Channel),
    #[cfg(test)]
    Fixture(std::fs::File),
}

impl Job {
    const fn new(child: Child, pidfd: OwnedFd) -> Self {
        Self(JobState::Live { child, pidfd })
    }

    fn live(&self) -> io::Result<(&Child, &OwnedFd)> {
        match &self.0 {
            JobState::Live { child, pidfd } => Ok((child, pidfd)),
            JobState::Reaped => Err(io::Error::other("child process was already reaped")),
        }
    }

    fn take_pipes(&mut self) -> io::Result<(std::process::ChildStdout, std::process::ChildStderr)> {
        match &mut self.0 {
            JobState::Live { child, .. } => Ok((
                child.stdout.take().expect("piped stdout"),
                child.stderr.take().expect("piped stderr"),
            )),
            JobState::Reaped => Err(io::Error::other("child process was already reaped")),
        }
    }

    fn wait_live(child: &Child, pidfd: &OwnedFd, flags: WaitPidFlag) -> nix::Result<WaitStatus> {
        loop {
            #[cfg(target_os = "linux")]
            let id = Id::PIDFd(pidfd.as_fd());
            #[cfg(not(target_os = "linux"))]
            let id = Id::Pid(nix::unistd::Pid::from_raw(child.id() as i32));
            #[cfg(target_os = "linux")]
            let _ = child;
            match waitid(id, flags) {
                Err(nix::errno::Errno::EINTR) => {}
                other => return other,
            }
        }
    }

    fn observe(&self) -> io::Result<WaitStatus> {
        let (child, pidfd) = self.live()?;
        Self::wait_live(
            child,
            pidfd,
            WaitPidFlag::WEXITED | WaitPidFlag::WNOHANG | WaitPidFlag::WNOWAIT,
        )
        .map_err(io::Error::from)
    }

    fn terminate_live(pidfd: &OwnedFd) -> io::Result<()> {
        let group = Self::ignore_missing(identity::signal(pidfd, nix::libc::SIGKILL, true));
        // The leader may have joined another group after the initial handshake
        let leader = Self::kill_leader_live(pidfd);
        group.and(leader)
    }

    fn kill_leader_live(pidfd: &OwnedFd) -> io::Result<()> {
        Self::ignore_missing(identity::signal(pidfd, nix::libc::SIGKILL, false))
    }

    fn terminate_and_reap(&mut self) -> io::Result<WaitStatus> {
        let (child, pidfd) = self.live()?;
        Self::terminate_live(pidfd)?;
        let status =
            Self::wait_live(child, pidfd, WaitPidFlag::WEXITED).map_err(io::Error::from)?;
        self.0 = JobState::Reaped;
        Ok(status)
    }

    fn ignore_missing(result: io::Result<()>) -> io::Result<()> {
        match result {
            Err(error) if error.raw_os_error() == Some(nix::libc::ESRCH) => Ok(()),
            result => result,
        }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        if let JobState::Live { child, pidfd } = &self.0 {
            let terminated = Self::terminate_live(pidfd);
            let flags = if terminated.is_ok() || Self::kill_leader_live(pidfd).is_ok() {
                WaitPidFlag::WEXITED
            } else {
                // A denied signal must not make error cleanup wait indefinitely
                WaitPidFlag::WEXITED | WaitPidFlag::WNOHANG
            };
            let _ = Self::wait_live(child, pidfd, flags);
            self.0 = JobState::Reaped;
        }
    }
}

fn ensure_waitable_children() -> io::Result<()> {
    let mut action = std::mem::MaybeUninit::<nix::libc::sigaction>::uninit();
    // SAFETY: a null action only reads SIGCHLD settings into the valid output buffer
    if unsafe { nix::libc::sigaction(nix::libc::SIGCHLD, std::ptr::null(), action.as_mut_ptr()) }
        != 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a successful sigaction query initialized the output structure
    let action = unsafe { action.assume_init() };
    if action.sa_sigaction == nix::libc::SIG_IGN || action.sa_flags & nix::libc::SA_NOCLDWAIT != 0 {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Cannot supervise children while SIGCHLD is ignored or SA_NOCLDWAIT is set",
        ));
    }
    Ok(())
}

// Keep pipes nonblocking so an escaped descendant cannot make collection wait forever
fn nonblocking<T: std::os::fd::AsFd>(pipe: &T) -> io::Result<()> {
    let old = fcntl(pipe, FcntlArg::F_GETFL).map_err(io::Error::from)?;
    fcntl(
        pipe,
        FcntlArg::F_SETFL(OFlag::from_bits_truncate(old) | OFlag::O_NONBLOCK),
    )
    .map_err(io::Error::from)?;
    Ok(())
}

fn drain(
    pipe: &mut impl Read,
    target: &mut Vec<u8>,
    limit: usize,
    truncated: &mut bool,
    mut observe: impl FnMut(&[u8]),
) -> io::Result<bool> {
    let mut buffer = [0_u8; EVENT_PACKET_BYTES];
    // Bound each pass to keep checking the clock even when a process floods output
    for _ in 0..64 {
        match pipe.read(&mut buffer) {
            Ok(0) => return Ok(true),
            Ok(count) => {
                observe(&buffer[..count]);
                let keep = count.min(limit.saturating_sub(target.len()));
                target.extend_from_slice(&buffer[..keep]);
                *truncated |= keep < count;
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(false),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok(false)
}

/// Runs one configured command with bounded output and a supervised process group
///
/// # Errors
///
/// Returns an error when the command cannot start or cannot be supervised safely
pub fn run(mut command: Command, limits: Limits, input: Option<&[u8]>) -> io::Result<Result> {
    run_inner(
        &mut command,
        limits,
        input,
        None,
        limits.output_bytes,
        None,
        || {},
    )
}

/// Runs a command with an explicit stderr retention limit.
///
/// # Errors
///
/// Returns an error if spawning, supervising, or collecting output from the command fails.
pub fn run_with_stderr_limit(
    mut command: Command,
    limits: Limits,
    stderr_limit: usize,
) -> io::Result<Result> {
    run_inner(&mut command, limits, None, None, stderr_limit, None, || {})
}

/// Runs a command while capturing its event and native evidence channels
///
/// # Errors
///
/// Returns an error if the command or evidence channels cannot be supervised safely
pub fn run_recorded(
    command: Command,
    limits: Limits,
    raw_limit: usize,
    native_limit: usize,
) -> io::Result<Result> {
    run_recorded_with_archive(
        command,
        limits,
        raw_limit,
        native_limit,
        ArchiveCapture {
            spool: None,
            limit: 0,
        },
        None,
        || {},
    )
}

#[cfg(test)]
fn native_journal() -> io::Result<std::fs::File> {
    let fd = memfd_create(
        "witnesslane-native",
        MFdFlags::MFD_CLOEXEC | MFdFlags::MFD_ALLOW_SEALING,
    )
    .map_err(io::Error::from)?;
    let file = std::fs::File::from(fd);
    // Respect an existing lower limit without changing the target's limit
    let (soft_limit, _) = nix::sys::resource::getrlimit(nix::sys::resource::Resource::RLIMIT_FSIZE)
        .map_err(io::Error::from)?;
    file.set_len(soft_limit.min(128 * 1024 * 1024))?;
    // Seal the sparse file so only this journal has a fixed growth limit
    fcntl(
        &file,
        FcntlArg::F_ADD_SEALS(
            SealFlag::F_SEAL_GROW | SealFlag::F_SEAL_SHRINK | SealFlag::F_SEAL_SEAL,
        ),
    )
    .map_err(io::Error::from)?;
    Ok(file)
}

/// Runs a command while capturing its event, native, archive, and launch-audit channels.
///
/// # Errors
///
/// Returns an error if channel setup, target launch, or process supervision fails.
pub fn run_recorded_with_archive(
    mut command: Command,
    limits: Limits,
    raw_limit: usize,
    native_limit: usize,
    archive: ArchiveCapture<'_>,
    launch: Option<launch::PreparedLaunch>,
    on_started: impl FnOnce(),
) -> io::Result<Result> {
    // Respect a lower inherited file limit without changing the target's limit
    let (soft_limit, _) = nix::sys::resource::getrlimit(nix::sys::resource::Resource::RLIMIT_FSIZE)
        .map_err(io::Error::from)?;
    let available =
        ((soft_limit.saturating_sub(HEADER_BYTES)) / SLOT_BYTES).min(u64::from(MAX_SLOTS));
    let available = u32::try_from(available).map_err(io::Error::other)?;
    let slots = |bytes: u64| -> u32 {
        u32::try_from(bytes.div_ceil(128).max(256))
            .unwrap_or(u32::MAX)
            .min(available)
    };
    let token = *uuid::Uuid::new_v4().as_bytes();
    let event_budget = u64::try_from(raw_limit)
        .unwrap_or(u64::MAX)
        .max(archive.limit);
    let events = Channel::new(token, slots(event_budget))?;
    let native = Channel::new(
        token,
        slots(u64::try_from(native_limit).unwrap_or(u64::MAX)),
    )?;
    let dup_safe = |file: &std::fs::File| -> io::Result<OwnedFd> {
        let mut min = 10;
        loop {
            let raw = fcntl(file, FcntlArg::F_DUPFD_CLOEXEC(min)).map_err(io::Error::from)?;
            // SAFETY: fcntl created this descriptor and no other owner closes it
            let owned = unsafe { OwnedFd::from_raw_fd(raw) };
            // Avoid descriptors reserved for loader-audit handoff in process/launch.rs
            if raw != witnesslane::private::AUDIT_CONTROL_FD
                && raw != witnesslane::private::LOADER_AUDIT_FD
            {
                return Ok(owned);
            }
            min = raw + 1;
        }
    };
    let event_fd = dup_safe(events.file())?;
    let native_fd = dup_safe(native.file())?;
    command.env(
        "WL_OBSERVER_TRANSPORT",
        format!(
            "{}:{}:{}",
            uuid::Uuid::from_bytes(token).simple(),
            event_fd.as_raw_fd(),
            native_fd.as_raw_fd()
        ),
    );
    retain_bootstrap_fds(&mut command, &event_fd, &native_fd);
    run_inner(
        &mut command,
        limits,
        None,
        Some(Channels {
            events: EventChannel::Shared(events),
            native: NativeChannel::Shared(native),
            raw_limit,
            native_limit,
            child_fds: (None, event_fd, native_fd),
            archive: archive.spool,
        }),
        limits.output_bytes,
        launch,
        on_started,
    )
}

/// Exercises the pipe-based recorder collector with synthetic test programs.
///
/// # Errors
///
/// Returns an error if creating test channels or supervising `command` fails.
#[cfg(test)]
pub fn run_recorder_fixture(
    mut command: Command,
    limits: Limits,
    raw_limit: usize,
    native_limit: usize,
) -> io::Result<Result> {
    // Use a POSIX pipe so bounded writes up to PIPE_BUF never interleave across threads
    let (events, child_events) = io::pipe()?;
    let native = native_journal()?;
    // Duplicate above the reserved descriptor numbers so the two dup2 calls cannot overlap
    let event_fd = fcntl(&child_events, FcntlArg::F_DUPFD_CLOEXEC(10)).map_err(io::Error::from)?;
    // SAFETY: fcntl created this descriptor and no other owner closes it
    let event_fd = unsafe { OwnedFd::from_raw_fd(event_fd) };
    let native_fd = fcntl(&native, FcntlArg::F_DUPFD_CLOEXEC(10)).map_err(io::Error::from)?;
    // SAFETY: fcntl created this descriptor and no other owner closes it
    let native_fd = unsafe { OwnedFd::from_raw_fd(native_fd) };
    install_channel_fds(&mut command, &event_fd, &native_fd);
    run_inner(
        &mut command,
        limits,
        None,
        Some(Channels {
            events: EventChannel::Fixture(events),
            native: NativeChannel::Fixture(native),
            raw_limit,
            native_limit,
            child_fds: (Some(child_events), event_fd, native_fd),
            archive: None,
        }),
        limits.output_bytes,
        None,
        || {},
    )
}

fn retain_bootstrap_fds(command: &mut Command, event_fd: &OwnedFd, native_fd: &OwnedFd) {
    let event_raw = event_fd.as_raw_fd();
    let native_raw = native_fd.as_raw_fd();
    let configure = move || {
        // SAFETY: the descriptor owner remains alive through spawn
        if unsafe { nix::libc::fcntl(event_raw, nix::libc::F_SETFD, 0) } < 0
            // SAFETY: the descriptor owner remains alive through spawn
            || unsafe { nix::libc::fcntl(native_raw, nix::libc::F_SETFD, 0) } < 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    };
    // SAFETY: the callback uses only async-signal-safe operations before exec
    unsafe { command.pre_exec(configure) };
}

#[cfg(test)]
fn install_channel_fds(command: &mut Command, event_fd: &OwnedFd, native_fd: &OwnedFd) {
    let event_raw = event_fd.as_raw_fd();
    let native_raw = native_fd.as_raw_fd();
    let configure = move || {
        // SAFETY: the descriptor owner remains alive through spawn
        if unsafe { nix::libc::dup2(event_raw, 3) } < 0
            // SAFETY: the descriptor owner remains alive through spawn
            || unsafe { nix::libc::dup2(native_raw, 4) } < 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    };
    // SAFETY: the callback uses only async-signal-safe operations before exec
    unsafe { command.pre_exec(configure) };
}
