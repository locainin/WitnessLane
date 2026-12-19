// Supervises one auditor child with bounded output and pinned process identity
// Keeps linker cleanup independent of the recorder and launch machinery

#[path = "../process/identity.rs"]
mod identity;

use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::{
    Arc, OnceLock,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

use nix::errno::Errno;
use nix::fcntl::{FcntlArg, OFlag, fcntl};
use nix::poll::{PollFd, PollFlags, poll};
use nix::sys::wait::{Id, WaitPidFlag, WaitStatus, waitid};

const FILE_LIMIT: u64 = 64 * 1024 * 1024;
static CANCELED: OnceLock<Result<Arc<AtomicBool>, String>> = OnceLock::new();

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Termination {
    Exited(i32),
    Signaled(i32),
    Deadline,
    Canceled,
    Unknown,
}

pub struct Output {
    pub termination: Termination,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

pub struct Request<'a> {
    pub executable: &'a File,
    pub arg0: &'a OsStr,
    pub args: &'a [OsString],
    pub keep_fds: &'a [BorrowedFd<'a>],
    pub deadline: Duration,
    pub output_limit: usize,
}

fn install_cancellation() -> io::Result<()> {
    let state = CANCELED.get_or_init(|| {
        let flag = Arc::new(AtomicBool::new(false));
        let sigint = signal_hook::flag::register(signal_hook::consts::SIGINT, Arc::clone(&flag))
            .map_err(|error| error.to_string())?;
        if let Err(error) =
            signal_hook::flag::register(signal_hook::consts::SIGTERM, Arc::clone(&flag))
        {
            signal_hook::low_level::unregister(sigint);
            return Err(error.to_string());
        }
        Ok(flag)
    });
    state
        .as_ref()
        .map(|_| ())
        .map_err(|message| io::Error::other(message.clone()))
}

pub fn cancellation_requested() -> bool {
    CANCELED
        .get()
        .and_then(|state| state.as_ref().ok())
        .is_some_and(|flag| flag.load(Ordering::Relaxed))
}

struct Job(Child, OwnedFd, bool);

impl Job {
    fn wait(&self, flags: WaitPidFlag) -> nix::Result<WaitStatus> {
        loop {
            match waitid(Id::PIDFd(self.1.as_fd()), flags) {
                Err(nix::errno::Errno::EINTR) => {}
                result => return result,
            }
        }
    }
    fn signal(&self, group: bool) -> io::Result<()> {
        match identity::signal(&self.1, nix::libc::SIGKILL, group) {
            Err(error) if error.raw_os_error() == Some(nix::libc::ESRCH) => Ok(()),
            result => result,
        }
    }
    fn terminate(&self) -> io::Result<()> {
        let group = self.signal(true);
        let leader = self.signal(false);
        group.and(leader)
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        if self.2 {
            let killed = self.terminate().is_ok() || self.signal(false).is_ok();
            let flags = if killed {
                WaitPidFlag::WEXITED
            } else {
                WaitPidFlag::WEXITED | WaitPidFlag::WNOHANG
            };
            let _ = self.wait(flags);
        }
    }
}

fn nonblocking(pipe: &impl AsFd) -> io::Result<()> {
    let flags = fcntl(pipe, FcntlArg::F_GETFL).map_err(io::Error::from)?;
    fcntl(
        pipe,
        FcntlArg::F_SETFL(OFlag::from_bits_truncate(flags) | OFlag::O_NONBLOCK),
    )
    .map_err(io::Error::from)?;
    Ok(())
}

