#!/bin/bash
# What a workspace does as root, inside itself. Everyone in it can use sudo, so this decides nothing about safety. It
# makes the container behave as a computer that stays: what an agent changes in the system is there again after a
# restart or a move, although only /state is kept. The service on the owner's machine never runs this with more rights
# than the container has, because an agent can change it.
#   start <uid> <gid>     at each start, before T3 Code
#   keep                  writes the changes down now, and gives what root made in /state to the workspace's user
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive
umask 022
own=/run/roamspace image=/usr/local/lib/roamspace
changes=/state/system.tar packages=/state/packages
places=(etc opt root srv usr/local usr/share/keyrings)

give() { chown "$(cat "$own/user")" "$@"; }
restore() { [ ! -s "$changes" ] || tar xpf "$changes" -C /; }
added() { comm -13 "$image/packages" <(apt-mark showmanual | sort); }

keep() {
  exec 8> "$own/lock"
  flock 8
  find /state -xdev -path /state/cache -prune -o -uid 0 -exec chown -h "$(cat "$own/user")" {} + 2> /dev/null || true
  # Until they are all back, those that are missing were not removed by anybody.
  if [ -e "$own/installed" ]; then added; else { added; cat "$packages" 2> /dev/null || true; } | sort -u; fi > "$packages.next"
  give "$packages.next" && mv "$packages.next" "$packages"
  # Something is wrong with the old one, so do not replace it.
  [ -e "$own/restored" ] || return 0
  # Users come back with their packages. The engine writes the names of this machine. What a package or the image
  # brought is there again anyway, except for settings.
  cat "$image/files" /var/lib/dpkg/info/*.list | sed 's|^/||' | grep -v '^etc/' | sort -u > "$own/known"
  (cd / && find "${places[@]}" -xdev ! -type d ! -type s -cnewer "$own/began" 2> /dev/null || true) \
    | grep -vE '^(etc/(passwd|group|g?shadow|subuid|subgid)-?|etc/(hosts|hostname|resolv\.conf|mtab|machine-id|ld\.so\.cache|\.pwd\.lock)|root/\.cache/.*)$' \
    | sort -u | comm -23 - "$own/known" > "$own/changed" || true
  tar cf "$changes.next" -C / --no-recursion --ignore-failed-read -T "$own/changed" 2> /dev/null || true
  if cmp -s "$changes.next" "$changes" || { [ ! -s "$own/changed" ] && [ ! -e "$changes" ]; }; then rm "$changes.next"; else
    give "$changes.next" && mv "$changes.next" "$changes"
  fi
}

# Those that are not in Debian also need their source, which `restore` brought back.
install_again() {
  local missing=()
  mapfile -t missing < <(comm -13 <(dpkg-query -W -f '${Package}\n' | sort -u) <(sort -u "$packages" 2> /dev/null))
  if [ ${#missing[@]} -gt 0 ]; then
    for _ in $(seq 60); do ! apt-get -q -o APT::Update::Error-Mode=any update || break; sleep 10; done
    local options=(-q -y -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confold)
    # One of them can be gone.
    apt-get "${options[@]}" install -- "${missing[@]}" || for name in "${missing[@]}"; do apt-get "${options[@]}" install -- "$name" || failed=1; done
    # Their install scripts can have changed it.
    restore
  fi
}

watch() {
  local failed='' dirty='' waited=0
  install_again
  [ -n "$failed" ] || touch "$own/installed"
  [ ! -e /state/startup.sh ] || bash /state/startup.sh || echo "/state/startup.sh failed."
  touch "$own/seen"
  while sleep 5; do
    if [ /var/log/sudo.log -nt "$own/seen" ]; then dirty=1; touch "$own/seen"; fi
    # Not halfway through an installation, but do not wait forever for a program that stays.
    if pgrep -x sudo > /dev/null; then dirty=1 waited=$((waited + 1)); [ "$waited" -ge 12 ] || continue; fi
    waited=0
    [ -z "$dirty" ] || nice "$0" keep || echo "The changes could not be written down."
    dirty=
  done
}

# A systemd of the user's own needs a part of the control groups for itself. Only the owner of a group may move programs
# into it, and only a group without programs can be divided.
divide() {
  local groups=/sys/fs/cgroup uid=$1 gid=$2
  [ -e "$groups/cgroup.controllers" ] && [[ $(cat /proc/1/cgroup) =~ ^0::/$ ]] || { echo "The container has no control groups of its own."; return 1; }
  mkdir -p "$groups/main" "$groups/session" 2> /dev/null || { echo "The container engine keeps control groups read-only."; return 1; }
  for _ in $(seq 20); do
    while read -r pid; do echo "$pid" > "$groups/main/cgroup.procs" || true; done < "$groups/cgroup.procs" 2> /dev/null
    ! echo "+memory +pids" > "$groups/cgroup.subtree_control" 2> /dev/null || break
    sleep 0.1
  done
  grep -qw memory "$groups/cgroup.subtree_control" || { echo "The control groups cannot be divided."; return 1; }
  chown "$uid:$gid" "$groups/cgroup.procs" "$groups/session" "$groups"/session/cgroup.{procs,threads,subtree_control}
  # Without this folder, systemd thinks that it cannot work here.
  mkdir -p /run/systemd/system
  touch "$own/divided"
}

case $1 in
  start)
    mkdir -p "$own"
    echo "$2:$3" > "$own/user"
    # start.sh had to write these before it could use sudo.
    chmod 644 /etc/passwd /etc/group
    install -d -m 700 -o "$2" -g "$3" "/run/user/$2"
    touch "$own/began"
    if restore; then touch "$own/restored"; else echo "The changes in $changes could not all be put back."; fi
    divide "$2" "$3" || echo "So there are no screens in this workspace."
    setsid "$0" watch > /var/log/roamspace.log 2>&1 < /dev/null &
    ;;
  keep) keep ;;
  watch) watch ;;
esac
