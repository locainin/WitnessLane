// Runs a supervised child process, draining pipes, shared recorder channels, and launch receipts

use std::io::{self, Seek, SeekFrom, Write};
use std::os::fd::AsFd;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use nix::errno::Errno;
use nix::poll::{PollFd, PollFlags, poll};
use nix::sys::wait::WaitStatus;

use crate::event_archive::ArchiveSpool;
use crate::failed_checks::FailedChecks;

use super::{
    Channels, EventChannel, Job, Limits, NativeChannel, Result, RunPhase, Termination,
    TruncatedStreams, cancellation_requested, drain, ensure_waitable_children, identity, launch,
    nonblocking,
};

struct EventDrain<'a, 'b> {
    output: &'a mut Result,
    raw_limit: usize,
    already_stopped: bool,
    checks: &'a mut FailedChecks,
    archive: &'a mut Option<&'b mut ArchiveSpool>,
    raw_incomplete: &'a mut bool,
    process_boundary: &'a mut bool,
}

fn drain_event_channel(
    events: &mut Option<EventChannel>,
    state: &mut EventDrain<'_, '_>,
) -> io::Result<bool> {
    match events.as_mut() {
        #[cfg(test)]
        Some(EventChannel::Fixture(events)) => {
            let mut raw_truncated = state.output.truncated.raw();
            let done = drain(
                events,
                &mut state.output.raw,
                state.raw_limit,
                &mut raw_truncated,
                |bytes| {
                    state.checks.push(bytes);
                    if let Some(archive) = state.archive.as_deref_mut() {
                        archive.push(bytes);
                    }
                },
            )?;
            state.output.truncated.set_raw(raw_truncated);
            Ok(done)
        }
        Some(EventChannel::Shared(events)) => {
            let batch = events.take(64, state.already_stopped)?;
            *state.process_boundary |= batch.integrity.has_boundary();
            state.checks.push(&batch.bytes);
            for record in &batch.salvage {
                state.checks.salvage(record);
            }
            if let Some(archive) = state.archive.as_deref_mut() {
                archive.push(&batch.bytes);
            }
            let keep = batch
                .bytes
                .len()
                .min(state.raw_limit.saturating_sub(state.output.raw.len()));
            state.output.raw.extend_from_slice(&batch.bytes[..keep]);
            let incomplete = batch.integrity.is_incomplete();
            state
                .output
                .truncated
                .set_raw(state.output.truncated.raw() || keep != batch.bytes.len() || incomplete);
            *state.raw_incomplete |= incomplete;
            Ok(!batch.pending || !batch.progressed)
        }
        None => Ok(true),
    }
}

fn check_job_termination(
    job: &mut Job,
    native: Option<&NativeChannel>,
    started: Instant,
    deadline: Duration,
    output: &mut Result,
) -> io::Result<Option<Instant>> {
    let observed = job.observe()?;
    if observed != WaitStatus::StillAlive {
        let status = job.terminate_and_reap()?;
        output.termination = match status {
            WaitStatus::Exited(_, code) => Termination::Exited(code),
            WaitStatus::Signaled(_, signal, _) => Termination::Signaled(signal as i32),
            _ => Termination::Unknown,
        };
        return Ok(Some(Instant::now()));
    }
    if cancellation_requested() || started.elapsed() >= deadline {
        let was_canceled = cancellation_requested();
        if !was_canceled && let Some(native) = native {
            let (child, pidfd) = job.live()?;
            output.wait_evidence = Some(match native {
                #[cfg(test)]
                NativeChannel::Fixture(file) => {
                    crate::wait_snapshot::at_deadline(child, pidfd, file, || {
                        identity::signal(pidfd, nix::libc::SIGSTOP, false)
                    })
                }
                NativeChannel::Shared(channel) => crate::wait_snapshot::at_deadline_with(
                    child,
                    pidfd,
                    |stopped| channel.snapshot(2 * 1024 * 1024 + 1, stopped),
                    || identity::signal(pidfd, nix::libc::SIGSTOP, false),
                ),
            });
        }
        job.terminate_and_reap()?;
        output.termination = if was_canceled {
            Termination::Canceled
        } else {
            Termination::Deadline
        };
        return Ok(Some(Instant::now()));
    }
    Ok(None)
}

