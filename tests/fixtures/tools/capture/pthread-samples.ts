// Builds independent pthread fixtures for bounded capture tests
// Varies language bindings, call shapes and mutex lifetime histories
// Every fixture includes a same-route successful owner control

export interface PthreadSample {
  readonly name: string;
  readonly extension: "c" | "rs";
  readonly source: string;
  readonly expected: number;
  readonly lifetimes: number;
}

interface RustCase {
  readonly name: string;
  readonly release?: string;
  readonly declarations?: string;
  readonly before?: string;
  readonly worker?: string;
  readonly launch?: string;
  readonly repeat?: number;
  readonly expected?: number;
}

const direct = `let value = unsafe { pthread_mutex_unlock(ptr) }; // CASE_ATTEMPT
        vec![value]`;
const scoped = `thread::scope(|scope| scope.spawn(|| worker(&shared, control)).join().expect("worker"))`;
const cases: readonly RustCase[] = [
  { name: "scoped" },
  { name: "builder", launch: `thread::scope(|scope| thread::Builder::new()
    .spawn_scoped(scope, || worker(&shared, control)).expect("spawn").join().expect("worker"))` },
  { name: "symbol_alias", release: "native_unlock",
    declarations: `unsafe extern "C" {
  #[link_name = "pthread_mutex_unlock"]
  fn native_unlock(mutex: *mut NativeMutex) -> c_int;
}` },
  { name: "qualified", release: "foreign::unlock",
    declarations: `mod foreign {
    use super::{c_int, NativeMutex};
    unsafe extern "C" {
        #[link_name = "pthread_mutex_unlock"]
        pub fn unlock(mutex: *mut NativeMutex) -> c_int;
    }
}` },
  { name: "argument_once", worker: `let calls = std::sync::atomic::AtomicUsize::new(0);
        let argument = || { calls.fetch_add(1, Ordering::Relaxed); ptr };
        let value = unsafe { pthread_mutex_unlock(argument()) }; // CASE_ATTEMPT
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        vec![value]` },
  { name: "helper", declarations: `fn release_target(ptr: *mut NativeMutex) -> c_int {
    unsafe { pthread_mutex_unlock(ptr) } // CASE_ATTEMPT
}`, worker: `vec![release_target(ptr)]` },
  { name: "retry", expected: 2, worker: `let first = unsafe { pthread_mutex_unlock(ptr) }; // CASE_ATTEMPT
        if control { assert_eq!(unsafe { pthread_mutex_lock(ptr) }, 0); }
        let second = unsafe { pthread_mutex_unlock(ptr) }; // CASE_ATTEMPT
        vec![first, second]` },
  { name: "other_owned", worker: `let mut second = MaybeUninit::<NativeMutex>::uninit();
        let other = second.as_mut_ptr();
        init(other);
        assert_eq!(unsafe { pthread_mutex_lock(other) }, 0);
        let value = unsafe { pthread_mutex_unlock(ptr) }; // CASE_ATTEMPT
        assert_eq!(unsafe { pthread_mutex_unlock(other) }, 0);
        assert_eq!(unsafe { pthread_mutex_destroy(other) }, 0);
        vec![value]` },
  { name: "reused", repeat: 2, expected: 2 },
  { name: "ordinary", launch: `{
      let shared = std::sync::Arc::new(shared);
      thread::spawn(move || worker(&shared, control)).join().expect("worker")
    }` },
];

