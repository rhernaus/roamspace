#!/bin/bash
# The only thing that runs as root in a workspace. Nobody in it can start this with any rights: the service on the
# owner's machine does, from outside. An agent decides nothing here but the names of Debian packages.
#   session <uid> <gid>            after each start. The second time, it does nothing
#   install <package>...
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LC_ALL=C.UTF-8
umask 022
cd /
own=/run/roamspace
case $1 in
  session)
    uid=$2 gid=$3
    [ ! -e "$own/ready" ] || exit 0
    mkdir -p "$own"
    # Until now, the workspace's user could write these. An install script that trusts them could be led to a program of
    # an agent. New files, because someone can still have the old ones open. Only once, because packages add users.
    [ -e "$own/packages" ] || for file in passwd group; do
      { sed "/^[^:]*:[^:]*:$([ $file = passwd ] && echo "$uid" || echo "$gid"):/d" "/usr/local/lib/roamspace/$file"
        [ $file = group ] || echo "t3:x:$uid:$gid:T3 Code:/state/home:/bin/bash"
        [ $file = passwd ] || echo "t3:x:$gid:"; } > "/etc/$file.new"
      mv -f "/etc/$file.new" "/etc/$file"
    done
    touch "$own/packages"
    # A systemd of the user's own needs a part of the control groups for itself. Only the owner of a group may move
    # programs into it, and only a group without programs can be divided.
    groups=/sys/fs/cgroup
    # Never those of the machine itself. It is in `main` if this was interrupted.
    [ -e "$groups/cgroup.controllers" ] && [[ $(cat /proc/1/cgroup) =~ ^0::/(main)?$ ]] || { echo "The container has no control groups of its own." >&2; exit 3; }
    mkdir -p "$groups/main" "$groups/session" 2> /dev/null || { echo "The container engine keeps control groups read-only." >&2; exit 3; }
    for _ in $(seq 20); do
      while read -r pid; do echo "$pid" > "$groups/main/cgroup.procs" || true; done < "$groups/cgroup.procs" 2> /dev/null
      ! echo "+memory +pids" > "$groups/cgroup.subtree_control" 2> /dev/null || break
      sleep 0.1
    done
    grep -qw memory "$groups/cgroup.subtree_control" || { echo "The control groups cannot be divided." >&2; exit 3; }
    chown "$uid:$gid" "$groups/cgroup.procs" "$groups/session" "$groups"/session/cgroup.{procs,threads,subtree_control}
    # Without this folder, systemd thinks that it cannot work here.
    mkdir -p /run/systemd/system /run/user
    install -d -m 700 -o "$uid" -g "$gid" "/run/user/$uid"
    touch "$own/ready"
    ;;
  install)
    shift
    [ -e "$own/packages" ] || { echo "This workspace is not ready for packages." >&2; exit 1; }
    [ $# -gt 0 ]
    for name; do
      # With a - at the end, apt would remove it.
      [[ $name =~ ^[a-z0-9][a-z0-9+.-]*[a-z0-9+]$ ]] || { echo "$name is no name of a package." >&2; exit 1; }
    done
    exec 9> "$own/lock"
    flock 9
    export DEBIAN_FRONTEND=noninteractive TMPDIR=$own/tmp
    install -d -m 700 "$TMPDIR"
    # From here on with the rights that install scripts need, and no others.
    limited() {
      setpriv --no-new-privs --inh-caps=-all \
        --bounding-set=-all,+chown,+dac_override,+fowner,+fsetid,+setgid,+setuid,+setfcap "$@" 9>&-
    }
    if [ -z "$(find "$own/updated" -mmin -720 2> /dev/null)" ]; then
      # Otherwise it also succeeds without an answer.
      limited apt-get -q -o APT::Update::Error-Mode=any update > /dev/null
      touch "$own/updated"
    fi
    for name; do
      limited apt-cache pkgnames "$name" | grep -xF -- "$name" > /dev/null || { echo "Debian has no package $name." >&2; exit 1; }
    done
    # Nothing that is here goes away for it.
    limited apt-get -q -y --no-install-recommends --no-remove -o Dpkg::Options::=--force-confold install -- "$@" > "$own/log" 2>&1 ||
      { grep -E '^(E:|dpkg: error)' "$own/log" | tail -n 5 >&2; exit 1; }
    limited apt-get clean
    ;;
esac
