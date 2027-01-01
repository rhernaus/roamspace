#!/bin/bash
# pkill and killall. All agents of a workspace are the same user, so a name such as `node` also fits programs of other agents, of
# T3 Code and of roamspace. This stops what the thread that asks started, and says what it left alone. Only against mistakes: an
# agent can use `kill`, or --all.
name=${0##*/} real=/usr/bin/${0##*/}
# On a machine that lends, there are no other agents.
[ -d "${AWAY_ASKS:-/run/away}" ] || exec "$real" "$@"
# The service of the screens ends the browsers of agents with it, also one that runs since before an update.
[[ $({ tr '\0' ' ' < "/proc/$PPID/cmdline"; } 2> /dev/null) != */bin/screens\ serve* ]] || exec "$real" "$@"
signal=TERM words=() given=() rest=() all='' count='' show='' wait='' next=''
# Short options can be in one word, such as -ef. These have no value.
if [ "$name" = pkill ]; then flags='[AcefiLnovx]'; else flags='[egIqrvw]'; fi
for word; do
  # From here on, there are only names.
  if [ ${#rest[@]} -gt 0 ] || [ "$word" = -- ]; then rest+=("$word"); continue; fi
  [[ ! $word =~ ^-[0-9]+${flags}+$ ]] || { given+=("${word%%[!-0-9]*}"); word=-${word##*[0-9]}; }
  if [[ $word =~ ^-${flags}{2,}$ ]] && ! kill -l "${word#-}" > /dev/null 2>&1; then
    for ((i = 1; i < ${#word}; i++)); do given+=("-${word:i:1}"); done
  else given+=("$word"); fi
done
for word in "${given[@]}"; do
  if [ -n "$next" ]; then signal=$word next=''; continue; fi
  case $name:$word in
    *:--all) all=1 ;;
    *:--signal) next=1 ;;
    *:--signal=*) signal=${word#*=} ;;
    # These only show something, or ask about each one.
    *:-l | *:--list | *:-V | *:--version | *:-h | *:-\? | *:--help | killall:-i | killall:--interactive) exec "$real" "$@" ;;
    killall:-s) next=1 ;;
    killall:-s?*) signal=${word#-s} ;;
    pkill:-c | pkill:--count) count=1 ;;
    pkill:-e | pkill:--echo) show=1 ;;
    killall:-w | killall:--wait) wait=1 ;;
    # Such as -9, -KILL and -term. Of pkill, -P and others are no signals.
    *:-[0-9A-Za-z]*) if kill -l "${word#-}" > /dev/null 2>&1; then signal=${word#-}; else words+=("$word"); fi ;;
    *) words+=("$word") ;;
  esac
done
if [ -n "$all" ]; then
  words=(); for word; do [ "$word" = --all ] || words+=("$word"); done
  exec "$real" "${words[@]}"
fi
# With signal 0, they only say what fits. With -A, pkill leaves out this script, which has the name in it too. Of killall, the last signal counts.
if [ "$name" = pkill ]; then said=$("$real" -0 -e -A "${words[@]}" "${rest[@]}"); code=$?; found=$(sed -n 's/^.* killed (pid \([0-9]*\))$/\1/p' <<< "$said")
else said=$("$real" -v "${words[@]}" -s 0 "${rest[@]}" 2>&1); code=$?; found=$(sed -n 's/^Killed .*(\([0-9]*\)) with signal 0$/\1/p' <<< "$said"); fi
if [ -z "$found" ]; then
  # A mistake in the command, or nothing that fits.
  [ "$name" = pkill ] || [ -z "$said" ] || echo "$said" >&2
  [ -z "$count" ] || echo 0
  exit "$code"
fi