function rustSample(item: RustCase): PthreadSample {
  const release = item.release ?? "pthread_mutex_unlock";
  const declarations = item.declarations ?? "";
  const worker = item.worker ?? (release === "pthread_mutex_unlock" ? direct
    : direct.replace("pthread_mutex_unlock(ptr)", `${release}(ptr)`));
  const launch = item.launch ?? scoped;
  const repeat = item.repeat ?? 1;
  const source = `// Tests a direct Rust pthread call with an error-checking mutex
// Keeps the owner alive while the worker performs the selected operation
// An environment switch runs the same worker as the valid owner

use std::ffi::c_int;
use std::mem::MaybeUninit;
use std::sync::atomic::{AtomicPtr, Ordering};
use std::thread;

#[repr(C, align(8))]
struct NativeMutex { bytes: [u8; 40] }
#[repr(C, align(4))]
struct NativeAttr { bytes: [u8; 4] }

#[link(name = "pthread")]
unsafe extern "C" {
    fn pthread_mutexattr_init(attr: *mut NativeAttr) -> c_int;
    fn pthread_mutexattr_settype(attr: *mut NativeAttr, kind: c_int) -> c_int;
    fn pthread_mutexattr_destroy(attr: *mut NativeAttr) -> c_int;
    fn pthread_mutex_init(mutex: *mut NativeMutex, attr: *const NativeAttr) -> c_int;
    fn pthread_mutex_lock(mutex: *mut NativeMutex) -> c_int;
    fn pthread_mutex_unlock(mutex: *mut NativeMutex) -> c_int;
    fn pthread_mutex_destroy(mutex: *mut NativeMutex) -> c_int;
}
${declarations}

fn init(ptr: *mut NativeMutex) {
    let mut attributes = MaybeUninit::<NativeAttr>::uninit();
    let attr = attributes.as_mut_ptr();
    // These calls initialize one process-private error-checking mutex
    unsafe {
        assert_eq!(pthread_mutexattr_init(attr), 0);
        assert_eq!(pthread_mutexattr_settype(attr, 2), 0);
        assert_eq!(pthread_mutex_init(ptr, attr), 0);
        assert_eq!(pthread_mutexattr_destroy(attr), 0);
    }
}

fn worker(shared: &AtomicPtr<NativeMutex>, control: bool) -> Vec<c_int> {
    let ptr = shared.load(Ordering::Relaxed);
    if control { assert_eq!(unsafe { pthread_mutex_lock(ptr) }, 0); }
    ${worker}
}

fn run(storage: &mut MaybeUninit<NativeMutex>, control: bool) -> Vec<c_int> {
    let ptr = storage.as_mut_ptr();
    init(ptr);
    assert_eq!(unsafe { pthread_mutex_lock(ptr) }, 0);
    let shared = AtomicPtr::new(ptr);
    if control { assert_eq!(unsafe { pthread_mutex_unlock(ptr) }, 0); }
    ${item.before ?? ""}
    let values = ${launch};
    if !control { assert_eq!(unsafe { pthread_mutex_unlock(ptr) }, 0); }
    assert_eq!(unsafe { pthread_mutex_destroy(ptr) }, 0);
    values
}

fn main() {
    let control = std::env::var_os("WL_CONTROL").is_some();
    let mut storage = MaybeUninit::<NativeMutex>::uninit();
    let mut values = Vec::new();
    for _ in 0..${repeat} { values.extend(run(&mut storage, control)); }
    let expected = if control { 0 } else { 1 };
    assert!(values.iter().all(|value| *value == expected));
    println!("attempts={} status={}", values.len(), expected);
}
`;
  return { name: item.name, extension: "rs", source, expected: item.expected ?? 1, lifetimes: repeat };
}

export const rustPthreadSamples: readonly PthreadSample[] = cases.map(rustSample);

interface CCase {
  readonly name: string;
  readonly declarations?: string;
  readonly worker?: string;
  readonly launch?: string;
  readonly repeat?: number;
  readonly expected?: number;
}

const cDirect = `save(job, pthread_mutex_unlock(job->ptr)); // CASE_ATTEMPT`;
const cSingle = `pthread_t thread;
    require(pthread_create(&thread, NULL, worker, &first));
    require(pthread_join(thread, NULL));`;