fn finalize_native_channel(
    native: Option<&NativeChannel>,
    native_limit: usize,
    process_boundary: bool,
    shared_events: bool,
    output: &mut Result,
) -> io::Result<()> {
    if let Some(native) = native {
        match native {
            #[cfg(test)]
            NativeChannel::Fixture(native) => {
                use std::os::unix::fs::FileExt;
                let size = crate::wait_snapshot::journal_size(native)?;
                let retained = usize::try_from(size)
                    .unwrap_or(usize::MAX)
                    .min(native_limit);
                output.native.resize(retained, 0);
                native.read_exact_at(&mut output.native, 0)?;
                output
                    .truncated
                    .set_native(size > u64::try_from(native_limit).unwrap_or(u64::MAX));
            }
            NativeChannel::Shared(channel) => {
                let (bytes, truncated) = channel.snapshot(native_limit, true)?;
                output.native = bytes;
                output.truncated.set_native(truncated);
            }
        }
    }
    if process_boundary {
        output.truncated.set_native(true);
        output.wait_evidence = None;
    }
    if shared_events {
        output.process_boundary_marker = Some(process_boundary);
    }
    Ok(())
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
type LaunchReceiver = std::sync::mpsc::Receiver<io::Result<crate::launch_observation::Receipt>>;

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
fn poll_launch_receipt(
    launch: &mut Option<LaunchReceiver>,
    output: &mut Result,
    warning: &mut Option<String>,
) -> io::Result<()> {
    let Some(receiver) = launch.as_ref() else {
        return Ok(());
    };
    match receiver.try_recv() {
        Ok(Ok(receipt)) => {
            output.launch_receipt = Some(serde_json::to_value(receipt)?);
            *launch = None;
        }
        Ok(Err(error)) => {
            *warning = Some(format!("Launch observation unavailable: {error}"));
            *launch = None;
        }
        Err(std::sync::mpsc::TryRecvError::Disconnected) => {
            *warning = Some("Launch observation ended without a receipt".into());
            *launch = None;
        }
        Err(std::sync::mpsc::TryRecvError::Empty) => {}
    }
    Ok(())
}

fn prepare_command_stdio(command: &mut Command, input: Option<&[u8]>) -> io::Result<()> {
    // A private temporary file avoids a blocked writer when a child rejects input
    if let Some(data) = input {
        let mut file = tempfile::tempfile()?;
        file.write_all(data)?;
        file.seek(SeekFrom::Start(0))?;
        command.stdin(Stdio::from(file));
    } else {
        command.stdin(Stdio::null());
    }
    command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    Ok(())
}

fn poll_readable_streams(
    stdout: &std::process::ChildStdout,
    stderr: &std::process::ChildStderr,
    events: Option<&EventChannel>,
    out_done: bool,
    err_done: bool,
    raw_done: bool,
) -> io::Result<()> {
    #[cfg(not(test))]
    let _ = raw_done;
    let readable = PollFlags::POLLIN;
    let streams = [
        (!out_done).then(|| PollFd::new(stdout.as_fd(), readable)),
        (!err_done).then(|| PollFd::new(stderr.as_fd(), readable)),
        match events {
            #[cfg(test)]
            Some(EventChannel::Fixture(events)) if !raw_done => {
                Some(PollFd::new(events.as_fd(), readable))
            }
            _ => None,
        },
    ];
    let mut fds: Vec<_> = streams.into_iter().flatten().collect();
    // Idle captures still check cancellation and deadlines every few milliseconds
    match poll(&mut fds, 5_u8) {
        Ok(_) | Err(Errno::EINTR) => Ok(()),
        Err(error) => Err(io::Error::from(error)),
    }
}

struct LoopContext<'a> {
    job: Job,
    stdout: std::process::ChildStdout,
    stderr: std::process::ChildStderr,
    limits: Limits,
    stderr_limit: usize,
    started: Instant,
    events: Option<EventChannel>,
    native: Option<NativeChannel>,
    raw_limit: usize,
    native_limit: usize,
    archive: Option<&'a mut ArchiveSpool>,
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    launch: Option<LaunchReceiver>,
}

