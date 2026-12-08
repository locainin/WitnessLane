// Executes preinit launch handshake, frozen object verification, and receipt finalization

use std::fs::{self, File};
use std::io;
use std::os::fd::AsFd;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use nix::poll::{PollFd, PollFlags, poll};
use sha2::{Digest, Sha256};

use super::control::{
    AUXV_LIMIT, KillOnFailure, MAPS_LIMIT, channel, check_deadline, invalid, live, read_bounded,
    read_control, signal, stage, tasks, write_control,
};
use super::types::{
    ExpectedObject, ObjectRole, Observation, Receipt, ReceiptObject, ReceiptVdso, Subject, Vdso,
    expected_valid,
};
use super::watchdog::Watchdog;
use super::{audit, maps, paths};

type Error = io::Error;

struct StoppedLaunchSnapshot {
    executable_sha256: String,
    vdso: Vdso,
    observed: Vec<ExpectedObject>,
    #[cfg(test)]
    components: Vec<paths::PathComponent>,
}

struct StoppedLaunchContext<'a> {
    pid: u32,
    expected: &'a [ExpectedObject],
    events: &'a audit::Startup,
    vdso_sha: &'a str,
    stopped: &'a [(u32, char)],
    audit_file: &'a File,
    startup: &'a [u8],
    deadline: Instant,
}

fn inspect_stopped_launch(
    context: &StoppedLaunchContext<'_>,
) -> Result<StoppedLaunchSnapshot, Error> {
    let StoppedLaunchContext {
        pid,
        expected,
        events,
        vdso_sha,
        stopped,
        audit_file,
        startup,
        deadline,
    } = *context;
    let auxv = read_bounded(format!("/proc/{pid}/auxv"), AUXV_LIMIT)
        .map_err(|error| stage("read auxv", &error))?;
    let mappings = read_bounded(format!("/proc/{pid}/maps"), MAPS_LIMIT)
        .map_err(|error| stage("read maps", &error))?;
    let mountinfo = read_bounded(format!("/proc/{pid}/mountinfo"), MAPS_LIMIT)?;
    let own_mount = fs::metadata("/proc/self/ns/mnt")?;
    let child_mount = fs::metadata(format!("/proc/{pid}/ns/mnt"))?;
    if own_mount.dev() != child_mount.dev() || own_mount.ino() != child_mount.ino() {
        return Err(invalid("target mount namespace changed"));
    }
    let vdso = maps::vdso(pid, &auxv, &mappings, events.vdso_base, Some(vdso_sha))
        .map_err(|error| stage("observe vDSO", &error))?;
    let parsed_maps =
        maps::parse(&mappings).map_err(|error| stage("parse target mappings", &error))?;
    let mut observed = Vec::new();
    let mut executable_sha256 = None;
    for open in &events.opens {
        let item = &expected[open.index];
        let digest = maps::file_identity(
            pid,
            &item.path,
            item,
            &parsed_maps,
            &mountinfo,
            Some(open.base),
        )
        .map_err(|error| stage("observe loader object", &error))?;
        if item.role == ObjectRole::Executable {
            maps::file_identity(
                pid,
                &PathBuf::from(format!("/proc/{pid}/exe")),
                item,
                &parsed_maps,
                &mountinfo,
                Some(open.base),
            )
            .map_err(|error| stage("observe executable", &error))?;
            executable_sha256 = Some(digest);
        }
        observed.push(item.clone());
    }
    let auditor = expected
        .iter()
        .position(|item| item.role == ObjectRole::Auditor)
        .ok_or_else(|| invalid("missing auditor"))?;
    maps::file_identity(
        pid,
        &expected[auditor].path,
        &expected[auditor],
        &parsed_maps,
        &mountinfo,
        None,
    )
    .map_err(|error| stage("observe auditor", &error))?;
    observed.push(expected[auditor].clone());
    let components = paths::components(&observed)?;
    check_deadline(deadline)?;
    if tasks(pid)? != stopped
        || read_bounded(format!("/proc/{pid}/maps"), MAPS_LIMIT)? != mappings
        || read_bounded(format!("/proc/{pid}/auxv"), AUXV_LIMIT)? != auxv
        || read_bounded(format!("/proc/{pid}/mountinfo"), MAPS_LIMIT)? != mountinfo
        || fs::metadata(format!("/proc/{pid}/ns/mnt"))?.ino() != child_mount.ino()
        || channel(audit_file)? != startup
        || paths::components(&observed)? != components
    {
        return Err(invalid("target snapshot changed"));
    }
    Ok(StoppedLaunchSnapshot {
        executable_sha256: executable_sha256.ok_or_else(|| invalid("missing executable"))?,
        vdso,
        observed,
        #[cfg(test)]
        components,
    })
}