const cCases: readonly CCase[] = [
  { name: "direct" },
  { name: "symbol_alias", declarations: `extern int alternate_unlock(pthread_mutex_t *) __asm__("pthread_mutex_unlock");`,
    worker: `save(job, alternate_unlock(job->ptr)); // CASE_ATTEMPT` },
  { name: "helper", declarations: `static int release_target(pthread_mutex_t *ptr) {
    return pthread_mutex_unlock(ptr); // CASE_ATTEMPT
}`, worker: "save(job, release_target(job->ptr));" },
  { name: "argument_once", declarations: `static pthread_mutex_t *next_mutex(struct Job *job) {
    ++job->calls;
    return job->ptr;
}`, worker: `save(job, pthread_mutex_unlock(next_mutex(job))); // CASE_ATTEMPT
    if (job->calls != 1) abort();` },
  { name: "retry", expected: 2, worker: `save(job, pthread_mutex_unlock(job->ptr)); // CASE_ATTEMPT
    if (job->control) require(pthread_mutex_lock(job->ptr));
    save(job, pthread_mutex_unlock(job->ptr)); // CASE_ATTEMPT` },
  { name: "other_owned", worker: `pthread_mutex_t other;
    init(&other);
    require(pthread_mutex_lock(&other));
    save(job, pthread_mutex_unlock(job->ptr)); // CASE_ATTEMPT
    require(pthread_mutex_unlock(&other));
    require(pthread_mutex_destroy(&other));` },
  { name: "reused", repeat: 2, expected: 2 },
  { name: "sequential_workers", expected: 2, launch: `pthread_t thread;
    require(pthread_create(&thread, NULL, worker, &first));
    require(pthread_join(thread, NULL));
    struct Job second = { ptr, control, { -1, -1 }, 0, 0 };
    require(pthread_create(&thread, NULL, worker, &second));
    require(pthread_join(thread, NULL));
    total += second.count;` },
  { name: "parallel_workers", expected: 2, launch: `pthread_t left, right;
    struct Job second = { ptr, control, { -1, -1 }, 0, 0 };
    require(pthread_create(&left, NULL, worker, &first));
    require(pthread_create(&right, NULL, worker, &second));
    require(pthread_join(left, NULL));
    require(pthread_join(right, NULL));
    total += second.count;` },
  { name: "callback", declarations: `static struct Job *current;
static int compare(const void *left, const void *right) {
    (void)left;
    (void)right;
    save(current, pthread_mutex_unlock(current->ptr)); // CASE_ATTEMPT
    return 0;
}`, worker: `const int key = 5;
    const int items[] = { 5 };
    current = job;
    if (bsearch(&key, items, 1, sizeof(items[0]), compare) == NULL) abort();
    if (job->count != 1) abort();` },
];

function cSample(item: CCase): PthreadSample {
  const repeat = item.repeat ?? 1;
  const source = `// Tests a C pthread call with an error-checking mutex
// Keeps the owner alive while the worker performs the selected operation
// An environment switch runs the same worker as the valid owner

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

struct Job {
    pthread_mutex_t *ptr;
    int control;
    int values[2];
    int count;
    int calls;
};

static void require(int value) { if (value != 0) abort(); }
static void save(struct Job *job, int value) {
    if (job->count >= 2) abort();
    if (value != (job->control ? 0 : EPERM)) abort();
    job->values[job->count++] = value;
}

static void init(pthread_mutex_t *ptr) {
    pthread_mutexattr_t attr;
    require(pthread_mutexattr_init(&attr));
    require(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    require(pthread_mutex_init(ptr, &attr));
    require(pthread_mutexattr_destroy(&attr));
}

${item.declarations ?? ""}

static void *worker(void *argument) {
    struct Job *job = argument;
    if (job->control) require(pthread_mutex_lock(job->ptr));
    ${item.worker ?? cDirect}
    return NULL;
}

static int run(pthread_mutex_t *ptr, int control) {
    init(ptr);
    require(pthread_mutex_lock(ptr));
    struct Job first = { ptr, control, { -1, -1 }, 0, 0 };
    if (control) require(pthread_mutex_unlock(ptr));
    int total = 0;
    ${item.launch ?? cSingle}
    if (!control) require(pthread_mutex_unlock(ptr));
    total += first.count;
    require(pthread_mutex_destroy(ptr));
    return total;
}

int main(void) {
    const int control = getenv("WL_CONTROL") != NULL;
    pthread_mutex_t storage;
    int attempts = 0;
    for (int index = 0; index < ${repeat}; ++index) attempts += run(&storage, control);
    if (attempts != ${item.expected ?? 1}) abort();
    printf("attempts=%d status=%d\\n", attempts, control ? 0 : EPERM);
    return 0;
}
`;
  return { name: item.name, extension: "c", source, expected: item.expected ?? 1, lifetimes: repeat };
}

export const cPthreadSamples: readonly PthreadSample[] = cCases.map(cSample);
export const cPointerSample = cSample({
  name: "resolved_pointer",
  worker: `int (*call)(pthread_mutex_t *) = pthread_mutex_unlock;
    save(job, call(job->ptr)); // CASE_ATTEMPT`,
});