impl LoopContext<'_> {
    fn draining_is_complete(&self, stopped_at: Instant, pipes_done: bool, raw_done: bool) -> bool {
        let grace_expired = stopped_at.elapsed() >= Duration::from_millis(200);
        let pipes_finished = pipes_done || grace_expired;
        let raw_finished =
            raw_done || (grace_expired && !matches!(self.events, Some(EventChannel::Shared(_))));
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        let launch_finished =
            self.launch.is_none() || stopped_at.elapsed() >= Duration::from_millis(2000);
        #[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
        let launch_finished = true;
        pipes_finished && raw_finished && launch_finished
    }

    fn stop_shared_channels(&mut self) {
        if let Some(EventChannel::Shared(events)) = self.events.as_mut() {
            events.stop();
        }
        if let Some(NativeChannel::Shared(native)) = self.native.as_mut() {
            native.stop();
        }
    }

    fn drain_pipes(&mut self, output: &mut Result) -> io::Result<(bool, bool)> {
        let mut out_truncated = output.truncated.stdout();
        let out_done = drain(
            &mut self.stdout,
            &mut output.stdout,
            self.limits.output_bytes,
            &mut out_truncated,
            |_| {},
        )?;
        output.truncated.set_stdout(out_truncated);
        let mut err_truncated = output.truncated.stderr();
        let err_done = drain(
            &mut self.stderr,
            &mut output.stderr,
            self.stderr_limit,
            &mut err_truncated,
            |_| {},
        )?;
        output.truncated.set_stderr(err_truncated);
        Ok((out_done, err_done))
    }
}

