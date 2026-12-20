// Pins the child before target code can run and signals only that pinned group

use std::io;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use nix::errno::Errno;
use nix::fcntl::{FcntlArg, fcntl};
use nix::libc;
use nix::poll::{PollFd, PollFlags, poll};
use nix::time::{ClockId, clock_gettime};
use nix::unistd::{Pid, close, getpgrp, getpid, read, setpgid};

const GROUP_SIGNAL: libc::c_uint = 1 << 2;

fn dup_cloexec(fd: impl AsFd, min: RawFd) -> io::Result<OwnedFd> {
    let raw = fcntl(fd, FcntlArg::F_DUPFD_CLOEXEC(min)).map_err(io::Error::from)?;
    // SAFETY: a successful F_DUPFD_CLOEXEC returned a new owned descriptor
    Ok(unsafe { OwnedFd::from_raw_fd(raw) })
}

fn duplicate(fd: impl AsFd) -> io::Result<OwnedFd> {
    let first = dup_cloexec(fd, 10)?;
    if matches!(
        first.as_raw_fd(),
        witnesslane::private::AUDIT_CONTROL_FD | witnesslane::private::LOADER_AUDIT_FD
    ) {
        // Keep the launch observer's fixed descriptors clear in the forked child
        return dup_cloexec(&first, witnesslane::private::LOADER_AUDIT_FD + 1);
    }
    Ok(first)
}

pub(super) fn signal(fd: &OwnedFd, number: i32, group: bool) -> io::Result<()> {
    let flags = if group { GROUP_SIGNAL } else { 0 };
    // SAFETY: fd is owned and the kernel validates the signal and flag values
    let result = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            fd.as_raw_fd(),
            number,
            std::ptr::null::<libc::siginfo_t>(),
            flags,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn monotonic_ns() -> io::Result<i128> {
    let now = clock_gettime(ClockId::CLOCK_MONOTONIC).map_err(io::Error::from)?;
    Ok(i128::from(now.tv_sec()) * 1_000_000_000 + i128::from(now.tv_nsec()))
}

// This runs after fork, so it must use only async-signal-safe calls
fn send_identity(socket: RawFd, peer: RawFd, deadline_ns: i128) -> io::Result<()> {
    let _ = close(peer);
    let pid = getpid();
    if getpgrp() != pid {
        setpgid(Pid::from_raw(0), Pid::from_raw(0)).map_err(io::Error::from)?;
    }
    // SAFETY: the caller is alive while it opens a pidfd for its own PID
    let raw = unsafe { libc::syscall(libc::SYS_pidfd_open, pid.as_raw(), 0) };
    if raw < 0 {
        return Err(io::Error::last_os_error());
    }
    let fd = RawFd::try_from(raw).map_err(|_| io::Error::from_raw_os_error(libc::EOVERFLOW))?;
    let result = send_fd(socket, fd, deadline_ns);
    let _ = close(fd);
    result?;
    let mut reply = [0_u8; 1];
    loop {
        let remaining = deadline_ns - monotonic_ns()?;
        if remaining <= 0 {
            return Err(io::Error::from_raw_os_error(libc::ETIMEDOUT));
        }
        let timeout = u16::try_from((remaining + 999_999) / 1_000_000).unwrap_or(u16::MAX);
        // SAFETY: socket stays open until the broker acknowledges and we close it below
        let socket_fd = unsafe { BorrowedFd::borrow_raw(socket) };
        let mut pollfd = [PollFd::new(socket_fd, PollFlags::POLLIN)];
        match poll(&mut pollfd, timeout) {
            Ok(0) | Err(Errno::EINTR) => continue,
            Err(error) => return Err(error.into()),
            Ok(_) => {}
        }
        match read(socket_fd, &mut reply) {
            Ok(1) if reply == [1] => {
                let _ = close(socket);
                return Ok(());
            }
            Err(Errno::EINTR | Errno::EAGAIN) => {}
            Err(error) => return Err(error.into()),
            Ok(_) => return Err(io::Error::from_raw_os_error(libc::EOPNOTSUPP)),
        }
    }
}

fn send_control_message(
    socket: RawFd,
    message: &libc::msghdr,
    deadline_ns: i128,
) -> io::Result<()> {
    loop {
        // SAFETY: message and its referenced buffers stay live throughout sendmsg
        let count =
            unsafe { libc::sendmsg(socket, message, libc::MSG_NOSIGNAL | libc::MSG_DONTWAIT) };
        if count == 1 {
            return Ok(());
        }
        if count < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                if monotonic_ns()? >= deadline_ns {
                    return Err(io::Error::from_raw_os_error(libc::ETIMEDOUT));
                }
                continue;
            }
            return Err(error);
        }
        return Err(io::Error::from_raw_os_error(libc::EIO));
    }
}

