#!/bin/bash
# When a session of an agent starts or goes on. Claude Code and Codex say on the input which one that is,
# and opencode.js does it for OpenCode.
# The relay's reviewer is no agent of the user. It must not hear this, or use up what others have to hear. See src/relay.ts.
[ -z "${ROAMSPACE_REVIEWER:-}" ] || exit 0
# Did the workspace restart since this session was here? The folder is gone after that, like all that ran.
here=/run/user/$(id -u)/sessions
read -r session source file < <(timeout 2 jq -r '"\(.session_id) \(.source) \(.transcript_path)"' 2> /dev/null)
if [[ $session =~ ^[A-Za-z0-9_-]{8,64}$ ]]; then
  if [ "$source" = resume ] && [ ! -e "$here/$session" ]; then
    echo "This workspace restarted at $(date -d "@$(stat -c %Y /proc/1)" '+%F %H:%M %Z'), after you were last here. What you had running is gone, such as dev servers, databases and background commands, and so is /tmp. All other files are still there, and services that you enabled with systemctl --user run again. Start what else your work needs."
  fi
  mkdir -p "$here" && touch "$here/$session"
fi
# Does the user read this session? Not one that another agent started, or in which Claude Code writes a title for T3 Code: that one has
# no thread. A hook of Codex does not get the ID of the thread, but its file about the session begins with who started it. See src/t3.ts.
unread=''
if [[ ${T3CODE_THREAD_ID:-} = thread:delegated-task:* || ${CLAUDE_CODE_ENTRYPOINT:-}:${T3CODE_THREAD_ID:-} = t3-code: ]] ||
  head -n 1 "$file" 2> /dev/null | grep -q '"thread_source":"subagent"'; then unread=1; fi
health=$(/opt/roamspace/lib/health)
# Of sessions that start at the same moment, only one is asked to tell the user.
said=/state/home/.config/roamspace waiting=/state/home/.local/state/roamspace/waiting-chosen
mkdir -p $said && exec 9> $said/lock && flock 9 || exit 0
# Each session hears what is wrong, for as long as it is. A line more in health.sh is also told here. The user hears it again after
# 4 hours, if it got worse, or if it was well in between. After a ":" are numbers, which change while it is the same.
declare -A told
while read -r at was name; do told[$name]="$at $was"; done 2> /dev/null < $said/warned
while IFS=$'\t' read -r state about todo; do
  case $state in WARN | FAIL) ;; *) continue ;; esac
  name=${about%%:*} end=''
  read -r at was <<< "${told[$name]:-0 none}"
  if [ $(($(date +%s) - at)) -lt 14400 ] && [ "$was $state" != "WARN FAIL" ]; then end=" The user knows this already."
  elif [ -z "$unread" ]; then
    end=" At the end of your next reply, tell the user in one line, with what to do."
    at=$(date +%s) was=$state
  fi
  echo "Something is wrong with this workspace. $about. $todo$end"
  echo "$at $was $name" >&3
done <<< "$health" 3> $said/warned
# The rest is told once, so it waits for a session that the user reads.
[ -z "$unread" ] || exit 0
if [ -s /state/system-note ]; then
  echo "About this workspace: $(cat /state/system-note) Tell the user, and put back what your work needs."
  rm -f /state/system-note
fi
# From here on it is about updates, at most once a day.
[ ! -e /state/no-updates ] || exit 0
# Which ones wait? upkeep.sh looked. If someone installed packages since, it first has to look again.
if [ -s $waiting ] && [ $waiting -nt /var/lib/dpkg/status ] && [ -z "$(find $said/told-updates -mmin -1440 2> /dev/null)" ]; then
  touch $said/told-updates
  echo "Updates wait in this workspace: $(cat $waiting). Only security fixes, Google Chrome and the agents themselves are updated automatically. Install these if that suits your work now, or tell the user that you can."
fi
# Is there a newer roamspace? For each version.
version=$(cat /state/home/.local/state/roamspace/newest 2> /dev/null) || exit 0
mine=$(cat /run/away/out/version 2> /dev/null) || exit 0
[ -n "$version" ] && [ "$version" != "$mine" ] && [ "$(printf '%s\n' "$mine" "$version" | sort -V | tail -1)" = "$version" ] || exit 0
[ ! -e "$said/skip-$version" ] && [ -z "$(find "$said/told-$version" -mmin -1440 2> /dev/null)" ] || exit 0
touch "$said/told-$version"
echo "roamspace $version is out. This workspace runs on $mine. At the end of your next reply, tell the user in one line, with https://github.com/rhernaus/roamspace/releases/tag/v$version. If they want it on all their machines, run \`roamspace update --all --restart\` in here, which says how to get their yes. If they do not want it: touch $said/skip-$version"
