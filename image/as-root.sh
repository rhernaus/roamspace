#!/bin/bash
# What a workspace does as root at each start, before T3 Code. Everyone in it can use sudo, so this decides nothing about safety.
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive
umask 022
own=/run/roamspace

# What a workspace from before 0.18.0 had installed. It only kept the names, and its system was another one. The list goes when
# this is done, so after a stop halfway or without a network, the next start does it again.
install_once() {
  local list=/state/.packages-before-0.18.0 names=() name failed=() options=(-q -y -o DPkg::Lock::Timeout=600)
  [ -e "$list" ] || return 0
  mapfile -t names < <(grep . "$list" || true)
  if [ ${#names[@]} -gt 0 ]; then
    apt-get -q -o APT::Update::Error-Mode=any update || return 0
    # One of them can be gone.
    apt-get "${options[@]}" install -- "${names[@]}" || for name in "${names[@]}"; do apt-get "${options[@]}" install -- "$name" || failed+=("$name"); done
    [ ${#failed[@]} -eq 0 ] || echo "It has a new system since roamspace 0.18.0, and that does not have these packages: ${failed[*]}." > /state/system-note
  fi
  rm -f "$list"
  # An agent's own services can need one of these programs, and failed without it.
  runuser -u t3 -- env XDG_RUNTIME_DIR=/run/user/1000 /usr/bin/systemctl --user --no-block start default.target || true
}

# A systemd of the user's own needs a part of the control groups for itself. Only the owner of a group may move programs
# into it, and only a group without programs can be divided.
divide() {
  local groups=/sys/fs/cgroup
  [ -e "$groups/cgroup.controllers" ] && [[ $(cat /proc/1/cgroup) =~ ^0::/$ ]] || { echo "The container has no control groups of its own."; return 1; }
  mkdir -p "$groups/main" "$groups/session" 2> /dev/null || { echo "The container engine keeps control groups read-only."; return 1; }
  for _ in $(seq 20); do
    while read -r pid; do echo "$pid" > "$groups/main/cgroup.procs" || true; done < "$groups/cgroup.procs" 2> /dev/null
    ! echo "+memory +pids" > "$groups/cgroup.subtree_control" 2> /dev/null || break
    sleep 0.1
  done
  grep -qw memory "$groups/cgroup.subtree_control" || { echo "The control groups cannot be divided."; return 1; }
  chown t3:t3 "$groups/cgroup.procs" "$groups/session" "$groups"/session/cgroup.{procs,threads,subtree_control}
  # Without this folder, systemd thinks that it cannot work here.
  mkdir -p /run/systemd/system
  touch "$own/divided"
}

case $1 in
  start)
    mkdir -p "$own"
    # /run is empty at each start. This makes the folders that packages need there, as on any computer.
    systemd-tmpfiles --create --prefix=/run > /dev/null 2>&1 || true
    # Docker looks here before all other places but the user's own. In a workspace from before 0.19.0, those have older plugins.
    [ -e /usr/local/lib/docker/cli-plugins ] || { mkdir -p /usr/local/lib/docker && ln -sfn /opt/roamspace/docker/cli-plugins /usr/local/lib/docker/cli-plugins; } || true
    [ ! -d /run/postgresql ] || chmod 1777 /run/postgresql # for a database of the workspace's user
    install -d -m 700 -o t3 -g t3 /run/user/1000
    divide || echo "So there are no screens in this workspace."
    setsid "$0" after > /var/log/roamspace.log 2>&1 < /dev/null &
    ;;
  after)
    install_once
    # With the newest commands of roamspace. Such as `docker`, of which an older workspace has another one in /usr/local.
    [ ! -e /state/startup.sh ] || PATH=/opt/roamspace/bin:$PATH bash /state/startup.sh || echo "/state/startup.sh failed."
    touch "$own/installed"
    ;;
esac
