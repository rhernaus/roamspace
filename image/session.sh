#!/bin/bash
# A systemd for the workspace's user, beside T3 Code. It runs the screens of agents. See screens.py.
# T3 Code does not get to know about it: with XDG_RUNTIME_DIR, it would manage its agents in another way.
set -euo pipefail
XDG_RUNTIME_DIR=/run/user/$(id -u)
export XDG_RUNTIME_DIR
# If it runs already, this fails, because it has divided this group.
echo $$ > /sys/fs/cgroup/session/cgroup.procs
exec /usr/lib/systemd/systemd --user --unit=roamspace.target > /tmp/session.log 2>&1