fn drain(
    pipe: &mut impl Read,
    target: &mut Vec<u8>,
    limit: usize,
    truncated: &mut bool,
) -> io::Result<bool> {
    let mut buffer = [0_u8; 8192];
    for _ in 0..64 {
        match pipe.read(&mut buffer) {
            Ok(0) => return Ok(true),
            Ok(count) => {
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

fn waitable_children() -> io::Result<()> {
    let mut action = std::mem::MaybeUninit::<nix::libc::sigaction>::zeroed();
    // SAFETY: the kernel initializes the supplied signal-action structure
    if unsafe { nix::libc::sigaction(nix::libc::SIGCHLD, std::ptr::null(), action.as_mut_ptr()) }
        != 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the successful query initialized the structure
    let action = unsafe { action.assume_init() };
    if action.sa_sigaction == nix::libc::SIG_IGN || action.sa_flags & nix::libc::SA_NOCLDWAIT != 0 {
        return Err(io::Error::other(
            "Cannot supervise children with automatic reaping",
        ));
    }
    Ok(())
}

fn install_sandbox_pre_exec(
    command: &mut Command,
    executable_fd: i32,
    keep_fds: Vec<i32>,
    parent: u32,
) {
    let configure = move || {
        // SAFETY: executable_fd is an open pinned descriptor retained by the parent through spawn
        let exec_borrowed = unsafe { std::os::fd::BorrowedFd::borrow_raw(executable_fd) };
        let stat = nix::sys::stat::fstat(exec_borrowed).map_err(io::Error::from)?;
        if stat.st_mode & (nix::libc::S_ISUID | nix::libc::S_ISGID) != 0 {
            return Err(io::Error::from_raw_os_error(nix::libc::EPERM));
        }
        if witnesslane::private::has_file_capabilities(executable_fd)? {
            return Err(io::Error::from_raw_os_error(nix::libc::EPERM));
        }
        // SAFETY: CLOSE_RANGE_CLOEXEC marks inherited descriptors >= 3 close-on-exec without closing them yet
        if unsafe {
            nix::libc::syscall(
                nix::libc::SYS_close_range,
                3_u32,
                u32::MAX,
                nix::libc::CLOSE_RANGE_CLOEXEC,
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        for fd in &keep_fds {
            // SAFETY: each keep_fds entry is an open descriptor retained by the parent through spawn
            let borrowed = unsafe { std::os::fd::BorrowedFd::borrow_raw(*fd) };
            let flags = nix::fcntl::fcntl(borrowed, nix::fcntl::FcntlArg::F_GETFD)
                .map_err(io::Error::from)?;
            let cleared = nix::fcntl::FdFlag::from_bits_truncate(flags)
                .difference(nix::fcntl::FdFlag::FD_CLOEXEC);
            nix::fcntl::fcntl(borrowed, nix::fcntl::FcntlArg::F_SETFD(cleared))
                .map_err(io::Error::from)?;
        }
        let (soft, hard) =
            nix::sys::resource::getrlimit(nix::sys::resource::Resource::RLIMIT_FSIZE)
                .map_err(io::Error::from)?;
        let hard = hard.min(FILE_LIMIT);
        let soft = soft.min(hard);
        nix::sys::resource::setrlimit(nix::sys::resource::Resource::RLIMIT_FSIZE, soft, hard)
            .map_err(io::Error::from)?;
        nix::sys::prctl::set_no_new_privs().map_err(io::Error::from)?;
        nix::sys::prctl::set_pdeathsig(nix::sys::signal::Signal::SIGKILL)
            .map_err(io::Error::from)?;
        if nix::unistd::getppid().as_raw().cast_unsigned() != parent {
            // SAFETY: parent already exited before PDEATHSIG took effect; terminate child without running parent destructors
            unsafe { nix::libc::_exit(127) };
        }
        Ok(())
    };
    // SAFETY: `configure` uses only async-signal-safe kernel calls before exec
    unsafe {
        command.pre_exec(configure);
    }
}

fn collect_auditor_output(
    mut job: Job,
    started: Instant,
    deadline: Duration,
    limit: usize,
) -> io::Result<Output> {
    let mut stdout = job
        .0
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("Missing child stdout"))?;
    let mut stderr = job
        .0
        .stderr
        .take()
        .ok_or_else(|| io::Error::other("Missing child stderr"))?;
    nonblocking(&stdout)?;
    nonblocking(&stderr)?;
    let mut output = Output {
        termination: Termination::Unknown,
        stdout: Vec::new(),
        stderr: Vec::new(),
        stdout_truncated: false,
        stderr_truncated: false,
    };
    let mut stopped = None;
    loop {
        let previously_stopped = stopped.is_some();
        let out_done = drain(
            &mut stdout,
            &mut output.stdout,
            limit,
            &mut output.stdout_truncated,
        )?;
        let err_done = drain(
            &mut stderr,
            &mut output.stderr,
            limit,
            &mut output.stderr_truncated,
        )?;
        if stopped.is_none() {
            if cancellation_requested() {
                job.terminate()?;
                job.wait(WaitPidFlag::WEXITED).map_err(io::Error::from)?;
                job.2 = false;
                output.termination = Termination::Canceled;
                stopped = Some(Instant::now());
                continue;
            }
            let state = job
                .wait(WaitPidFlag::WEXITED | WaitPidFlag::WNOHANG | WaitPidFlag::WNOWAIT)
                .map_err(io::Error::from)?;
            if state != WaitStatus::StillAlive {
                job.terminate()?;
                output.termination =
                    match job.wait(WaitPidFlag::WEXITED).map_err(io::Error::from)? {
                        WaitStatus::Exited(_, code) => Termination::Exited(code),
                        WaitStatus::Signaled(_, signal, _) => Termination::Signaled(signal as i32),
                        _ => Termination::Unknown,
                    };
                job.2 = false;
                stopped = Some(Instant::now());
            } else if started.elapsed() >= deadline {
                job.terminate()?;
                job.wait(WaitPidFlag::WEXITED).map_err(io::Error::from)?;
                job.2 = false;
                output.termination = Termination::Deadline;
                stopped = Some(Instant::now());
            }
        }
        if previously_stopped
            && let Some(when) = stopped
            && ((out_done && err_done) || when.elapsed() >= Duration::from_millis(200))
        {
            output.stdout_truncated |= !out_done;
            output.stderr_truncated |= !err_done;
            break;
        }
        let streams = [
            (!out_done).then(|| PollFd::new(stdout.as_fd(), PollFlags::POLLIN)),
            (!err_done).then(|| PollFd::new(stderr.as_fd(), PollFlags::POLLIN)),
        ];
        let mut fds: Vec<_> = streams.into_iter().flatten().collect();
        match poll(&mut fds, 5_u8) {
            Ok(_) | Err(Errno::EINTR) => {}
            Err(error) => return Err(io::Error::from(error)),
        }
    }
    if cancellation_requested() {
        output.termination = Termination::Canceled;
    }
    Ok(output)
}

pub fn run(request: &Request<'_>) -> io::Result<Output> {
    install_cancellation()?;
    waitable_children()?;
    if cancellation_requested() {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "Auditor canceled",
        ));
    }
    let metadata = request.executable.metadata()?;
    if !metadata.is_file() || metadata.mode() & 0o111 == 0 || metadata.mode() & 0o6000 != 0 {
        return Err(io::Error::other("Privileged or invalid auditor executable"));
    }
    let executable_fd = request.executable.as_raw_fd();
    let mut keep_fds: Vec<_> = request.keep_fds.iter().map(AsRawFd::as_raw_fd).collect();
    keep_fds.sort_unstable();
    if keep_fds.len() > 16
        || keep_fds.iter().any(|fd| *fd < 3 || *fd == executable_fd)
        || keep_fds.windows(2).any(|pair| pair[0] == pair[1])
    {
        return Err(io::Error::other("Invalid auditor descriptor allowlist"));
    }
    let mut command = Command::new(format!("/proc/self/fd/{executable_fd}"));
    command
        .arg0(request.arg0)
        .args(request.args)
        .env_clear()
        .env("LANG", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    install_sandbox_pre_exec(&mut command, executable_fd, keep_fds, std::process::id());
    let started = Instant::now();
    let (child, pidfd, ()) = {
        let bootstrap =
            identity::Bootstrap::install(&mut command, started, request.deadline, |_| ())?;
        bootstrap.spawn(&mut command, started, request.deadline)?
    };
    collect_auditor_output(
        Job(child, pidfd, true),
        started,
        request.deadline,
        request.output_limit,
    )
}
