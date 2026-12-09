//! Run with WitnessLane: wl test.rs
//! Serial control: wl test.rs --env WL_ALIAS_REPLAY_CONTROL=1
//! Native build: rustc --edition=2021 -g test.rs -o test
//! Requires Linux with glibc. No Cargo dependencies.

#![forbid(unsafe_op_in_unsafe_fn)]

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
compile_error!("This fixture uses glibc's qsort_r ABI.");

use std::ffi::{c_int, c_void};
use std::mem::size_of;
use std::sync::{Arc, Barrier, Mutex, PoisonError};
use std::thread::{self, JoinHandle};

type Compare = unsafe extern "C" fn(*const c_void, *const c_void, *mut c_void) -> c_int;

unsafe extern "C" {
    fn qsort_r(base: *mut c_void, count: usize, width: usize, compare: Compare, arg: *mut c_void);
}

const ROUTES: [usize; 8] = [0, 1, 2, 2, 0, 1, 0, 2];

struct Shard {
    preferred: u32,
    committed: u32,
}

struct Registry([Mutex<Shard>; 3]);

impl Registry {
    fn new() -> Self {
        Self([1, 0, 1].map(|preferred| {
            Mutex::new(Shard { preferred, committed: 0 })
        }))
    }

    fn resolve(&self, route: u8) -> &Mutex<Shard> {
        &self.0[ROUTES[usize::from(route & 7)]]
    }
}

#[derive(Clone, Copy)]
struct Job {
    name: &'static str,
    active: u8,
    replay: u8,
}

const JOBS: [Job; 3] = [
    Job { name: "wl-publish", active: 0x10, replay: 0xa5 },
    Job { name: "wl-compact", active: 0x21, replay: 0x93 },
    Job { name: "wl-rotate", active: 0x32, replay: 0x74 },
];

#[repr(C)]
#[derive(Clone, Copy)]
struct Candidate {
    score: u32,
    id: u32,
}

struct SortContext<'a> {
    registry: &'a Registry,
    replay: u8,
}

unsafe extern "C" fn compare_candidate(
    left: *const c_void,
    right: *const c_void,
    opaque: *mut c_void,
) -> c_int {
    // SAFETY: glibc passes two Candidate elements and the original context.
    let (left, right, context) = unsafe {
        (
            left.cast::<Candidate>().read_unaligned(),
            right.cast::<Candidate>().read_unaligned(),
            &*opaque.cast::<SortContext<'_>>(),
        )
    };
    let priority = left.score.cmp(&right.score);
    if priority.is_ne() {
        return priority as c_int;
    }

    let policy = context.registry.resolve(context.replay).lock()
        .unwrap_or_else(PoisonError::into_inner);
    let rank = |c: Candidate| (c.id != policy.preferred, c.id);
    rank(left).cmp(&rank(right)) as c_int
}

#[inline(never)]
fn pick_candidate(registry: &Registry, replay: u8) -> u32 {
    let mut pair = [Candidate { score: 90, id: 1 }, Candidate { score: 90, id: 0 }];
    let mut context = SortContext { registry, replay };
    // SAFETY: both pointers remain valid and disjoint for this synchronous call.
    unsafe {
        qsort_r(pair.as_mut_ptr().cast(), pair.len(), size_of::<Candidate>(),
            compare_candidate, (&mut context as *mut SortContext<'_>).cast());
    }
    pair[0].id
}

fn spawn_job(registry: &Arc<Registry>, job: Job, start: Option<Arc<Barrier>>) -> JoinHandle<u32> {
    let registry = Arc::clone(registry);
    thread::Builder::new().name(job.name.into()).spawn(move || {
        let mut active = registry.resolve(job.active).lock().expect("active shard poisoned");
        if let Some(start) = start {
            start.wait();
        }
        let selected = pick_candidate(&registry, job.replay);
        active.committed += 1;
        selected
    }).expect("cannot spawn job")
}

fn spawn_reader(registry: &Arc<Registry>, start: Option<Arc<Barrier>>) -> JoinHandle<u32> {
    let registry = Arc::clone(registry);
    thread::Builder::new().name("wl-metrics".into()).spawn(move || {
        if let Some(start) = start {
            start.wait();
        }
        registry.resolve(0xc6).lock().expect("metrics shard poisoned").committed
    }).expect("cannot spawn metrics reader")
}

fn main() {
    let control = std::env::var_os("WL_ALIAS_REPLAY_CONTROL").as_deref()
        == Some(std::ffi::OsStr::new("1"))
        || std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--control"));

    let registry = Arc::new(Registry::new());
    for (&job, winner) in JOBS.iter().zip([0, 1, 1]) {
        assert_eq!(spawn_job(&registry, job, None).join().expect("serial job failed"), winner);
    }
    assert_eq!(spawn_reader(&registry, None).join().expect("serial metrics failed"), 1);
    println!("serial replay completed");
    if control {
        return;
    }

    println!("starting concurrent replay");
    let start = Arc::new(Barrier::new(JOBS.len() + 1));
    let jobs = JOBS.map(|job| spawn_job(&registry, job, Some(Arc::clone(&start))));
    let reader = spawn_reader(&registry, Some(start));
    for job in jobs {
        job.join().expect("concurrent job failed");
    }
    reader.join().expect("concurrent metrics failed");
    panic!("unexpected completion of concurrent replay");
}

