// Tests bounded raw event archive storage
// Exercises retention quotas, truncation and safe file handling
// Checks archived bytes and their recorded digest

use std::fs;
use std::io::ErrorKind;

use sha2::{Digest, Sha256};
use witnesslane::event_archive::{ArchiveBudget, EventArchive};

use crate::manifest_impl as manifest;

fn run_directory(root: &std::path::Path) -> std::path::PathBuf {
    let path = root.join(uuid::Uuid::new_v4().to_string());
    fs::create_dir(&path).expect("create directory");
    path
}

fn interrupted_archive(root: &std::path::Path) -> std::path::PathBuf {
    let run = root.join("11111111-1111-4111-8111-111111111111");
    fs::create_dir(&run).expect("create directory");
    let output =
        std::process::Command::new(std::env::current_exe().expect("locate test executable"))
            .args([
                "--exact",
                "event_archive::interrupted_publication_recovers_quota",
            ])
            .env("WL_TEST_ARCHIVE_ROOT", root)
            .output()
            .expect("run command");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    run
}

#[test]
fn archive_hashes_bounded_prefix() {
    let root = tempfile::tempdir().expect("create temp dir");
    let run = run_directory(root.path());
    let mut archive = EventArchive::create(
        root.path(),
        &run,
        6,
        ArchiveBudget {
            aggregate_bytes: 12,
            reserve_bytes: 0,
        },
    )
    .expect("create file");

    archive.push(b"first\nsecond\n");
    archive.push(b"third\n");
    let pending = archive.finish().expect("finish stream");
    let receipt = pending.receipt();
    assert_eq!(receipt.bytes, 6);
    assert!(receipt.truncated);
    assert_eq!(receipt.sha256, format!("{:x}", Sha256::digest(b"first\n")));
    assert!(!run.join("events.ndjson").exists());
    let published = pending.publish().expect("publish archive");
    fs::write(run.join("manifest.json"), b"{}").expect("write file");
    published.commit().expect("commit archive");
    assert_eq!(
        fs::read(run.join("events.ndjson")).expect("read file"),
        b"first\n"
    );
}

#[test]
fn archives_share_locked_quota() {
    let root = tempfile::tempdir().expect("create temp dir");
    let first = run_directory(root.path());
    let second = run_directory(root.path());
    let budget = ArchiveBudget {
        aggregate_bytes: 8,
        reserve_bytes: 0,
    };
    let mut archive = EventArchive::create(root.path(), &first, 6, budget).expect("create file");

    assert_eq!(
        EventArchive::create(root.path(), &second, 6, budget)
            .err()
            .expect("create event archive")
            .kind(),
        ErrorKind::WouldBlock
    );
    archive.push(b"first\n");
    let published = archive
        .finish()
        .expect("finish stream")
        .publish()
        .expect("publish archive");
    fs::write(first.join("manifest.json"), b"{}").expect("write file");
    published.commit().expect("commit archive");
    let mut archive = EventArchive::create(root.path(), &second, 6, budget).expect("create file");

    assert_eq!(archive.limit(), 2);
    archive.push(b"abc");
    let pending = archive.finish().expect("finish stream");
    assert_eq!(pending.receipt().bytes, 2);
    assert!(pending.receipt().truncated);
    drop(pending);
    assert!(!second.join("events.ndjson").exists());
    assert_eq!(fs::read_dir(&second).expect("read directory").count(), 0);
}

#[test]
fn archive_preserves_disk_reserve() {
    let root = tempfile::tempdir().expect("create temp dir");
    let run = run_directory(root.path());
    let result = EventArchive::create(
        root.path(),
        &run,
        6,
        ArchiveBudget {
            aggregate_bytes: 8,
            reserve_bytes: u64::MAX,
        },
    );
    assert_eq!(
        result.err().expect("operation should succeed").kind(),
        ErrorKind::StorageFull
    );
    assert_eq!(fs::read_dir(&run).expect("read directory").count(), 0);
}

