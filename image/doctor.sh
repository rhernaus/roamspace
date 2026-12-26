#!/bin/bash
# workspace-doctor: is this workspace ready for work? It changes nothing. `roamspace doctor` runs it from outside too.
failed=0
ok() { echo "ok    $1"; }
bad() { echo "$1  $2"; echo "      $3"; [ "$1" = WARN ] || failed=1; }
check() { local name=$1 state=$2 todo=$3; shift 3; if timeout 20 "$@" > /dev/null 2>&1; then ok "$name"; else bad "$state" "$name" "$todo"; fi; }
free() { df --output=avail -BG "$1" | tail -1 | tr -dc 0-9; }

check "T3 Code answers" FAIL "Ask the user to run \`roamspace restart\` for this workspace." curl -fsS http://127.0.0.1:3773/.well-known/t3/environment
check "sudo" FAIL "The workspace needs a restart with the newest roamspace." sudo -n /usr/bin/true
check "the internet" FAIL "Is the machine online?" curl -fsSI https://github.com
check "screens" WARN "The machine needs Podman, or Docker 28 or newer. See /tmp/session.log and /var/log/roamspace.log." screens list
check "the browser's own sandbox" WARN "Chrome starts without it here." unshare -Ur chroot / true
check "its own systemd" WARN "See /tmp/session.log." systemctl --user is-active screens.service
if [ ! -e /run/roamspace/installed ]; then echo "-     Packages are still being installed again"
elif [ -s /run/roamspace/missing ]; then bad WARN "packages" "Not installed again: $(paste -sd' ' /run/roamspace/missing). See /var/log/roamspace.log."; else ok "packages"; fi
if [ ! -e /run/roamspace/incomplete ]; then ok "changes to the system"; else bad WARN "changes to the system" "$(cat /run/roamspace/incomplete)"; fi
if { read -r at && read -r problem; } 2> /dev/null < /run/away/out/save; then
  ago=$((($(date +%s) - at) / 60))
  if [ "$at" = 0 ]; then ago="not since the service started"; else ago="$ago minutes ago"; fi
  if [ -n "$problem" ]; then bad WARN "the last save: $ago" "$problem"
  elif [ $((($(date +%s) - at) / 60)) -ge 20 ]; then bad WARN "the last save: $ago" "It should be saved every five minutes. Tell the user: \`roamspace list\` on the machine says more."
  else ok "the last save: $ago"; fi
else echo "-     When it was last saved is not known yet"; fi
looked=/state/cache/roamspace/looked
if [ -e /state/no-updates ]; then echo "-     Automatic updates are off, because of /state/no-updates"
elif long=$(find /state/cache/roamspace -maxdepth 1 -name "failed-*" -mmin +1440 -exec cat {} + 2> /dev/null) && [ -n "$long" ]; then bad WARN "automatic updates" "For more than a day, they fail for: $(paste -sd, <<< "$long"). See /state/cache/roamspace/upkeep.log."
elif [ -n "$(find /proc/1 -maxdepth 0 -mmin -90)" ] || [ -n "$(find $looked -mmin -180 2> /dev/null)" ]; then ok "automatic updates"
else bad WARN "automatic updates" "They did not finish in the last three hours. See /state/cache/roamspace/upkeep.log."; fi
for at in /state /tmp; do
  gb=$(free $at)
  if [ "$gb" -ge 10 ]; then ok "disk for $at: $gb GB free"; else bad "$([ "$gb" -ge 2 ] && echo WARN || echo FAIL)" "disk for $at: $gb GB free" "Look for large folders: du -xhd2 $at | sort -h | tail"; fi
done
memory=$(awk '/MemAvailable/ {print int($2 / 1048576)}' /proc/meminfo)
if [ "$memory" -ge 2 ]; then ok "memory: $memory GB free"; else bad WARN "memory: $memory GB free" "Run less at the same time, or use \`away\`."; fi
if [ "$(cat /proc/sys/fs/inotify/max_user_instances)" -ge 1024 ] && [ "$(cat /proc/sys/fs/inotify/max_user_watches)" -ge 524288 ]; then ok "file watchers"; else bad WARN "file watchers" "Dev servers can stop with \"too many open files\". \`roamspace doctor\` on the machine says what to do."; fi
timeout 10 docker info > /dev/null 2>&1 && ok "Docker" || echo "-     Docker is off. The user can turn it on with \`roamspace start <workspace> --docker\`"
[ -w /dev/kvm ] && ok "KVM" || echo "-     KVM is not there. The user can turn it on with \`roamspace start <workspace> --devices\`"
exit $failed
