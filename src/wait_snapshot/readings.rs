use super::WaitSamplingFailure;
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Task {
    pub(crate) pid: u32,
    pub(crate) tid: u32,
    pub(crate) state: char,
    pub(crate) wchan: String,
    pub(crate) syscall: String,
}

fn channel_settled(first: &Task, next: &Task) -> bool {
    first == next
        || (matches!(first.state, 'T' | 't')
            && first.wchan == "0"
            && !next.wchan.is_empty()
            && first.pid == next.pid
            && first.tid == next.tid
            && first.state == next.state
            && first.syscall == next.syscall)
}

type FrozenWords = (Vec<Task>, Vec<Value>);

/// Reads futex words between matching stopped-task readings, resampling once if `wchan` settles.
///
/// # Errors
///
/// Returns [`WaitSamplingFailure::SampleFailed`] if task readings diverge or `read` fails.
pub fn stable_words(
    stopped: Vec<Task>,
    mut read: impl FnMut(&[Task]) -> Result<FrozenWords, WaitSamplingFailure>,
) -> Result<FrozenWords, WaitSamplingFailure> {
    let (next, words) = read(&stopped)?;
    if next == stopped {
        return Ok((stopped, words));
    }
    if stopped.len() != next.len()
        || !stopped
            .iter()
            .zip(&next)
            .all(|(a, b)| channel_settled(a, b))
    {
        return Err(WaitSamplingFailure::SampleFailed);
    }
    // Linux may publish the stop channel after the task state already reads T
    // Discard the first words and take a fresh sample between equal task readings
    let (confirmed, words) = read(&next)?;
    if confirmed != next {
        return Err(WaitSamplingFailure::SampleFailed);
    }
    Ok((next, words))
}
