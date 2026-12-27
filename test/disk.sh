#!/bin/bash
# Runs a command with WORKSPACE_DISK, a btrfs disk in a file that is gone afterwards. Needs btrfs-progs, and root to mount it.
# Usage: test/disk.sh <command>
set -euo pipefail
command -v mkfs.btrfs > /dev/null || sudo apt-get install -qy btrfs-progs
# GitHub's machines have more room there.
place=/mnt
[ "$(df --output=avail /mnt | tail -1)" -gt "$(df --output=avail /tmp | tail -1)" ] || place=/tmp
work=$(sudo mktemp -d -p "$place")
end() { ! mountpoint -q "$work/disk" || sudo umount "$work/disk"; sudo rm -rf --one-file-system "$work"; }
trap end EXIT
sudo chmod 755 "$work"
sudo truncate -s 60G "$work/file"
sudo mkfs.btrfs -q "$work/file"
sudo mkdir "$work/disk"
sudo mount -o loop,noatime,compress=zstd:1,user_subvol_rm_allowed,flushoncommit "$work/file" "$work/disk"
sudo chown "$(id -u):$(id -g)" "$work/disk"
WORKSPACE_DISK=$work/disk "$@"
df -h "$work/disk" | tail -1
