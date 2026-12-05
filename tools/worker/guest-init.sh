#!/bin/sh
# Keep guest setup independent from the host environment
export PATH=/usr/bin:/bin HOME=/work TMPDIR=/work LD_LIBRARY_PATH=/opt/rust-observe/lib:/usr/lib LANG=C

stop_guest() {
    /bin/busybox poweroff -f
    exit 1
}

# Hide the root supervisor from unprivileged compiler and target processes
/usr/bin/mount -t proc -o hidepid=2,nosuid,nodev,noexec proc /proc || stop_guest
# Keep target processes out of the supervisor's cgroup hierarchy
/usr/bin/mount -t cgroup2 -o nosuid,nodev,noexec cgroup2 /sys/fs/cgroup || stop_guest
/bin/busybox chmod 0700 /sys/fs/cgroup || stop_guest
/bin/busybox mkdir -m 0700 /sys/fs/cgroup/witnesslane || stop_guest
# Limit the target's aggregate scratch files inside the fixed memory guest
/usr/bin/mount -t tmpfs -o size=512M,nosuid,nodev,mode=1777 tmpfs /tmp || stop_guest
/bin/busybox chown 1000:1000 /work || stop_guest
cd /app || stop_guest

# Only the fixed capture entrypoint can speak on the root-owned serial console
/usr/bin/bun --no-env-file --no-install /app/guest.js
/bin/busybox poweroff -f
exit 1
