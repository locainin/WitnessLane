// Launches the standalone viewer in the local desktop session
// Checks the opener result and identifies matching windows
// Keeps window focus tied to the expected viewer

use std::env;
use std::io;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::process::{self, Limits, Termination};

// Some openers stay alive as long as the browser window does
const LAUNCH_WAIT: Duration = Duration::from_secs(2);
const PROBE_WAIT: Duration = Duration::from_millis(400);
const PROBE_INTERVAL: Duration = Duration::from_millis(200);
const PROBE_OUTPUT: usize = 256 * 1024;

#[derive(Deserialize)]
struct Workspace {
    // Special workspaces may not have a number
    id: Option<i64>,
}

#[derive(Deserialize)]
struct Window {
    address: String,
    class: String,
    title: String,
    workspace: Workspace,
}

enum Match {
    Missing,
    Ambiguous,
    Window(Window),
}

fn hyprctl(args: &[&str]) -> io::Result<Vec<u8>> {
    let mut command = Command::new("hyprctl");
    command.args(args);
    let result = process::run(
        command,
        Limits {
            deadline: PROBE_WAIT,
            output_bytes: PROBE_OUTPUT,
        },
        None,
    )?;
    match result.termination {
        Termination::Exited(0) if !result.truncated.stdout() => Ok(result.stdout),
        Termination::Deadline => Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Hyprland timed out answering the window query",
        )),
        Termination::Canceled => Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "Capture canceled",
        )),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Hyprland did not answer the window query",
        )),
    }
}

fn matching_window(title: &str) -> io::Result<Match> {
    let output = hyprctl(&["-j", "clients"])?;
    let windows: Vec<Window> = serde_json::from_slice(&output).map_err(io::Error::other)?;
    // The per-viewer title avoids selecting an unrelated browser window
    let mut matches = windows
        .into_iter()
        .filter(|window| window.title.contains(title));
    let Some(window) = matches.next() else {
        return Ok(Match::Missing);
    };
    if matches.next().is_some() {
        return Ok(Match::Ambiguous);
    }
    let valid_address = window
        .address
        .strip_prefix("0x")
        .is_some_and(|hex| !hex.is_empty() && hex.bytes().all(|byte| byte.is_ascii_hexdigit()));
    if window.class.is_empty() || !valid_address {
        return Err(io::Error::other(
            "Hyprland returned an incomplete window identity",
        ));
    }
    Ok(Match::Window(window))
}

fn check_window(title: &str, window: &Window) -> io::Result<()> {
    match matching_window(title)? {
        Match::Window(current)
            if current.address == window.address && current.class == window.class =>
        {
            Ok(())
        }
        _ => Err(io::Error::other("the viewer window changed before focus")),
    }
}

fn focus_window(title: &str, window: &Window) -> io::Result<()> {
    // Recheck the unique title, address, and class before changing focus
    check_window(title, window)?;
    let target = format!("address:{}", window.address);
    let modern = format!("hl.dsp.focus({{ window = \"{target}\" }})");
    let modern_rejected = match hyprctl(&["dispatch", &modern]) {
        Ok(result) => result.trim_ascii() != b"ok",
        Err(error) if error.kind() == io::ErrorKind::InvalidData => true,
        Err(error) => return Err(error),
    };
    if modern_rejected {
        // Older Hyprland releases use a different dispatcher
        check_window(title, window)?;
        let result = hyprctl(&["dispatch", "focuswindow", &target])?;
        if result.trim_ascii() != b"ok" {
            return Err(io::Error::other(
                "Hyprland did not accept the focus request",
            ));
        }
    }
    let active: Window =
        serde_json::from_slice(&hyprctl(&["-j", "activewindow"])?).map_err(io::Error::other)?;
    if active.address != window.address
        || active.class != window.class
        || !active.title.contains(title)
    {
        return Err(io::Error::other("Hyprland did not focus the viewer window"));
    }
    Ok(())
}

enum WindowProbe {
    Disabled,
    Active,
    Failed(io::Error),
}

fn wait_for_open(child: &mut Child, title: &str, hyprland: bool) -> Option<String> {
    let started = Instant::now();
    let mut exited = false;
    let mut probe = if hyprland {
        WindowProbe::Active
    } else {
        WindowProbe::Disabled
    };
    loop {
        if !exited {
            match child.try_wait() {
                Ok(Some(status)) if !status.success() => {
                    return Some(format!("xdg-open failed ({status})"));
                }
                Ok(Some(_)) => exited = true,
                Ok(None) => {}
                Err(error) => return Some(format!("Could not check xdg-open ({error})")),
            }
        }
        if matches!(probe, WindowProbe::Active) {
            match matching_window(title) {
                Ok(Match::Window(window)) => {
                    return match focus_window(title, &window) {
                        Ok(()) => None,
                        Err(error) => {
                            let workspace = window
                                .workspace
                                .id
                                .map_or_else(String::new, |id| format!(" on workspace {id}"));
                            Some(format!(
                                "Viewer found{workspace}, but focus could not be confirmed ({error})"
                            ))
                        }
                    };
                }
                Ok(Match::Ambiguous) => {
                    return Some(
                        "Several windows matched the viewer; no window was focused".into(),
                    );
                }
                Ok(Match::Missing) => {}
                Err(error) => probe = WindowProbe::Failed(error),
            }
        }
        if exited {
            match probe {
                WindowProbe::Disabled => {
                    return Some(
                        "Browser open requested; check the browser if it does not appear".into(),
                    );
                }
                WindowProbe::Failed(error) => {
                    return Some(format!(
                        "Browser open requested; window could not be checked ({error})"
                    ));
                }
                WindowProbe::Active => {}
            }
        }
        // A sent request is not proof that a browser displayed the page
        if started.elapsed() >= LAUNCH_WAIT {
            let status = if exited {
                "Browser open requested; no viewer window was confirmed".into()
            } else if let WindowProbe::Failed(error) = probe {
                format!(
                    "Browser open request is still running; window could not be checked ({error})"
                )
            } else {
                "Browser open request is still running; check the browser".into()
            };
            return Some(status);
        }
        thread::sleep(PROBE_INTERVAL);
    }
}

pub(super) fn open(path: &Path, title: &str) {
    let graphical = ["DISPLAY", "WAYLAND_DISPLAY"]
        .iter()
        .any(|name| env::var_os(name).is_some_and(|value| !value.is_empty()));
    if !graphical {
        return;
    }
    let hyprland = env::var("XDG_CURRENT_DESKTOP").is_ok_and(|desktop| {
        desktop
            .split(':')
            .any(|item| item.eq_ignore_ascii_case("Hyprland"))
    });
    let mut child = match Command::new("xdg-open")
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            eprintln!(
                "Could not start xdg-open ({error}); viewer saved at {}",
                path.display()
            );
            return;
        }
    };
    let warning = wait_for_open(&mut child, title, hyprland);
    if !matches!(child.try_wait(), Ok(Some(_))) {
        // The opener may be a browser process that must remain running
        let _ = thread::Builder::new()
            .name("viewer-opener".into())
            .spawn(move || {
                let _ = child.wait();
            });
    }
    if let Some(warning) = warning {
        eprintln!("{warning}; viewer saved at {}", path.display());
    }
}
