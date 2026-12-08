// Low-level Linux process signaling, control socket I/O, and /proc reads

use std::fs::{self, File};
use std::io::{self, Read};
use std::os::fd::{AsFd, AsRawFd, OwnedFd};
use std::os::unix::fs::FileExt;
use std::os::unix::net::UnixStream;
use std::time::Instant;

use nix::fcntl::{FcntlArg, SealFlag, fcntl};
use nix::poll::{PollFd, PollFlags, poll};

type Error = io::Error;

pub(super) const MAPS_LIMIT: u64 = 2 * 1024 * 1024;
pub(super) const AUXV_LIMIT: u64 = 65536;
pub(super) const CHANNEL_LIMIT: u64 = 64 + 8192 * 512;

pub(super) struct KillOnFailure<'a> {
    pub(super) fd: &'a OwnedFd,
    pub(super) armed: bool,
}

impl Drop for KillOnFailure<'_> {
    fn drop(&mut self) {
        if self.armed {
            let _ = signal(self.fd, nix::libc::SIGKILL);
        }
    }
}

pub(super) fn invalid(message: &'static str) -> Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

pub(super) fn stage(name: &'static str, error: &Error) -> Error {
    io::Error::new(error.kind(), format!("{name}: {error}"))
}

pub(super) fn check_deadline(deadline: Instant) -> Result<(), Error> {
    if Instant::now() >= deadline {
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "launch observation timed out",
        ))
    } else {
        Ok(())
    }
}

pub(super) fn live(fd: &OwnedFd) -> Result<(), Error> {
    let mut fds = [PollFd::new(fd.as_fd(), PollFlags::POLLIN)];
    let ready = loop {
        match poll(&mut fds, 0_u8) {
            Err(nix::errno::Errno::EINTR) => {}
            other => break other.map_err(io::Error::from)?,
        }
    };
    if ready != 0 {
        return Err(invalid("target exited"));
    }
    Ok(())
}

pub(super) fn signal(fd: &OwnedFd, number: i32) -> Result<(), Error> {
    // SAFETY: the owned pidfd and signal number are valid syscall arguments
    if unsafe {
        nix::libc::syscall(
            nix::libc::SYS_pidfd_send_signal,
            fd.as_fd().as_raw_fd(),
            number,
            0,
            0,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(super) fn read_bounded(
    path: impl AsRef<std::path::Path>,
    limit: u64,
) -> Result<Vec<u8>, Error> {
    let mut bytes = Vec::new();
    File::open(path)?
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if u64::try_from(bytes.len()).map_err(|_| invalid("proc data exceeds limit"))? > limit {
        return Err(invalid("proc data exceeds limit"));
    }
    Ok(bytes)
}

fn await_io(control: &UnixStream, flag: PollFlags, deadline: Instant) -> Result<(), Error> {
    loop {
        check_deadline(deadline)?;
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .max(1)
            .min(u128::from(u16::MAX));
        let mut fds = [PollFd::new(control.as_fd(), flag)];
        let timeout = u16::try_from(remaining).map_err(io::Error::other)?;
        match poll(&mut fds, timeout) {
            Ok(0) | Err(nix::errno::Errno::EINTR) => {}
            Ok(_) => return Ok(()),
            Err(error) => return Err(error.into()),
        }
    }
}

pub(super) fn write_control(
    control: &mut UnixStream,
    mut bytes: &[u8],
    deadline: Instant,
) -> Result<(), Error> {
    while !bytes.is_empty() {
        await_io(control, PollFlags::POLLOUT, deadline)?;
        // SAFETY: `bytes` is a live readable slice and MSG_NOSIGNAL suppresses SIGPIPE
        let result = unsafe {
            nix::libc::send(
                control.as_raw_fd(),
                bytes.as_ptr().cast(),
                bytes.len(),
                nix::libc::MSG_NOSIGNAL | nix::libc::MSG_DONTWAIT,
            )
        };
        match result.cmp(&0) {
            std::cmp::Ordering::Greater => {
                let count = usize::try_from(result).map_err(io::Error::other)?;
                bytes = &bytes[count..];
            }
            std::cmp::Ordering::Equal => return Err(io::Error::from(io::ErrorKind::WriteZero)),
            std::cmp::Ordering::Less => {
                let error = io::Error::last_os_error();
                if !matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                ) {
                    return Err(error);
                }
            }
        }
    }
    Ok(())
}

pub(super) fn read_control(
    control: &mut UnixStream,
    mut bytes: &mut [u8],
    deadline: Instant,
) -> Result<(), Error> {
    while !bytes.is_empty() {
        await_io(control, PollFlags::POLLIN, deadline)?;
        // SAFETY: bytes is valid writable memory and MSG_DONTWAIT prevents blocking
        let count = unsafe {
            nix::libc::recv(
                control.as_raw_fd(),
                bytes.as_mut_ptr().cast(),
                bytes.len(),
                nix::libc::MSG_DONTWAIT,
            )
        };
        if count == 0 {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
        }
        if count < 0 {
            let error = io::Error::last_os_error();
            if matches!(
                error.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
            ) {
                continue;
            }
            return Err(error);
        }
        let Ok(read) = usize::try_from(count) else {
            return Err(io::Error::other("negative recv length"));
        };
        bytes = &mut bytes[read..];
    }
    Ok(())
}

pub(super) fn channel(file: &File) -> Result<Vec<u8>, Error> {
    let metadata = file.metadata()?;
    let seals = fcntl(file, FcntlArg::F_GET_SEALS).map_err(io::Error::from)?;
    let required = (SealFlag::F_SEAL_GROW | SealFlag::F_SEAL_SHRINK | SealFlag::F_SEAL_SEAL).bits();
    if !metadata.is_file()
        || metadata.len() < 64
        || metadata.len() > CHANNEL_LIMIT
        || seals & required != required
    {
        return Err(invalid("invalid audit channel"));
    }
    let length = usize::try_from(metadata.len()).map_err(|_| invalid("invalid audit channel"))?;
    let mut bytes = vec![0; length];
    file.read_exact_at(&mut bytes, 0)?;
    Ok(bytes)
}

pub(super) fn tasks(pid: u32) -> Result<Vec<(u32, char)>, Error> {
    let mut result = Vec::new();
    for entry in fs::read_dir(format!("/proc/{pid}/task"))? {
        let entry = entry?;
        if result.len() >= 128 {
            return Err(invalid("too many target tasks"));
        }
        let tid: u32 = entry
            .file_name()
            .to_str()
            .ok_or_else(|| invalid("invalid task ID"))?
            .parse()
            .map_err(|_| invalid("invalid task ID"))?;
        let path = entry.path();
        if !read_bounded(path.join("children"), 4096)?
            .iter()
            .all(u8::is_ascii_whitespace)
        {
            return Err(invalid("target has child processes"));
        }
        let stat = read_bounded(path.join("stat"), 4096)?;
        let stat = std::str::from_utf8(&stat).map_err(|_| invalid("invalid task state"))?;
        let state = stat
            .rsplit_once(") ")
            .and_then(|(_, rest)| rest.chars().next())
            .ok_or_else(|| invalid("invalid task state"))?;
        result.push((tid, state));
    }
    result.sort_unstable();
    if result.is_empty() || !result.iter().any(|(tid, _)| *tid == pid) {
        return Err(invalid("missing target leader"));
    }
    Ok(result)
}