/// Holds and verifies a pinned target process at dynamic-loader preinit before resuming it.
///
/// # Errors
///
/// Returns an error if the allow-list, handshake, stopped task inventory, audit log, or deadline
/// check fails.
pub fn observe_subject(
    subject: Subject,
    control: &mut UnixStream,
    audit_file: &File,
    run_id: [u8; 16],
    expected: &[ExpectedObject],
    vdso_sha: &str,
    deadline: Instant,
) -> Result<Observation, Error> {
    expected_valid(expected, vdso_sha)?;
    if run_id.iter().all(|&byte| byte == 0) {
        return Err(invalid("missing run ID"));
    }
    check_deadline(deadline)?;
    let Subject { pid, fd } = subject;
    let mut cleanup = KillOnFailure {
        fd: &fd,
        armed: true,
    };
    let watchdog =
        Watchdog::start(fd.as_fd(), deadline).map_err(|error| stage("start watchdog", &error))?;
    control
        .set_nonblocking(true)
        .map_err(|error| stage("configure control", &error))?;
    write_control(control, &run_id, deadline).map_err(|error| stage("send run ID", &error))?;
    let mut message = [0_u8; 32];
    read_control(control, &mut message, deadline)
        .map_err(|error| stage("receive handshake", &error))?;
    let message_pid = u32::from_le_bytes([message[24], message[25], message[26], message[27]]);
    let thread_id = u32::from_le_bytes([message[28], message[29], message[30], message[31]]);
    let magic = u64::from_le_bytes([
        message[0], message[1], message[2], message[3], message[4], message[5], message[6],
        message[7],
    ]);
    if magic != 0x0031_4b43_4148_4c57
        || message[8..24] != run_id
        || message_pid != pid
        || thread_id == 0
    {
        return Err(invalid("invalid preinit handshake"));
    }
    live(&fd).map_err(|error| stage("check handshake child", &error))?;
    let before = tasks(pid).map_err(|error| stage("inventory target", &error))?;
    signal(&fd, nix::libc::SIGSTOP).map_err(|error| stage("stop target", &error))?;
    let stopped = loop {
        check_deadline(deadline)?;
        live(&fd).map_err(|error| stage("check stopped child", &error))?;
        let current = tasks(pid).map_err(|error| stage("inventory stopped target", &error))?;
        if !before
            .iter()
            .map(|(tid, _)| tid)
            .eq(current.iter().map(|(tid, _)| tid))
        {
            return Err(invalid("target task inventory changed"));
        }
        if current.iter().all(|(_, state)| matches!(state, 'T' | 't')) {
            break current;
        }
        std::thread::sleep(Duration::from_millis(1));
    };
    let startup = channel(audit_file).map_err(|error| stage("read audit channel", &error))?;
    let owned_channel = audit_file.try_clone()?;
    let events = audit::startup(&startup, pid, expected)?;
    if thread_id != events.preinit_tid || !stopped.iter().any(|(tid, _)| *tid == thread_id) {
        return Err(invalid("preinit thread mismatch"));
    }
    let snapshot = inspect_stopped_launch(&StoppedLaunchContext {
        pid,
        expected,
        events: &events,
        vdso_sha,
        stopped: &stopped,
        audit_file,
        startup: &startup,
        deadline,
    })?;
    live(&fd)?;
    signal(&fd, nix::libc::SIGCONT)?;
    write_control(control, &[1], deadline)?;
    watchdog.disarm(deadline)?;
    cleanup.armed = false;
    drop(cleanup);
    Ok(Observation {
        run_id,
        pid,
        executable_sha256: snapshot.executable_sha256,
        vdso: snapshot.vdso,
        #[cfg(test)]
        tasks: stopped.into_iter().map(|(tid, _)| tid).collect(),
        #[cfg(test)]
        components: snapshot.components,
        pidfd: fd,
        channel: owned_channel,
        startup,
        count: events.count,
        observed: snapshot.observed,
    })
}

