#!/bin/bash
# After each command of an agent: was a program ended because the memory was full, or is the machine overloaded now? Claude Code and
# Codex start it as a hook, and opencode.js for OpenCode. Then the agent hears it, and otherwise nothing. This runs very often, so it starts no program unless there is
# something to say. One agent of the workspace hears it. What it told is gone after a restart, like the count of the system.
here=/run/user/$UID ended=0 told=0 free='' waiting='' news=''
{
  while read -r name count; do [ "$name" != oom_kill ] || ended=$count; done < /sys/fs/cgroup/memory.events
  read -r told < "$here/ended-told"
  while read -r name count _; do
    case $name in MemTotal:) limit=$((count / 10)) ;; MemAvailable:) free=$(((count - limit) / 1048576)) && break ;; esac
  done < /proc/meminfo
  read -r _ _ waiting _ < /proc/pressure/cpu
} 2> /dev/null
if [ "$ended" -gt "$told" ]; then
  echo "$ended" > "$here/ended-told"
  news="The memory was full, so the system ended $((ended - told)) of the programs in this workspace. "
fi
# The same limits as in doctor.sh and away.mjs. A few busy agents do not reach them: with less than 2 GB, the next build or test can
# be ended. A tenth of the memory is not for workspaces, see Machine.ts. For the CPUs, there must be work for all of them, and some
# of it had to wait for a quarter of the last minute.
waiting=${waiting#avg60=} now=''
if [ "${free:-2}" -lt 2 ]; then now="This machine has almost no memory left for its workspaces. "
elif [ "${waiting%.*}" -ge 25 ] 2> /dev/null && read -r load _ < /proc/loadavg && [ "${load%.*}" -ge "$(nproc)" ]; then
  now="This machine is overloaded, so everything here is slow now. "
fi
# `away` says it too, and writes the second file then.
if [ -n "$now" ] && [ -z "$(find "$here/load-told" /tmp/cache/away-hint -mmin -30 2> /dev/null)" ]; then touch "$here/load-told"; news+=$now; fi
[ -z "$news" ] || printf '{"hookSpecificOutput":{"hookEventName":"%s","additionalContext":"%s"}}\n' "$1" \
  "${news}Run heavy commands on another machine, with \`away\` in front of them. \`away --status\` shows which have room."
