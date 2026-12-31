#!/bin/bash
# How the saves, their second copy, the disk and Tailscale of this workspace are. A line for each, with tabs between: ok, WARN, FAIL
# or -, what it is about, and what to do. doctor.sh shows them all, news.sh tells an agent what is wrong, and upkeep.sh makes room by it.
say() { printf '%s\t%s\t%s\n' "$@"; }

# The service writes this file, and it is gone after a restart.
if { read -r at && read -r problem; } 2> /dev/null < /run/away/out/save; then
  minutes=$((($(date +%s) - at) / 60))
  if [ "$at" = 0 ]; then about="the last save: not since the service started"; else about="the last save: work until $minutes minutes ago"; fi
  if [ -n "$problem" ]; then say WARN "$about" "$problem More about it, on the user's machine: \`roamspace doctor\`."
  # Without agents at work, there is a save every half hour.
  elif [ $minutes -ge 45 ]; then say WARN "$about" "No newer save is done yet: it takes long, or it fails. More about it, on the user's machine: \`roamspace list\`."
  else say ok "$about" ""; fi
else say - "When it was last saved is not known yet" ""; fi
# Empty if it is well, or if there is none.
copy=$(cat /run/away/out/copy 2> /dev/null)
[ -z "$copy" ] || say WARN "the second copy of all saves" "$copy More about it, on the user's machine: \`roamspace status\`."
for at in / /tmp; do
  gb=$(df --output=avail -BG $at | tail -1 | tr -dc 0-9)
  if [ "$gb" -ge 10 ]; then state=ok; elif [ "$gb" -ge 2 ]; then state=WARN; else state=FAIL; fi
  say $state "disk for $at: $gb GB free" "The workspaces on this machine share it. Delete what this one does not need. The largest folders: \`sudo du -xhd2 $at | sort -h | tail\`."
done
# Unless the user turned that off, Tailscale wants a new sign-in after half a year.
if [ -e /state/tailscale/tailscaled.state ] && ends=$(timeout 5 tailscale status --json 2> /dev/null | jq -er .Self.KeyExpiry); then
  if [ "$(date -d "$ends" +%s)" -gt "$(date -d "14 days" +%s)" ]; then state=ok; else state=WARN; fi
  say $state "Tailscale's sign-in: until ${ends%T*}" "After that, the address of this workspace does not work. The user can turn that end off now, with Disable key expiry at https://login.tailscale.com/admin/machines, or sign in again after it: \`roamspace connect <workspace> --tailscale\`, on the machine."
fi
