//! Two handoffs on one local barrier protect the same C slot in opposite directions

use std::sync::Barrier;
use std::thread;

unsafe extern "C" {
    safe fn publish();
    safe fn reply();
    safe fn receive() -> i32;
}

fn main() {
    let phase = Barrier::new(2);
    thread::scope(|scope| {
        let worker = scope.spawn(|| {
            publish();
            let first = phase.wait();
            phase.wait();
            assert_eq!(receive(), 42);
            first.is_leader()
        });
        let first = phase.wait();
        reply();
        phase.wait();
        assert_ne!(first.is_leader(), worker.join().expect("worker failed"));
    });
}

// C code
/*
static int message;

void publish(void) { message = 21; }
void reply(void) { message *= 2; }
int receive(void) { return message; }
*/
