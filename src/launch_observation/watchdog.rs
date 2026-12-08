// Kill a stopped target if observation times out or its supervisor disappears

use std::io::{self, Read};
use std::os::fd::{AsRawFd, BorrowedFd};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use nix::errno::Errno;
use nix::poll::{PollFd, PollFlags, poll};
use nix::sys::signal::{Signal, kill};
use nix::sys::wait::{WaitPidFlag, WaitStatus, waitpid};
use nix::unistd::{Pid, close, read};

pub struct Watchdog {
    pipe: Option<UnixStream>,
    pid: Pid,
}

fn exit_child(code: i32) -> ! {
    // SAFETY: called only in the forked watchdog child to exit without running parent destructors
    unsafe { nix::libc::_exit(code) }
}

fn run_watchdog_child(
    parent_fd: i32,
    watch_fd: i32,
    pidfd: i32,
    low: u32,
    high: u32,
    milliseconds: u16,
) -> ! {
    let _ = close(parent_fd);
    let close_range = |first: u32, last: u32| {
        if first <= last {
            // SAFETY: the range excludes the watchdog and pidfd descriptors
            unsafe { nix::libc::syscall(nix::libc::SYS_close_range, first, last, 0) }
        } else {
            0
        }
    };
    let kill_target = || {
        // SAFETY: pidfd is inherited and remains open throughout the child
        unsafe {
            nix::libc::syscall(
                nix::libc::SYS_pidfd_send_signal,
                pidfd,
                nix::libc::SIGKILL,
                0,
                0,
            );
        }
    };
    if close_range(3, low.saturating_sub(1)) != 0
        || close_range((low + 1).max(3), high.saturating_sub(1)) != 0
        || close_range((high + 1).max(3), u32::MAX) != 0
    {
        kill_target();
        exit_child(1);
    }
    // SAFETY: watch_fd is an open inherited socket excluded from close_range and never closed here
    let watch = unsafe { BorrowedFd::borrow_raw(watch_fd) };
    let ready = [1_u8];
    let mut wrote = false;
    loop {
        // SAFETY: watch_fd is open; MSG_NOSIGNAL prevents SIGPIPE from killing the watchdog before kill_target
        let sent = unsafe {
            nix::libc::send(
                watch_fd,
                ready.as_ptr().cast(),
                ready.len(),
                nix::libc::MSG_NOSIGNAL,
            )
        };
        if sent == 1 {
            wrote = true;
            break;
        }
        if sent < 0 && Errno::last() == Errno::EINTR {
            continue;
        }
        break;
    }
    if !wrote {
        kill_target();
        exit_child(1);
    }
    let deadline_ns = monotonic_ns().saturating_add(u128::from(milliseconds) * 1_000_000);
    let mut descriptors = [PollFd::new(watch, PollFlags::POLLIN)];
    let result = loop {
        let now_ns = monotonic_ns();
        let remaining_ms = if now_ns >= deadline_ns {
            0_u16
        } else {
            let delta = (deadline_ns - now_ns).div_ceil(1_000_000);
            u16::try_from(delta).unwrap_or(u16::MAX)
        };
        match poll(&mut descriptors, remaining_ms) {
            Err(Errno::EINTR) => {
                if remaining_ms == 0 {
                    break Ok(0);
                }
            }
            other => break other,
        }
    };
    let mut done = [0_u8; 1];
    let read_ok = if matches!(result, Ok(1)) {
        loop {
            match read(watch, &mut done) {
                Ok(1) => break true,
                Err(Errno::EINTR) => {}
                _ => break false,
            }
        }
    } else {
        false
    };
    if !read_ok || done != [1] {
        // A pidfd cannot be reused, including after supervisor death
        kill_target();
    }
    exit_child(0);
}