fn drive_supervision_loop(mut ctx: LoopContext<'_>, output: &mut Result) -> io::Result<()> {
    let mut checks = FailedChecks::new(ctx.raw_limit);
    let mut phase = RunPhase::Running;
    let mut raw_incomplete = false;
    let mut process_boundary = false;
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    let mut launch_warning: Option<String> = None;

    loop {
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        poll_launch_receipt(&mut ctx.launch, output, &mut launch_warning)?;
        let draining = matches!(phase, RunPhase::Draining { .. });
        let (out_done, err_done) = ctx.drain_pipes(output)?;
        let raw_done = drain_event_channel(
            &mut ctx.events,
            &mut EventDrain {
                output,
                raw_limit: ctx.raw_limit,
                already_stopped: draining,
                checks: &mut checks,
                archive: &mut ctx.archive,
                raw_incomplete: &mut raw_incomplete,
                process_boundary: &mut process_boundary,
            },
        )?;
        match phase {
            RunPhase::Running => {
                if let Some(stopped_at) = check_job_termination(
                    &mut ctx.job,
                    ctx.native.as_ref(),
                    ctx.started,
                    ctx.limits.deadline,
                    output,
                )? {
                    ctx.stop_shared_channels();
                    phase = RunPhase::Draining { stopped_at };
                }
            }
            RunPhase::Draining { stopped_at } => {
                if ctx.draining_is_complete(stopped_at, out_done && err_done, raw_done) {
                    output
                        .truncated
                        .set_stdout(output.truncated.stdout() || !out_done);
                    output
                        .truncated
                        .set_stderr(output.truncated.stderr() || !err_done);
                    output
                        .truncated
                        .set_raw(output.truncated.raw() || !raw_done);
                    let (failed_checks, failed_truncated) =
                        checks.finish(!raw_done || raw_incomplete);
                    output.failed_checks = failed_checks;
                    output.truncated.set_failed_checks(failed_truncated);
                    if (!raw_done || raw_incomplete)
                        && let Some(archive) = ctx.archive.as_deref_mut()
                    {
                        archive.incomplete();
                    }
                    break;
                }
            }
        }
        // Wake on incoming bytes instead of pacing every drain batch with a sleep
        if !raw_done && matches!(ctx.events, Some(EventChannel::Shared(_))) {
            continue;
        }
        poll_readable_streams(
            &ctx.stdout,
            &ctx.stderr,
            ctx.events.as_ref(),
            out_done,
            err_done,
            raw_done,
        )?;
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    if let Some(warning) = launch_warning
        && !matches!(
            output.termination,
            Termination::Deadline | Termination::Canceled | Termination::Signaled(_)
        )
    {
        eprintln!("{warning}");
    }
    finalize_native_channel(
        ctx.native.as_ref(),
        ctx.native_limit,
        process_boundary,
        matches!(ctx.events, Some(EventChannel::Shared(_))),
        output,
    )
}

pub(super) fn run_inner(
    command: &mut Command,
    limits: Limits,
    input: Option<&[u8]>,
    channels: Option<Channels<'_>>,
    stderr_limit: usize,
    launch: Option<launch::PreparedLaunch>,
    on_started: impl FnOnce(),
) -> io::Result<Result> {
    if cancellation_requested() {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "Capture canceled",
        ));
    }
    ensure_waitable_children()?;
    prepare_command_stdio(command, input)?;
    let started = Instant::now();
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    let observe = super::tasks::observer(launch.as_ref().is_some_and(|plan| plan.observe_tasks));
    #[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
    let observe = |_: &std::os::fd::OwnedFd| ();
    let (child, pidfd, monitor) = {
        let bootstrap = identity::Bootstrap::install(command, started, limits.deadline, observe)?;
        bootstrap.spawn(command, started, limits.deadline)?
    };
    let mut job = Job::new(child, pidfd);
    // The target may run as soon as spawn succeeds
    on_started();
    let pid = job.live()?.0.id();
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    let launch = launch
        .map(|launch| {
            // The supervisor owns the normal deadline; leave headroom for deadline wait snapshots
            let deadline = started
                .checked_add(limits.deadline)
                .and_then(|time| time.checked_add(Duration::from_millis(1500)))
                .ok_or_else(|| io::Error::other("Invalid launch deadline"))?;
            let (child, pidfd) = job.live()?;
            launch.start(child, pidfd, deadline)
        })
        .transpose()?;
    #[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
    let _ = launch;
    let (stdout, stderr) = job.take_pipes()?;
    nonblocking(&stdout)?;
    nonblocking(&stderr)?;
    let (events, native, raw_limit, native_limit, archive) = match channels {
        Some(Channels {
            events,
            native,
            raw_limit,
            native_limit,
            child_fds,
            archive,
        }) => {
            drop(child_fds);
            #[cfg(test)]
            if let EventChannel::Fixture(pipe) = &events {
                nonblocking(pipe)?;
            }
            (Some(events), Some(native), raw_limit, native_limit, archive)
        }
        None => (None, None, 0, 0, None),
    };
    let mut output = Result {
        pid,
        termination: Termination::Unknown,
        elapsed: Duration::ZERO,
        stdout: Vec::new(),
        stderr: Vec::new(),
        raw: Vec::new(),
        failed_checks: Vec::new(),
        native: Vec::new(),
        truncated: TruncatedStreams::default(),
        process_boundary_marker: None,
        launch_receipt: None,
        wait_evidence: None,
    };
    drive_supervision_loop(
        LoopContext {
            job,
            stdout,
            stderr,
            limits,
            stderr_limit,
            started,
            events,
            native,
            raw_limit,
            native_limit,
            archive,
            #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
            launch,
        },
        &mut output,
    )?;
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    if let Some(monitor) = monitor {
        monitor.record(&mut output);
    }
    #[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
    let () = monitor;
    output.elapsed = started.elapsed();
    Ok(output)
}