fn send_fd(socket: RawFd, fd: RawFd, deadline_ns: i128) -> io::Result<()> {
    let mut byte = 1_u8;
    let mut iov = libc::iovec {
        iov_base: (&raw mut byte).cast(),
        iov_len: 1,
    };
    // usize alignment is sufficient for cmsghdr and its descriptor payload
    let mut control = [0_usize; 4];
    // SAFETY: all-zero is a valid empty msghdr before its fields are initialized
    let mut message: libc::msghdr = unsafe { std::mem::zeroed() };
    message.msg_iov = &raw mut iov;
    message.msg_iovlen = 1;
    message.msg_control = control.as_mut_ptr().cast();
    let fd_bytes = u32::try_from(std::mem::size_of::<RawFd>())
        .map_err(|_| io::Error::from_raw_os_error(libc::EOVERFLOW))?;
    // SAFETY: CMSG_SPACE computes the control size for one descriptor
    let space = usize::try_from(unsafe { libc::CMSG_SPACE(fd_bytes) })
        .map_err(|_| io::Error::from_raw_os_error(libc::EOVERFLOW))?;
    if space > std::mem::size_of_val(&control) {
        return Err(io::Error::from_raw_os_error(libc::EOVERFLOW));
    }
    message.msg_controllen = space;
    // SAFETY: message owns an aligned control buffer of at least `space` bytes
    let header = unsafe { libc::CMSG_FIRSTHDR(&raw const message) };
    if header.is_null() {
        return Err(io::Error::from_raw_os_error(libc::EINVAL));
    }
    // SAFETY: CMSG_LEN computes the header size for one descriptor
    let length = usize::try_from(unsafe { libc::CMSG_LEN(fd_bytes) })
        .map_err(|_| io::Error::from_raw_os_error(libc::EOVERFLOW))?;
    if length > space {
        return Err(io::Error::from_raw_os_error(libc::EOVERFLOW));
    }
    let value = libc::cmsghdr {
        cmsg_level: libc::SOL_SOCKET,
        cmsg_type: libc::SCM_RIGHTS,
        cmsg_len: length,
    };
    // SAFETY: header points to writable aligned storage in the control buffer
    unsafe { header.write(value) };
    // SAFETY: header describes a control message with room for the descriptor
    let data = unsafe { libc::CMSG_DATA(header) }.cast::<RawFd>();
    // SAFETY: the control message reserves one descriptor-sized payload
    unsafe { data.write_unaligned(fd) };
    send_control_message(socket, &message, deadline_ns)
}

#[repr(C)]
union ControlBuffer {
    bytes: [u8; 64],
    _align: libc::cmsghdr,
}

