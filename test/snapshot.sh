#!/bin/bash
# Runs test/snapshot.test.ts on real btrfs disks, in files that are gone afterwards. Needs btrfs-progs, and root to mount them.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
end() {
  for disk in "$work"/*.disk; do ! mountpoint -q "$disk" || sudo umount "$disk"; done
  rm -rf --one-file-system "$work"
}
trap end EXIT
disk() {
  truncate -s 1G "$work/$1"
  mkfs.btrfs -q "$work/$1"
  mkdir "$work/$1.disk"
  sudo mount -o "loop,noatime$2" "$work/$1" "$work/$1.disk"
  sudo chown "$(id -u):$(id -g)" "$work/$1.disk"
}
disk own ,user_subvol_rm_allowed,flushoncommit
disk strict ''
SNAPSHOT_DISK=$work/own.disk SNAPSHOT_DISK_STRICT=$work/strict.disk npx vitest run test/snapshot.test.ts "$@"
