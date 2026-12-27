#!/bin/bash
# A systemd for the workspace's user, beside T3 Code. It runs the screens of agents. See screens.py.
# T3 Code does not get to know about it: with XDG_RUNTIME_DIR, it would manage its agents in another way.
set -euo pipefail
XDG_RUNTIME_DIR=/run/user/$(id -u)
export XDG_RUNTIME_DIR
# systemd starts services without the rights of this user's shells. Without this one, the service for the screens cannot see what
# such a shell started there. Not every container engine gives it, and systemd would not start the service then.
settings=$XDG_RUNTIME_DIR/systemd/user/screens.service.d
if ((0x$(sed -n 's/^CapPrm:\t//p' /proc/self/status) >> 19 & 1)); then
  mkdir -p "$settings" && printf '[Service]\nAmbientCapabilities=CAP_SYS_PTRACE\n' > "$settings/rights.conf"
fi
# If it runs already, this fails, because it has divided this group.
echo $$ > /sys/fs/cgroup/session/cgroup.procs
exec /usr/lib/systemd/systemd --user > /tmp/session.log 2>&1
