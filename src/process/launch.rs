// Prepare the private loader channel and observe a target without blocking output drains

use std::fs::File;
use std::io;
use std::os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::FileExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command};
use std::sync::mpsc::{self, Receiver};
use std::time::Instant;

use nix::fcntl::{FcntlArg, SealFlag, fcntl};
use nix::sys::memfd::{MFdFlags, memfd_create};

use crate::launch_observation::{self, ExpectedObject, Receipt, Subject};

const CONTROL_FD: i32 = witnesslane::private::AUDIT_CONTROL_FD;
const AUDIT_FD: i32 = witnesslane::private::LOADER_AUDIT_FD;
const CAPACITY: u32 = 1024;

pub struct PreparedLaunch {
    pub(crate) observe_tasks: bool,
    channel: File,
    control: UnixStream,
    child_fds: (OwnedFd, OwnedFd),
    expected: Vec<ExpectedObject>,
    run_id: [u8; 16],
    vdso_sha256: String,
}

/// Prepares the sealed loader-audit channel and control socket for a supervised target launch.
///
/// # Errors
///
/// Returns an error if baseline vDSO inspection, memfd creation, sealing, or socket setup fails.
pub fn prepare(
    command: &mut Command,
    run_id: [u8; 16],
    expected: Vec<ExpectedObject>,
) -> io::Result<PreparedLaunch> {
    let vdso_sha256 = launch_observation::baseline()?;
    let fd = memfd_create(
        "witnesslane-loader-audit",
        MFdFlags::MFD_CLOEXEC | MFdFlags::MFD_ALLOW_SEALING,
    )
    .map_err(io::Error::from)?;
    let channel = File::from(fd);
    channel.set_len(64 + u64::from(CAPACITY) * 512)?;
    let mut header = [0_u8; 64];
    header[..8].copy_from_slice(&0x3154_5541_4c57_u64.to_le_bytes());
    header[8..12].copy_from_slice(&1_u32.to_le_bytes());
    header[12..16].copy_from_slice(&512_u32.to_le_bytes());
    header[16..20].copy_from_slice(&CAPACITY.to_le_bytes());
    channel.write_all_at(&header, 0)?;
    fcntl(
        &channel,
        FcntlArg::F_ADD_SEALS(
            SealFlag::F_SEAL_GROW | SealFlag::F_SEAL_SHRINK | SealFlag::F_SEAL_SEAL,
        ),
    )
    .map_err(io::Error::from)?;
    let (control, target_control) = UnixStream::pair()?;
    let duplicate = |fd: &dyn AsFd| -> io::Result<OwnedFd> {
        let raw = fcntl(fd.as_fd(), FcntlArg::F_DUPFD_CLOEXEC(200)).map_err(io::Error::from)?;
        // SAFETY: a successful F_DUPFD_CLOEXEC returned a new owned descriptor
        Ok(unsafe { OwnedFd::from_raw_fd(raw) })
    };
    let child_audit = duplicate(&channel)?;
    let child_control = duplicate(&target_control)?;
    let audit_raw = child_audit.as_raw_fd();
    let control_raw = child_control.as_raw_fd();
    let configure = move || {
        for fd in [CONTROL_FD, AUDIT_FD] {
            // SAFETY: F_GETFD checks the descriptor number without using a pointer
            if unsafe { nix::libc::fcntl(fd, nix::libc::F_GETFD) } >= 0 {
                return Err(io::Error::from_raw_os_error(nix::libc::EBUSY));
            }
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(nix::libc::EBADF) {
                return Err(error);
            }
        }
        // SAFETY: the source descriptors remain alive through spawn
        if unsafe { nix::libc::dup2(control_raw, CONTROL_FD) } < 0
            // SAFETY: the source descriptors remain alive through spawn
            || unsafe { nix::libc::dup2(audit_raw, AUDIT_FD) } < 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    };
    // SAFETY: the callback uses only async-signal-safe operations before exec
    unsafe { command.pre_exec(configure) };
    Ok(PreparedLaunch {
        observe_tasks: false,
        channel,
        control,
        child_fds: (child_audit, child_control),
        expected,
        run_id,
        vdso_sha256,
    })
}

impl PreparedLaunch {
    pub(crate) fn start(
        self,
        child: &Child,
        pidfd: &OwnedFd,
        deadline: Instant,
    ) -> io::Result<Receiver<io::Result<Receipt>>> {
        let subject = Subject::from_pinned(child.id(), pidfd)?;
        let Self {
            observe_tasks: _,
            channel,
            mut control,
            child_fds,
            expected,
            run_id,
            vdso_sha256,
        } = self;
        drop(child_fds);
        let (sender, receiver) = mpsc::channel();
        std::thread::Builder::new()
            .name("launch-observation".into())
            .spawn(move || {
                let result = launch_observation::observe_subject(
                    subject,
                    &mut control,
                    &channel,
                    run_id,
                    &expected,
                    &vdso_sha256,
                    deadline,
                )
                .and_then(|observation| {
                    observation.wait_for_exit(deadline)?;
                    observation.finish()
                });
                let _ = sender.send(result);
            })?;
        Ok(receiver)
    }
}