parent() { local stat; read -r stat < "/proc/$1/stat" && stat=${stat##*) } && stat=${stat#* } && echo "${stat%% *}"; } 2> /dev/null
declare -A own
for ((pid = $$; pid > 1; pid = $(parent "$pid" || echo 0))); do own[$pid]=1; done
# T3 Code gives OpenCode no ID of the thread, and opencode.js gives it one of the session.
thread() { { tr '\0' '\n' < "/proc/$1/environ"; } 2> /dev/null | sed -n 's/^\(T3CODE_THREAD_ID\|OPENCODE_SESSION_ID\)=\(.*\)/\1 \2/p' | sort -r | head -n 1; }
unit() { { sed -n 's|^0::.*/\([^/]*\.service\)$|\1|p' "/proc/$1/cgroup"; } 2> /dev/null; }
mine=$(thread $$) job=$(unit $$)
# Whose it is. Nothing if it may stop.
whose() {
  local pid=$1 thread unit command
  # The tools of an agent for its screen. Without them, it has to begin anew.
  [[ $({ tr '\0' ' ' < "/proc/$pid/cmdline"; } 2> /dev/null) != */bin/screens\ * ]] || { echo "roamspace"; return; }
  thread=$(thread "$pid") unit=$(unit "$pid")
  if [ -n "$thread" ]; then [ "$thread" = "$mine" ] || echo "another thread"; return; fi
  # A long job has no ID. What it started itself, it can stop.
  [ -z "$unit" ] || [ "$unit" != "$job" ] || return
  # A job has fewer rights than an agent, so it cannot see whose program that is.
  head -c 1 "/proc/$pid/environ" > /dev/null 2>&1 || { echo "another program"; return; }
  for (( ; pid > 0; pid = $(parent "$pid" || echo 0))); do
    command=$({ tr '\0' ' ' < "/proc/$pid/cmdline"; } 2> /dev/null)
    case $command in
      *"/t3 serve --host 127.0.0.1 --port 3773"*) echo "T3 Code"; return ;;
      *"/opt/roamspace/bin/away"*) ;; # of an agent, or its job
      "/usr/lib/systemd/systemd --user"*) break ;;
      # What someone runs who logged in with SSH.
      *"/opt/roamspace/tailscale/tailscaled "*) [ "$pid" != "$1" ] || { echo "roamspace"; return; }; break ;;
      # The first one has everything below it that lost its parent.
      *"/opt/roamspace/"*) [ "$pid" = 1 ] && [ "$1" != 1 ] || { echo "roamspace"; return; } ;;
    esac
  done
  [ -z "$unit" ] || echo "the service $unit"
}
stop=() left=()
for pid in $found; do
  # Not what runs this command, which has the name in it with -f. Nobody means that.
  [ -e "/proc/$pid" ] && [ -z "${own[$pid]:-}" ] || continue
  who=$(whose "$pid")
  if [ -z "$who" ]; then stop+=("$pid"); else left+=("$(cat "/proc/$pid/comm" 2> /dev/null) ($pid) of $who"); fi
done
done=0
for pid in "${stop[@]}"; do
  what=$(cat "/proc/$pid/comm" 2> /dev/null)
  if kill -s "$signal" "$pid"; then
    done=$((done + 1))
    [ -z "$show" ] || echo "$what killed (pid $pid)"
  fi
done
[ -z "$count" ] || echo "$done"
if [ ${#left[@]} -gt 0 ]; then
  { printf '%s left these alone: ' "$name"; printf '%s, ' "${left[@]:0:5}" | sed 's/, $//'; [ ${#left[@]} -le 5 ] || printf ', and %s more' $((${#left[@]} - 5)); echo; } >&2
  echo "It only stops what this thread started. A service stops with \`systemctl --user stop <name>\`. To stop the rest too, which can end the work of other agents, ask the user first, and then add --all." >&2
fi
# One that ended, and that the program above it did not ask about yet, is gone.
while [ -n "$wait" ]; do wait=''; for pid in "${stop[@]}"; do ! grep -qE '^State:\s+[^ZX]' "/proc/$pid/status" 2> /dev/null || wait=1; done; [ -z "$wait" ] || sleep 0.1; done
[ "$done" -gt 0 ]
