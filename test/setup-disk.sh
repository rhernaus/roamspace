#!/bin/bash
# Runs `roamspace setup --disk` for real, with sudo, a mount and /etc/fstab. Only for a machine that is thrown away: GitHub's.
# Usage: test/setup-disk.sh <program>
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "This changes the machine, so it only runs at GitHub." >&2; exit 1; }
program=$(realpath "$1")
# GitHub's machines can have more room there.
place=/mnt
[ "$(df --output=avail /mnt | tail -1)" -gt "$(df --output=avail "$HOME" | tail -1)" ] || place=$HOME
# With a space, which ends a field in /etc/fstab.
work="$place/a home"
sudo install -d -o "$(id -u)" -g "$(id -g)" "$work"
export ROAMSPACE_HOME="$work/.roamspace"
disk=$ROAMSPACE_HOME/workspaces
cp /etc/fstab "$HOME/fstab.before"
end() {
  systemctl --user disable --now roamspace roamspace-storage || true
  rm -f ~/.config/systemd/user/roamspace{,-storage}.service ~/.config/systemd/user/roamspace.slice
  ! mountpoint -q "$disk" || sudo umount "$disk"
  sudo cp "$HOME/fstab.before" /etc/fstab
  sudo rm -f /etc/udev/rules.d/60-roamspace.rules
  sudo rm -rf --one-file-system "$work"
}
trap end EXIT
fail() { echo "FAIL  $1" >&2; exit 1; }
# It ends with an error if anything on the machine is wrong.
doctor() { grep -q "$1" <<< "$("$program" doctor)"; }
sudo loginctl enable-linger "$(id -un)"

before=$("$program" doctor) || true
echo "$before"
grep -q '^FAIL  btrfs$' <<< "$before" || fail "the doctor sees before setup that there is no btrfs"
[ ! -e "$ROAMSPACE_HOME" ] || fail "the doctor changes nothing"

said=$("$program" setup --disk 1G --yes)
echo "$said"
grep -q 'is ready for workspaces' <<< "$said" || fail "workspaces can start after setup"
[ "$(findmnt -n -o FSTYPE -M "$disk")" = btrfs ] || fail "the disk is mounted"
[ "$(stat -c '%u %a' "$disk")" = "$(id -u) 700" ] || fail "the disk is of this user"
direct() { sudo udevadm settle; doctor '^ok    direct I/O' || { losetup -l; fail "$1"; }; }
direct "the disk has direct I/O"
doctor '^ok    the service runs' || fail "setup starts the service"
echo "ok    setup makes the disk"

# As after a restart: only with what is in /etc/fstab. The service looks in there too.
systemctl --user stop roamspace
sudo umount "$disk"
! touch "$disk/file" 2> /dev/null || fail "nothing gets in while the disk is not mounted"
doctor 'it is not mounted. Run `sudo mount' || fail "the doctor sees that it is not mounted"
sudo mount "$disk"
for option in noatime user_subvol_rm_allowed flushoncommit; do
  findmnt -n -o OPTIONS -M "$disk" | tr , '\n' | grep -qx "$option" || fail "/etc/fstab has the option $option"
done
doctor '^ok    btrfs$' || fail "workspaces can start on it"
direct "it has direct I/O again"
echo "ok    it comes back from /etc/fstab"

# As a disk from an older version, which is in use.
sudo losetup --direct-io=off "$(findmnt -nvo SOURCE -M "$disk")"
sudo rm /etc/udev/rules.d/60-roamspace.rules
turn_on=$(grep -o "echo 'KERNEL.*" <<< "$("$program" doctor)") || fail "the doctor sees that there is no direct I/O"
sh -ec "$turn_on"
direct "the command of the doctor turns it on"
echo "ok    it turns on direct I/O while the disk is in use"

touch "$disk/work"
if said=$("$program" setup --disk 1G --yes 2>&1); then fail "it makes no second disk"; fi
grep -q 'is on a disk with btrfs already' <<< "$said" || fail "it says that there is a disk"
[ -e "$disk/work" ] || fail "the disk is as it was"
echo "ok    it leaves a disk that is there alone"
