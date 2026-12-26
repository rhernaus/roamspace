#!/bin/bash
# A systemd for the workspace's user, beside T3 Code. It runs the screens of agents. See screens.py.
# T3 Code does not get to know about it: with XDG_RUNTIME_DIR, it would manage its agents in another way.
set -euo pipefail
XDG_RUNTIME_DIR=/run/user/$(id -u)
export XDG_RUNTIME_DIR
# Only one, for as long as it runs.
exec 9> "$XDG_RUNTIME_DIR/lock"
flock -n 9 || exit 0
echo $$ > /sys/fs/cgroup/session/cgroup.procs
exec /usr/lib/systemd/systemd --user --unit=roamspace.target > /tmp/session.log 2>&1