fn receive_fd(socket: BorrowedFd<'_>) -> io::Result<OwnedFd> {
    let mut byte = 0_u8;
    let mut iov = libc::iovec {
        iov_base: (&raw mut byte).cast(),
        iov_len: 1,
    };
    let mut control = ControlBuffer { bytes: [0; 64] };
    // SAFETY: all-zero is a valid empty msghdr before its fields are initialized
    let mut message: libc::msghdr = unsafe { std::mem::zeroed() };
    message.msg_iov = &raw mut iov;
    message.msg_iovlen = 1;
    // SAFETY: accessing the byte view of the zero-initialized cmsghdr-aligned buffer
    message.msg_control = unsafe { control.bytes.as_mut_ptr() }.cast();
    message.msg_controllen = std::mem::size_of::<ControlBuffer>();
    // SAFETY: message and its aligned buffers stay live throughout recvmsg
    let count = unsafe {
        libc::recvmsg(
            socket.as_raw_fd(),
            &raw mut message,
            libc::MSG_DONTWAIT | libc::MSG_CMSG_CLOEXEC,
        )
    };
    if count < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut received = Vec::new();
    let mut invalid_control: Option<&'static str> = None;
    // SAFETY: reading the byte view address of the aligned control buffer
    let control_start = unsafe { control.bytes.as_ptr() } as usize;
    let control_len = message
        .msg_controllen
        .min(std::mem::size_of::<ControlBuffer>());
    let control_end = control_start + control_len;
    // SAFETY: recvmsg initialized the control headers in the provided aligned buffer
    let mut header = unsafe { libc::CMSG_FIRSTHDR(&raw const message) };
    while !header.is_null() {
        // SAFETY: CMSG_FIRSTHDR and CMSG_NXTHDR return complete aligned headers
        let value = unsafe { header.read() };
        if value.cmsg_level == libc::SOL_SOCKET && value.cmsg_type == libc::SCM_RIGHTS {
            // SAFETY: CMSG_LEN computes the size of an empty control header
            let base = usize::try_from(unsafe { libc::CMSG_LEN(0) }).unwrap_or(usize::MAX);
            let bytes = value.cmsg_len.saturating_sub(base);
            // SAFETY: header came from a successful recvmsg call
            let data = unsafe { libc::CMSG_DATA(header) }.cast::<RawFd>();
            let data_addr = data as usize;
            if data_addr < control_start
                || data_addr
                    .checked_add(bytes)
                    .is_none_or(|end| end > control_end)
            {
                invalid_control.get_or_insert("control message exceeds buffer bounds");
            } else {
                for index in 0..bytes / std::mem::size_of::<RawFd>() {
                    // SAFETY: data_addr..data_addr+bytes is verified within `control_len` above
                    let slot = unsafe { data.add(index) };
                    // SAFETY: slot points to an initialized RawFd within the received SCM_RIGHTS payload
                    let raw = unsafe { slot.read_unaligned() };
                    if raw < 0 {
                        invalid_control
                            .get_or_insert("invalid descriptor received in child handoff");
                    } else {
                        // SAFETY: each non-negative descriptor received through SCM_RIGHTS has a new owner
                        received.push(unsafe { OwnedFd::from_raw_fd(raw) });
                    }
                }
            }
        }
        // SAFETY: header and message remain valid while walking received control messages
        header = unsafe { libc::CMSG_NXTHDR(&raw const message, header) };
    }
    if let Some(reason) = invalid_control {
        return Err(io::Error::new(io::ErrorKind::InvalidData, reason));
    }
    if count != 1 || byte != 1 || message.msg_flags & libc::MSG_CTRUNC != 0 || received.len() != 1 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid child identity handoff",
        ));
    }
    received
        .pop()
        .ok_or_else(|| io::Error::other("missing child identity"))
}

fn reply(socket: BorrowedFd<'_>, accepted: bool) -> io::Result<()> {
    let byte = u8::from(accepted);
    for _ in 0..16 {
        // SAFETY: byte is a live 1-byte buffer and MSG_NOSIGNAL prevents SIGPIPE
        let count = unsafe {
            libc::send(
                socket.as_raw_fd(),
                (&raw const byte).cast(),
                1,
                libc::MSG_NOSIGNAL | libc::MSG_DONTWAIT,
            )
        };
        if count == 1 {
            return Ok(());
        }
        if count < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        return Err(io::Error::from_raw_os_error(libc::EIO));
    }
    Err(io::Error::from_raw_os_error(libc::EINTR))
}

pub struct Bootstrap<T> {
    stop: Arc<AtomicBool>,
    child: Option<OwnedFd>,
    receiver: mpsc::Receiver<io::Result<(OwnedFd, T)>>,
    broker: Option<JoinHandle<()>>,
}