#[test]
fn rejects_archive_link_entries() {
    let root = tempfile::tempdir().expect("create temp dir");
    let earlier = run_directory(root.path());
    let run = run_directory(root.path());
    let other = root.path().join("other");
    fs::write(&other, b"keep").expect("write file");
    std::os::unix::fs::symlink(&other, earlier.join("events.ndjson")).expect("create symlink");
    let budget = ArchiveBudget {
        aggregate_bytes: 12,
        reserve_bytes: 0,
    };

    let result = EventArchive::create(root.path(), &run, 10, budget);
    assert_eq!(
        result.err().expect("create event archive").kind(),
        ErrorKind::InvalidData
    );
    assert_eq!(fs::read(other).expect("read file"), b"keep");
}

#[test]
fn failed_manifest_write_rolls_back_archive() {
    let root = tempfile::tempdir().expect("create temp dir");
    let run = run_directory(root.path());
    let next = run_directory(root.path());
    let budget = ArchiveBudget {
        aggregate_bytes: 6,
        reserve_bytes: 0,
    };
    let mut archive = EventArchive::create(root.path(), &run, 6, budget).expect("create file");
    archive.push(b"events");
    let published = archive
        .finish()
        .expect("finish stream")
        .publish()
        .expect("publish archive");
    fs::create_dir(run.join("manifest.json")).expect("create directory");
    assert!(manifest::write(&run, b"{}", manifest::Publication::Create).is_err());
    assert!(manifest::write(&run, b"{}", manifest::Publication::Replace).is_err());
    drop(published);

    assert!(!run.join("events.ndjson").exists());
    assert!(run.join("manifest.json").is_dir());
    assert_eq!(
        EventArchive::create(root.path(), &next, 6, budget)
            .expect("create file")
            .limit(),
        6
    );
}

#[test]
fn commit_requires_completed_manifest() {
    let root = tempfile::tempdir().expect("create temp dir");
    let run = run_directory(root.path());
    let mut archive = EventArchive::create(
        root.path(),
        &run,
        6,
        ArchiveBudget {
            aggregate_bytes: 6,
            reserve_bytes: 0,
        },
    )
    .expect("create file");
    archive.push(b"events");
    assert!(
        archive
            .finish()
            .expect("finish stream")
            .publish()
            .expect("publish archive")
            .commit()
            .is_err()
    );
    assert!(!run.join("events.ndjson").exists());
}

#[test]
fn interrupted_publication_recovers_quota() {
    const ROOT: &str = "WL_TEST_ARCHIVE_ROOT";
    if let Some(root) = std::env::var_os(ROOT) {
        let root = std::path::Path::new(&root);
        let run = root.join("11111111-1111-4111-8111-111111111111");
        let mut archive = EventArchive::create(
            root,
            &run,
            6,
            ArchiveBudget {
                aggregate_bytes: 6,
                reserve_bytes: 0,
            },
        )
        .expect("create file");
        archive.push(b"events");
        if std::env::var_os("WL_TEST_ARCHIVE_PENDING").is_some() {
            std::process::exit(0);
        }
        let _published = archive
            .finish()
            .expect("finish stream")
            .publish()
            .expect("publish archive");
        std::process::exit(0);
    }

    let root = tempfile::tempdir().expect("create temp dir");
    let run = interrupted_archive(root.path());
    assert_eq!(
        fs::read(run.join("events.ndjson")).expect("read file"),
        b"events"
    );
    let next = run_directory(root.path());
    let archive = EventArchive::create(
        root.path(),
        &next,
        6,
        ArchiveBudget {
            aggregate_bytes: 6,
            reserve_bytes: 0,
        },
    )
    .expect("create file");
    assert_eq!(archive.limit(), 6);
    assert!(!run.join("events.ndjson").exists());
}

#[test]
fn recovery_never_follows_archive_symlink() {
    use std::os::unix::fs::symlink;

    let root = tempfile::tempdir().expect("create temp dir");
    let run = interrupted_archive(root.path());
    let outside = root.path().join("outside");
    fs::write(&outside, b"keep").expect("write file");
    fs::remove_file(run.join("events.ndjson")).expect("remove file");
    symlink(&outside, run.join("events.ndjson")).expect("create symlink");
    let next = run_directory(root.path());
    let result = EventArchive::create(
        root.path(),
        &next,
        6,
        ArchiveBudget {
            aggregate_bytes: 6,
            reserve_bytes: 0,
        },
    );

    assert_eq!(
        result.err().expect("operation should succeed").kind(),
        ErrorKind::InvalidData
    );
    assert_eq!(fs::read(outside).expect("read file"), b"keep");
}
