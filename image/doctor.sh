#!/bin/bash
# workspace-doctor: is this workspace ready for work? It changes nothing. `roamspace doctor` runs it from outside too.
failed=0
ok() { echo "ok    $1"; }
bad() { echo "$1  $2"; echo "      $3"; [ "$1" = WARN ] || failed=1; }
check() { local name=$1 state=$2 todo=$3; shift 3; if timeout 20 "$@" > /dev/null 2>&1; then ok "$name"; else bad "$state" "$name" "$todo"; fi; }

check "T3 Code answers" FAIL "Ask the user to run \`roamspace restart\` for this workspace." curl -fsS http://127.0.0.1:3773/.well-known/t3/environment
check "sudo" FAIL "Agents cannot install anything. The user can solve it on the machine: \`roamspace update\`, and then \`roamspace restart\` for this workspace." sudo -n /usr/bin/true
check "the internet" FAIL "Agents and downloads do not work without it. Ask the user whether the machine is online." curl -fsSI https://github.com
check "screens" WARN "See /tmp/session.log and /var/log/roamspace.log." screens list
check "the browser's own sandbox" WARN "Chrome starts without it here." unshare -Ur chroot / true
check "Chrome opens a page" WARN "Run \`google-chrome --headless --dump-dom https://example.com\` to see why not." bash -c 'at=$(mktemp -d); google-chrome --headless --user-data-dir="$at" --dump-dom "data:text/html,<p>opened" | grep opened; code=$?; rm -rf "$at"; exit $code'
check "its own systemd" WARN "Services and jobs with \`systemctl --user\` do not run. /tmp/session.log says why." systemctl --user is-active screens.service
[ -e /run/roamspace/installed ] || echo "-     Packages are still being installed again, or /state/startup.sh is not done. See /var/log/roamspace.log"
while IFS=$'\t' read -r state about todo; do
  case $state in ok) ok "$about" ;; -) echo "-     $about" ;; *) bad "$state" "$about" "$todo" ;; esac
done < <(/opt/roamspace/lib/health)
loop=$(findmnt -nvo SOURCE /state)
case $(cat "/sys/block/${loop#/dev/}/loop/dio" 2> /dev/null) in
  1) ok "direct I/O for the disk" ;;
  0) bad WARN "no direct I/O for the disk" "This workspace can stop for a minute when programs read a lot at the same time. \`roamspace doctor\` on the machine gives the user the command that solves it." ;;
esac
looked=/state/home/.local/state/roamspace/looked
if [ -e /state/no-updates ]; then echo "-     Automatic updates are off, because of /state/no-updates"
elif long=$(find /state/home/.local/state/roamspace -maxdepth 1 -name "failed-*" -mmin +1440 -exec cat {} + 2> /dev/null) && [ -n "$long" ]; then bad WARN "automatic updates" "For more than a day, they fail for: $(paste -sd, <<< "$long"). See /state/home/.local/state/roamspace/upkeep.log."
elif [ -n "$(find /proc/1 -maxdepth 0 -mmin -90)" ] || [ -n "$(find $looked -mmin -180 2> /dev/null)" ]; then ok "automatic updates"
else bad WARN "automatic updates" "They did not finish in the last three hours. See /state/home/.local/state/roamspace/upkeep.log."; fi
codex=/state/codex/AGENTS.md # See start.sh.
if grep -qxF "# This machine is a roamspace workspace" $codex 2> /dev/null && ! grep -qF -e "- **About roamspace:**" $codex; then
  bad WARN "the note for Codex" "It is an old one, and roamspace cannot see where it ends. In $codex, put the text of /etc/claude-code/CLAUDE.md in its place."
fi
waiting=/state/home/.local/state/roamspace/waiting
[ ! -s $waiting ] || [ -e /state/no-updates ] || echo "-     Updates wait: $(cat $waiting)"
ended=$(awk '$1 == "oom_kill" {print $2}' /sys/fs/cgroup/memory.events 2> /dev/null)
[ "${ended:-0}" = 0 ] || echo "-     The memory was full: the system ended $ended programs in this workspace since its last start"
memory=$(awk '/MemTotal/ {total = $2} /MemAvailable/ {left = int(($2 - total / 10) / 1048576); print (left > 0 ? left : 0)}' /proc/meminfo) # See load.sh.
if [ "$memory" -ge 2 ]; then ok "memory: $memory GB free for workspaces"; else bad WARN "memory: $memory GB free for workspaces" "Run less at the same time, or use \`away\`."; fi
if [ "$(cat /proc/sys/fs/inotify/max_user_instances)" -ge 1024 ] && [ "$(cat /proc/sys/fs/inotify/max_user_watches)" -ge 524288 ]; then ok "file watchers"; else bad WARN "file watchers" "Dev servers can stop with \"too many open files\". \`roamspace doctor\` on the machine says what to do."; fi
if timeout 10 docker info > /dev/null 2>&1; then ok "Docker"
elif { read -r docker < /run/away/out/docker; } 2> /dev/null && [ "$docker" != off ]; then
  case $docker in starting | ready) bad WARN "Docker" "It is still starting, or stopped just now. Try again in a minute." ;; *) bad WARN "Docker" "$docker" ;; esac
else echo "-     Docker is off. The user can turn it on with \`roamspace start <workspace> --docker\`"; fi
[ -w /dev/kvm ] && ok "KVM" || echo "-     KVM is not there. The user can turn it on with \`roamspace start <workspace> --devices\`"
compgen -G "/dev/dri/renderD*" > /dev/null || [ -e /dev/nvidiactl ] && ok "GPU" || echo "-     A GPU is not there. If the machine has one, the user can turn it on with \`roamspace start <workspace> --devices\`"
echo "-     Is something else wrong, or is this a fault of roamspace? See /opt/roamspace/docs/known-problems.md in the workspace"
exit $failed