impl Watchdog {
    /// Forks a helper watchdog that terminates `pidfd` if it is not disarmed before `deadline`.
    ///
    /// # Errors
    ///
    /// Returns an error if `deadline` is out of range, forking fails, or the helper does not signal readiness.
    pub fn start(pidfd: BorrowedFd<'_>, deadline: Instant) -> io::Result<Self> {
        let (parent, child) = UnixStream::pair()?;
        let milliseconds = deadline
            .saturating_duration_since(Instant::now())
            .as_millis();
        if milliseconds == 0 || milliseconds > 65_000 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid observation deadline",
            ));
        }
        let milliseconds = u16::try_from(milliseconds).map_err(io::Error::other)?;
        let watch_fd = child.as_raw_fd();
        let parent_fd = parent.as_raw_fd();
        let pidfd = pidfd.as_raw_fd();
        // Validate descriptors before forking so the child only makes raw syscalls
        let low = u32::try_from(watch_fd.min(pidfd)).map_err(io::Error::other)?;
        let high = u32::try_from(watch_fd.max(pidfd)).map_err(io::Error::other)?;
        // SAFETY: the fork child only uses async-signal-safe syscalls and exits without touching Rust state
        let helper = unsafe { nix::libc::fork() };
        if helper < 0 {
            return Err(io::Error::last_os_error());
        }
        if helper == 0 {
            run_watchdog_child(parent_fd, watch_fd, pidfd, low, high, milliseconds);
        }
        drop(child);
        let mut watchdog = Self {
            pipe: Some(parent),
            pid: Pid::from_raw(helper),
        };
        let pipe = watchdog
            .pipe
            .as_mut()
            .ok_or_else(|| io::Error::other("missing watchdog pipe"))?;
        let polled = loop {
            let remaining = deadline
                .saturating_duration_since(Instant::now())
                .as_millis()
                .min(u128::from(u16::MAX));
            let timeout = u16::try_from(remaining).unwrap_or(u16::MAX);
            let mut descriptors = [PollFd::new(
                std::os::fd::AsFd::as_fd(&*pipe),
                PollFlags::POLLIN,
            )];
            match poll(&mut descriptors, timeout) {
                Err(nix::errno::Errno::EINTR) => {}
                other => break other.map_err(io::Error::from)?,
            }
        };
        if polled != 1 {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "watchdog did not start",
            ));
        }
        let mut ready = [0];
        pipe.read_exact(&mut ready)?;
        if ready != [1] {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid watchdog response",
            ));
        }
        Ok(watchdog)
    }

    /// Signals the watchdog helper to exit cleanly without killing the target process.
    ///
    /// # Errors
    ///
    /// Returns an error if writing the disarm byte fails or exceeds `deadline`.
    pub fn disarm(mut self, deadline: Instant) -> io::Result<()> {
        super::control::write_control(
            self.pipe
                .as_mut()
                .ok_or_else(|| io::Error::other("missing watchdog pipe"))?,
            &[1],
            deadline,
        )?;
        self.pipe.take();
        Ok(())
    }
}

fn monotonic_ns() -> u128 {
    let mut ts = nix::libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: clock_gettime writes into the stack-allocated timespec and is async-signal-safe
    let rc = unsafe { nix::libc::clock_gettime(nix::libc::CLOCK_MONOTONIC, &raw mut ts) };
    if rc != 0 {
        return 0;
    }
    let sec = u128::try_from(ts.tv_sec).unwrap_or(0);
    let nsec = u128::try_from(ts.tv_nsec).unwrap_or(0);
    sec.saturating_mul(1_000_000_000).saturating_add(nsec)
}

fn reap_child(pid: Pid, kill_at: Instant, hard_limit: Instant) {
    let mut killed = false;
    loop {
        match waitpid(pid, Some(WaitPidFlag::WNOHANG)) {
            Err(Errno::EINTR) => continue,
            Ok(WaitStatus::StillAlive) => {}
            _ => break,
        }
        let now = Instant::now();
        if now >= hard_limit {
            break;
        }
        if now >= kill_at && !killed {
            let _ = kill(pid, Signal::SIGKILL);
            killed = true;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
}

impl Drop for Watchdog {
    fn drop(&mut self) {
        self.pipe.take();
        let pid = self.pid;
        // Reaping is separate so a stalled helper cannot block launch cleanup
        let spawned = std::thread::Builder::new()
            .name("launch-watchdog-reaper".into())
            .spawn(move || {
                let now = Instant::now();
                reap_child(
                    pid,
                    now + Duration::from_secs(2),
                    now + Duration::from_secs(5),
                );
            });
        if spawned.is_err() {
            let _ = kill(pid, Signal::SIGKILL);
            let now = Instant::now();
            reap_child(pid, now, now + Duration::from_millis(200));
        }
    }
}
