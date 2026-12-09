// Defines the command-line entry point for WitnessLane
// Parses source capture options and recording viewer commands
// Reports failures and handles process cancellation

use std::env;
use std::io;
use std::path::Path;

use witnesslane::toolchain::Toolchain;
use witnesslane::viewer;
use witnesslane::{capture, recordings};

mod cli;

fn help() {
    println!(
        "WitnessLane — local C/Rust concurrency evidence\n\n  wl <source.c|source.rs> [--env WL_NAME=value ...] [--tsan | --tsan-companion | --no-tsan]\n       [--deadline SECONDS] [--archive-mib MIB] [--no-open] [--verbose]\n       [--focus-atomic | --focus-lines LINE,LINE,...]\n  wl doctor\n  wl setup                 Prepare the ThreadSanitizer companion\n  wl                       Open the latest retained recording\n  wl view [recording.json]\n\nThe source command compiles and executes the selected program locally.\nIts recording opens in the viewer and is saved locally (use --no-open to skip launching a browser, --verbose for per-check coverage details).\nBy default, one native execution runs all six WitnessLane checks. --tsan instruments that execution. --tsan-companion requests a second, isolated execution of the same source for comparison.\nTarget inputs are supplied through --env. Target arguments and stdin are unavailable."
    );
}

fn view_recording(path: &Path, supervised: bool) -> io::Result<()> {
    let open = if supervised {
        viewer::open_supervised
    } else {
        viewer::open_verified
    };
    let html = open(path).map_err(|error| {
        if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory)
            && matches!(path.try_exists(), Ok(false) | Err(_))
        {
            io::Error::new(error.kind(), format!("Could not find \"{}\". Supply one recording path, or use wl view for the latest capture.", path.display()))
        } else {
            error
        }
    })?;
    println!("{}", html.display());
    Ok(())
}

fn view_recent(first_launch: bool) -> io::Result<()> {
    if let Some(path) = recordings::most_recent()? {
        eprintln!("Opening retained recording \"{}\"", path.display());
        return view_recording(&path, true);
    }
    let message = "No retained recording yet. Capture a source file with wl <source.c|source.rs> or open a saved recording with wl view <recording.json>.";
    if first_launch {
        println!("{message}");
        Ok(())
    } else {
        Err(io::Error::new(io::ErrorKind::NotFound, message))
    }
}

fn run() -> io::Result<()> {
    let mut args = env::args_os().skip(1);
    let Some(first) = args.next() else {
        return view_recent(true);
    };
    if first == "--help" || first == "-h" {
        help();
        return Ok(());
    }
    if first == "--version" || first == "-V" {
        println!("wl {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if first == "doctor" {
        if args.next().is_some() {
            return Err(io::Error::other("wl doctor takes no arguments"));
        }
        println!("Local compiler profile: {}", cli::check_observer()?);
        println!("The C observer compiled and recorded a smoke test.");
        return Ok(());
    }
    if first == "setup" {
        if args.next().is_some() {
            return Err(io::Error::other("wl setup takes no arguments"));
        }
        let mut toolchain = Toolchain::discover()?;
        toolchain.prepare()?;
        println!("Local compiler profile ready: {}", toolchain.identity());
        return Ok(());
    }
    if first == "view" {
        let Some(path) = args.next() else {
            return view_recent(false);
        };
        if args.next().is_some() {
            return Err(io::Error::other("wl view accepts one recording path"));
        }
        return view_recording(Path::new(&path), false);
    }
    let mut source: Option<std::ffi::OsString> = None;
    let mut flag_args = Vec::new();
    let mut all_args = std::iter::once(first).chain(args);
    while let Some(arg) = all_args.next() {
        let text = arg.to_str();
        #[cfg(unix)]
        let starts_with_dash =
            std::os::unix::ffi::OsStrExt::as_bytes(arg.as_os_str()).starts_with(b"-");
        #[cfg(not(unix))]
        let starts_with_dash = text.is_some_and(|value| value.starts_with('-'));
        if source.is_none() && !starts_with_dash {
            source = Some(arg);
            continue;
        }
        let takes_value = matches!(
            text,
            Some("--env" | "--deadline" | "--archive-mib" | "--focus-lines")
        );
        flag_args.push(arg);
        if takes_value && let Some(value) = all_args.next() {
            flag_args.push(value);
        }
    }
    let first = source.ok_or_else(|| io::Error::other("wl expects a source path"))?;
    let arguments = cli::source_arguments(flag_args.into_iter())?;
    let artifact = capture::capture_with_display(
        Path::new(&first),
        None,
        &arguments.environment,
        &arguments.options,
        arguments.compare,
        arguments.verbose,
    )?;
    println!("{}", artifact.display());
    if !arguments.no_open {
        match viewer::open_supervised(&artifact) {
            Ok(viewer) => eprintln!("Viewer: {}", viewer.display()),
            Err(error) => eprintln!(
                "Viewer could not be opened ({error}). Import the retained recording in WitnessLane."
            ),
        }
    }
    Ok(())
}

fn main() {
    if let Some(result) = cli::private_linker() {
        if let Err(error) = result {
            eprintln!("Linker audit: {error}");
            std::process::exit(1);
        }
        return;
    }
    if let Err(error) = witnesslane::process::install_signal_handlers() {
        eprintln!("WitnessLane: Could not install cancellation handlers: {error}");
        std::process::exit(1);
    }
    if let Err(error) = run() {
        eprintln!("WitnessLane: {error}");
        std::process::exit(if error.kind() == io::ErrorKind::Interrupted {
            130
        } else {
            1
        });
    }
}