impl Observation {
    /// Polls the observed target's `pidfd` until exit or `deadline`.
    ///
    /// # Errors
    ///
    /// Returns an error if the deadline expires or polling the `pidfd` fails.
    pub fn wait_for_exit(&self, deadline: Instant) -> Result<(), Error> {
        loop {
            check_deadline(deadline)?;
            let millis = deadline
                .saturating_duration_since(Instant::now())
                .as_millis()
                .max(1)
                .min(u128::from(u16::MAX));
            let mut fds = [PollFd::new(self.pidfd.as_fd(), PollFlags::POLLIN)];
            let timeout = u16::try_from(millis).map_err(io::Error::other)?;
            match poll(&mut fds, timeout) {
                Ok(0) | Err(nix::errno::Errno::EINTR) => {}
                Ok(_)
                    if fds[0]
                        .revents()
                        .is_some_and(|flags| flags.contains(PollFlags::POLLIN)) =>
                {
                    return Ok(());
                }
                Ok(_) => return Err(invalid("invalid pidfd state")),
                Err(error) => return Err(error.into()),
            }
        }
    }

    /// Finalizes the launch receipt after the target exits and verifies the audit channel.
    ///
    /// # Errors
    ///
    /// Returns an error if the target is still running or the audit records changed or failed validation.
    // A pidfd keeps the terminated process identity stable even after it is reaped
    pub fn finish(&self) -> Result<Receipt, Error> {
        let mut fds = [PollFd::new(self.pidfd.as_fd(), PollFlags::POLLIN)];
        let ready = loop {
            match poll(&mut fds, 0_u8) {
                Err(nix::errno::Errno::EINTR) => {}
                other => break other.map_err(io::Error::from)?,
            }
        };
        if ready == 0
            || !fds[0]
                .revents()
                .is_some_and(|flags| flags.contains(PollFlags::POLLIN))
        {
            return Err(invalid("target is still running"));
        }
        let end = channel(&self.channel)?;
        let prefix = 64 + self.count * 512;
        if end.len() != self.startup.len() || end[64..prefix] != self.startup[64..prefix] {
            return Err(invalid("startup audit records changed"));
        }
        audit::finished(&end, self.pid, self.count)?;
        for item in &self.observed {
            let file = File::open(&item.path)?;
            let (sha256, metadata) = maps::digest_file(&file)?;
            if sha256 != item.sha256
                || metadata.dev() != item.device
                || metadata.ino() != item.inode
            {
                return Err(invalid("observed object changed"));
            }
        }
        if channel(&self.channel)? != end {
            return Err(invalid("audit channel changed after termination"));
        }
        let mut objects: Vec<_> = self
            .observed
            .iter()
            .map(|item| ReceiptObject {
                role: item.role,
                sha256: item.sha256.clone(),
                required: item.required,
            })
            .collect();
        objects.sort_unstable_by(|left, right| {
            left.role
                .name()
                .cmp(right.role.name())
                .then(left.sha256.cmp(&right.sha256))
        });
        if objects
            .windows(2)
            .any(|pair| pair[0].role == pair[1].role && pair[0].sha256 == pair[1].sha256)
        {
            return Err(invalid("ambiguous observed object identities"));
        }
        Ok(Receipt {
            version: 2,
            run_id: uuid::Uuid::from_bytes(self.run_id).to_string(),
            pid: self.pid.to_string(),
            executable_sha256: self.executable_sha256.clone(),
            vdso: ReceiptVdso {
                sha256: self.vdso.sha256.clone(),
                kernel: self.vdso.kernel.clone(),
            },
            objects,
            channel_sha256: format!("{:x}", Sha256::digest(end)),
            complete: false,
        })
    }
}
