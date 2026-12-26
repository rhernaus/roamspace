#!/bin/bash
# Runs test/snapshot.test.ts on a real btrfs disk, in a file that is gone afterwards. Needs btrfs-progs, and root for the mount.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
loop=
end() {
  ! mountpoint -q "$work/disk" || sudo umount "$work/disk"
  [ -z "$loop" ] || sudo losetup -d "$loop"
  rm -rf --one-file-system "$work"
}
trap end EXIT
mkdir "$work/disk"
truncate -s 2G "$work/image"
mkfs.btrfs -q "$work/image"
loop=$(sudo losetup --find --show "$work/image")
sudo mount -o noatime,user_subvol_rm_allowed "$loop" "$work/disk"
sudo chown "$(id -u):$(id -g)" "$work/disk"
SNAPSHOT_DISK=$work/disk npx vitest run test/snapshot.test.ts "$@"
