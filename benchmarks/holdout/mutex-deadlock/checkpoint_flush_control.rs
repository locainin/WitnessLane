//! C requests the other checkpoint resource only after the third successful batch
//! The indexer drops its lock before the final check of the journal

use std::sync::{Barrier, Mutex};
use std::thread;

static JOURNAL: Mutex<()> = Mutex::new(());
static INDEX: Mutex<()> = Mutex::new(());
static BATCH: Barrier = Barrier::new(2);

unsafe extern "C" {
    safe fn complete_batch(writer: i32, round: u32) -> u32;
}

#[unsafe(no_mangle)]
pub extern "C" fn check_index() {
    let _index = INDEX.lock().expect("index lock poisoned");
}

#[unsafe(no_mangle)]
pub extern "C" fn check_journal() {
    let _journal = JOURNAL.lock().expect("journal lock poisoned");
}

fn main() {
    thread::scope(|scope| {
        let writer = scope.spawn(|| {
            for round in 1..=4 {
                let _guard = JOURNAL.lock().expect("journal lock poisoned");
                BATCH.wait();
                assert_eq!(complete_batch(1, round), round);
            }
        });
        let indexer = scope.spawn(|| {
            for round in 1..=4 {
                let guard = INDEX.lock().expect("index lock poisoned");
                BATCH.wait();
                if round == 4 {
                    drop(guard);
                }
                assert_eq!(complete_batch(0, round), 2 * round);
            }
        });
        writer.join().expect("writer failed");
        indexer.join().expect("indexer failed");
    });
}

// C code
/*
#include <stdint.h>

extern void check_index(void);
extern void check_journal(void);

uint32_t complete_batch(int writer, uint32_t round) {
    if (round == 4) {
        if (writer) check_index();
        else check_journal();
    }
    return writer ? round : 2 * round;
}
*/
