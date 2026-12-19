//! The renderer and display swap ownership of the two C buffers after each frame

use std::sync::Barrier;
use std::thread;

unsafe extern "C" {
    static mut FRAMES: [u32; 2];
    fn draw(back: usize, level: u32);
}

fn main() {
    let swap = Barrier::new(2);
    let mut displayed = [0; 4];
    thread::scope(|scope| {
        let renderer = scope.spawn(|| {
            for step in 0..4 {
                // SAFETY: this round gives only the renderer access to the back buffer
                unsafe { draw(1 - step % 2, step as u32 + 2) };
                swap.wait();
            }
        });
        for (step, value) in displayed.iter_mut().enumerate() {
            // SAFETY: the renderer writes the opposite slot and waits before reuse
            *value = unsafe { FRAMES[step % 2] };
            swap.wait();
        }
        renderer.join().expect("render failed");
    });
    assert_eq!(displayed, [10, 20, 30, 40]);
    // SAFETY: the renderer has terminated, leaving the last frame ready
    let final_frame = unsafe { FRAMES[0] };
    assert_eq!(final_frame, 50);
}

// C code
/*
#include <stddef.h>
#include <stdint.h>

uint32_t FRAMES[2] = {10, 0};

void draw(size_t back, uint32_t level) {
    FRAMES[back] = level * 10;
}
*/