impl<T: Send + 'static> Bootstrap<T> {
    pub(crate) fn install(
        command: &mut Command,
        started: Instant,
        deadline: Duration,
        observe: impl Fn(&OwnedFd) -> T + Send + 'static,
    ) -> io::Result<Self> {
        let remaining = deadline.saturating_sub(started.elapsed());
        let remaining_ns = i128::try_from(remaining.as_nanos())
            .map_err(|_| io::Error::other("Capture deadline is too large"))?;
        let deadline_ns = monotonic_ns()? + remaining_ns;
        let (parent, child) = UnixStream::pair()?;
        let parent = duplicate(parent)?;
        let child = UnixStream::from(duplicate(child)?);
        child.set_nonblocking(true)?;
        let child = OwnedFd::from(child);
        let parent_raw = parent.as_raw_fd();
        let child_raw = child.as_raw_fd();
        let stop = Arc::new(AtomicBool::new(false));
        let broker_stop = Arc::clone(&stop);
        let (sender, receiver) = mpsc::channel();
        let broker = thread::Builder::new()
            .name("child-identity".into())
            .spawn(move || {
                while !broker_stop.load(Ordering::Acquire)
                    && !super::cancellation_requested()
                    && started.elapsed() < deadline
                {
                    match receive_fd(parent.as_fd()) {
                        Ok(fd) => {
                            // Check kernel support and permission before allowing target execution
                            let checked = if super::cancellation_requested() {
                                Err(io::Error::new(
                                    io::ErrorKind::Interrupted,
                                    "Capture canceled",
                                ))
                            } else if started.elapsed() >= deadline {
                                Err(io::Error::new(
                                    io::ErrorKind::TimedOut,
                                    "Capture deadline elapsed",
                                ))
                            } else {
                                signal(&fd, 0, true).map(|()| {
                                    // Attach before acknowledging the child so its first exec is visible
                                    let monitor = observe(&fd);
                                    (fd, monitor)
                                })
                            };
                            let accepted = checked.is_ok();
                            if sender.send(checked).is_err()
                                || reply(parent.as_fd(), accepted).is_err()
                            {
                                break;
                            }
                        }
                        Err(error)
                            if matches!(
                                error.kind(),
                                io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                            ) =>
                        {
                            // Wait up to 10ms on the socket so normal handoffs complete without sleep latency
                            let mut pfd = [PollFd::new(parent.as_fd(), PollFlags::POLLIN)];
                            let _ = poll(&mut pfd, 10_u16);
                        }
                        Err(error) => {
                            let _ = sender.send(Err(error));
                            break;
                        }
                    }
                }
                // Wake a child even if another fork inherited a copy of this endpoint
                if super::cancellation_requested() || started.elapsed() >= deadline {
                    let _ = reply(parent.as_fd(), false);
                }
                drop(parent);
            })?;
        // SAFETY: the callback uses only async-signal-safe system calls after fork
        unsafe {
            command.pre_exec(move || send_identity(child_raw, parent_raw, deadline_ns));
        }
        Ok(Self {
            stop,
            child: Some(child),
            receiver,
            broker: Some(broker),
        })
    }

    pub(crate) fn spawn(
        &self,
        command: &mut Command,
        started: Instant,
        deadline: Duration,
    ) -> io::Result<(Child, OwnedFd, T)> {
        let grace = deadline.min(Duration::from_millis(150));
        let mut last_busy = None;
        loop {
            let mut result = command.spawn();
            if result.is_err() && super::cancellation_requested() {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "Capture canceled",
                ));
            }
            let (handoff, disconnected) = match self.receiver.try_recv() {
                Ok(Ok(fd)) => (Some(fd), false),
                Ok(Err(error)) => {
                    if let Ok(mut child) = result {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                    if error.kind() == io::ErrorKind::TimedOut
                        && let Some(busy) = last_busy
                    {
                        return Err(busy);
                    }
                    return Err(error);
                }
                Err(mpsc::TryRecvError::Empty) => (None, false),
                Err(mpsc::TryRecvError::Disconnected) => (None, true),
            };
            match &mut result {
                Ok(_) if handoff.is_none() => {
                    if let Ok(mut child) = result {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                    return Err(if disconnected {
                        io::Error::other("child identity broker exited unexpectedly")
                    } else {
                        io::Error::other("missing child identity")
                    });
                }
                _ => {}
            }
            match result {
                Ok(child) => {
                    let Some((fd, monitor)) = handoff else {
                        unreachable!("checked above");
                    };
                    return Ok((child, fd, monitor));
                }
                Err(error) if error.kind() == io::ErrorKind::ExecutableFileBusy => {
                    // A refused exec did not run target code; discard its pinned identity
                    drop(handoff);
                    if disconnected {
                        return Err(error);
                    }
                    let remaining = grace.saturating_sub(started.elapsed());
                    thread::sleep(remaining.min(Duration::from_millis(5)));
                    if super::cancellation_requested() {
                        return Err(io::Error::new(
                            io::ErrorKind::Interrupted,
                            "Capture canceled",
                        ));
                    }
                    if started.elapsed() >= grace {
                        return Err(error);
                    }
                    last_busy = Some(error);
                }
                Err(error) => {
                    if started.elapsed() >= grace
                        && matches!(
                            error.raw_os_error(),
                            Some(libc::EPIPE | libc::ETIMEDOUT | libc::EOPNOTSUPP)
                        )
                        && let Some(busy) = last_busy
                    {
                        return Err(busy);
                    }
                    return Err(error);
                }
            }
        }
    }
}

impl<T> Drop for Bootstrap<T> {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        // Close the peer socket first so poll() wakes immediately with POLLHUP instead of waiting 10ms
        drop(self.child.take());
        if let Some(broker) = self.broker.take() {
            let _ = broker.join();
        }
    }
}
