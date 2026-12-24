#!/usr/bin/env bash
# Lets an agent in a roamspace workspace ask for commands on this machine, which it cannot reach itself. They come
# through a storage bucket. You see each one here, and nothing runs before you allow it. You see the output before
# you choose to send it. See https://github.com/rhernaus/roamspace
#
# Usage: bash relay.sh          (behind a web proxy: https_proxy=http://proxy:3128 bash relay.sh)
# Needs: bash 4.4, curl, openssl 1.1.1, and what every Linux has. No rights of an administrator.
set -u -o pipefail
unset secret pasted line mac_key inner outer in_link out_link # If one was exported, commands would see it.
mask=$(umask); umask 077 # Files of relay are only for you. Commands make theirs as always.
LIMIT=${RELAY_LIMIT:-120} # Seconds that a command may take.
MOST=50000                # Bytes of output that are kept, shown and sent at most.
LOG=${RELAY_LOG:-$HOME/relay.log}

# In memory if possible, so that a full disk does no harm.
dir=$(mktemp -d -p /dev/shm 2> /dev/null || mktemp -d) || exit 1
runner='' reader='' code=''
finish() { # Ends all of the command, also when this session is closed.
  [ -z "$runner" ] || kill -TERM -- "-$runner"
  [ -z "$reader" ] || kill -KILL -- "-$reader"
} 2> /dev/null
trap 'finish; stty echo 2> /dev/null; rm -rf "$dir"' EXIT
stop() { echo; echo "$1" >&2; exit "${2:-1}"; }
note() { echo "$(date '+%F %T') $*" >> "$LOG" || stop "The log $LOG cannot be written. ${code:+The command did run, with exit code $code. }Stopped. For another place: RELAY_LOG=<file> bash relay.sh"; }

# ---- The screen
is_plain() { local LC_ALL=C; [[ $1 =~ ^[\ -~]+$ && ${#1} -le 300 ]]; } # Nothing hidden, and not too much to read
is_link() { local LC_ALL=C; [[ $1 =~ ^https://[A-Za-z0-9.:-]+/[A-Za-z0-9._~%/?=\&-]+$ ]]; }
measure() { # Of the terminal itself, and 80 by 24 if it does not say
  read -r rows columns < <(stty size < /dev/tty)
  [ "${columns:-0}" -gt 0 ] && [ "${rows:-0}" -gt 0 ] || { rows=24; columns=80; }
}
field() { # A label, and text that starts further to the right on every line. So no text can look like a label.
  printf '%-12s' "$1"; printf '%s\n' "$2" | fold -s -w $((columns > 34 ? columns - 14 : 20)) | sed '2,$s/^/            /'
}
forget() { while read -rsn1 -t "${1:-0.1}"; do :; done; } # Keys that were pressed before now
choose() { # choose <question> <answers>
  forget
  while read -rp "$1 > " key || stop "The terminal is gone."; do
    [ -n "$key" ] && case " $2 " in *" $key "*) return ;; esac
  done
}

# ---- The bucket. Secrets go through pipes and the environment: others can see the arguments of a program.
hmac() { { printf "$inner"; cat; } | openssl dgst -sha256 -binary | { printf "$outer"; cat; } | openssl dgst -sha256 | sed 's/^.* //'; }
cipher() { pass="enc-$secret" openssl enc -aes-256-cbc -pbkdf2 -iter 10000 -md sha256 -pass env:pass "$@"; }
web() { # web <link> <options of curl>. Sets $status to the HTTP status, or to 000 if anything went wrong
  status=$(curl -sS --max-time 30 --max-filesize 100000 --proto '=https' -H 'Cache-Control: no-cache' \
    -w '%{http_code}' -K <(printf 'url = "%s"\n' "$1") "${@:2}" 2> /dev/null) || status=000
}
send() { # send <number> <what happened>, with the output in $dir/out
  local last=/dev/null
  [ "$2" = bye ] && last=$dir/sent # They may not have read that yet.
  { { echo "$2"; cat "$dir/out"; } | cipher -e | base64 -w 0 > "$dir/body" &&
    { echo "$1 $({ printf '%s' "$id|out|$1|"; cat "$dir/body"; } | hmac)"; cat "$dir/body"; echo; cat "$last"; } > "$dir/message"; } ||
    stop "There is no space for temporary files. The answer was not sent."
  trap - INT
  for _ in {1..60}; do
    web "$out_link" -X PUT -H 'content-type:' -o "$dir/reply" --data-binary "@$dir/message"
    [ "$status" = 200 ] && { : > "$dir/out"; mv "$dir/message" "$dir/sent"; return; }
    echo "It cannot be sent now ($status). Trying again. Ctrl-C stops."; sleep 5
  done
  stop "It is not sure that this arrived. Tell your agent what happened. Stopped."
}
receive() { # receive <number>: puts the lines of that message in $ask, or fails if it is not there yet
  local number mac
  web "$in_link" -o "$dir/message"
  [ "$status" = 404 ] && stop "The session was ended at home." 0
  [ "$status" = 200 ] || { echo "The bucket does not answer ($status). Trying again."; sleep 5; return 1; }
  read -r number mac < "$dir/message"
  [ "$number" = "$1" ] || return 1
  tail -n +2 "$dir/message" | tr -d '\n' > "$dir/body" || stop "There is no space for temporary files. Stopped."
  [ "$mac" = "$({ printf '%s' "$id|in|$1|"; cat "$dir/body"; } | hmac)" ] ||
    stop "This message is not from your workspace, or someone changed it. Stopped."
  mapfile -t ask < <(base64 -d < "$dir/body" | cipher -d)
}

run() { # Runs $command apart from this terminal. Sets $code, and puts what it said in $dir/out
  local how='' began=$SECONDS
  rm -f "$dir/pipe" && mkfifo "$dir/pipe" && : > "$dir/rest" || stop "There is no space for temporary files. Nothing ran."
  # It reads on to the end, also if it cannot keep more, because the command would break off otherwise.
  setsid bash -c 'stdbuf -o0 head -c "$1" > "$2/said" || : > "$2/full"; wc -c > "$2/rest"' relay "$MOST" "$dir" \
    < "$dir/pipe" 2> /dev/null & reader=$!
  disown "$reader" # Bash says nothing when it ends.
  (umask "$mask"; exec setsid timeout -k 5 "$LIMIT" bash -c "$command") < /dev/null > "$dir/pipe" 2>&1 & runner=$!
  trap 'how="the user ended it"; kill -TERM -- "-$runner" 2> /dev/null' INT # Ctrl-C ends the command, and not relay.
  { wait "$runner"; code=$?
    while kill -0 "$runner"; do wait "$runner"; code=$?; done
    kill -KILL -- "-$runner"
  } 2> /dev/null
  [[ $code =~ ^(124|137)$ && $((SECONDS - began)) -ge $LIMIT ]] && how="it was ended after $LIMIT seconds"
  for _ in {1..30}; do kill -0 "$reader" 2> /dev/null && sleep 0.1; done
  finish; runner='' reader=''
  trap '' INT # Until it is sent, so that pressing Ctrl-C twice does not lose the output.
  # From here on it does not change anymore, also not by a program that got away.
  { cat "$dir/said" && case $(tr -dc 0-9 < "$dir/rest") in
      0) ;;
      '') printf '\n[relay: something that this started still runs. There can be more output]\n' ;;
      *) printf '\n[relay: cut off here, %s more bytes]\n' "$(tr -dc 0-9 < "$dir/rest")" ;;
    esac && { [ -z "$how" ] || printf '\n[relay: %s]\n' "$how"; }
  } > "$dir/out" && [ ! -e "$dir/full" ] && rm "$dir/said" ||
    stop "There is no space for the output, so it was not sent. The command did run, with exit code $code."
}
show() { # Page by page, so that nothing leaves the screen before you could read it. Fails if you stop halfway
  local lines page i
  measure; page=$((rows > 9 ? rows - 4 : 5))
  expand "$dir/out" | cat -v | fold -w $((columns > 34 ? columns - 4 : 30)) | sed 's/^/| /' > "$dir/shown" ||
    stop "The output cannot be shown, so it was not sent. The command did run, with exit code $code."
  mapfile -t lines < "$dir/shown"
  [ "${#lines[@]}" -gt 0 ] || echo "(no output)"
  for ((i = 0; i < ${#lines[@]}; i += page)); do
    printf '%s\n' "${lines[@]:i:page}"
    ((i + page >= ${#lines[@]})) || choose "$((i + page)) of ${#lines[@]} lines. [m] more   [x] do not send" "m x"
    [ "$key" = x ] && return 1
  done
  return 0
}

# ---- What you paste holds a new secret, two links that work for a few hours, and what you asked for.
echo "Paste what \`roamspace relay\` gave you, with the dot at the end, and press Enter. It is not shown."
stty -echo; pasted=''
while [[ $pasted != *. ]]; do
  read -r line || exit 1
  # Windows can put an empty line after each one. If nothing follows it, only the dot is missing.
  [[ -n $line || -z $pasted ]] || read -r -t 1 line || break
  pasted+=${line//[[:space:]]/}
done
# Never <<< here: bash 4.4 writes that to a file in /tmp.
mapfile -t given < <(printf '%s' "${pasted%.}" | base64 -d 2> /dev/null)
id=${given[0]:-} secret=${given[1]:-} until=${given[2]:-} in_link=${given[3]:-} out_link=${given[4]:-} goal=${given[5]:-}
server=$(printf '%s\n' "$out_link" | cut -d/ -f1-3)
[[ $id =~ ^[0-9a-f]{16}$ && $secret =~ ^[0-9a-f]{64}$ && $until =~ ^[1-9][0-9]{9}$ && $in_link = "$server"/* ]] &&
  is_link "$in_link" && is_link "$out_link" && is_plain "$goal" ||
  { echo "That is not complete. Copy it again. This stops when nothing comes anymore."; forget 5; stop "Stopped."; }
forget 1 # What was copied along would look like keys.
stty echo # Only now: the rest of a wrong text can hold the secret, also over a slow connection.
[ "$(date +%s)" -lt "$until" ] || stop "The time of this session is over, or the clock here ($(date '+%F %T')) is wrong."
mac_key=$(printf 'mac-%s' "$secret" | openssl dgst -sha256 | sed 's/^.* //') inner='' outer=''
for ((i = 0; i < 64; i += 1)); do # The two keys of an HMAC, as text for printf
  byte=0; [ "$i" -lt 32 ] && byte=$((16#${mac_key:i*2:2}))
  printf -v part '\\x%02x' $((byte ^ 0x36)); inner+=$part
  printf -v part '\\x%02x' $((byte ^ 0x5c)); outer+=$part
done
measure; field "You asked:" "$goal"
echo "Commands run as $(id -un) on $(hostname), $LIMIT seconds each at most. The log is $LOG."
echo "This connects only to $server."
web "$in_link" -o "$dir/message"
[ "$status" = 200 ] && [ "$(head -c 1 "$dir/message")" = 0 ] ||
  stop "The bucket cannot be reached ($status), or this text was used before. For a new session, run \`roamspace relay\` again."
: > "$dir/out"
send 0 hello

for ((n = 1; ; n += 1)); do
  code=''; echo; echo "Waiting for the agent. [q] stop"
  until receive "$n"; do
    [ "$(date +%s)" -lt "$until" ] || stop "The time of this session is over." 0
    read -rsn1 -t 2 key; case $?$key in 0q) send "$n" bye; stop "Stopped." 0 ;; 1) stop "The terminal is gone." ;; esac
  done
  # Only what roamspace itself sends. Without this, a command hidden in $at would run when bash counts with it.
  kind=${ask[0]:-} at=${ask[1]:-} risk=${ask[2]:-} reason=${ask[3]:-} why=${ask[4]:-} command=${ask[5]:-}
  [[ ${#ask[@]} = 6 && $kind = command && $at =~ ^[1-9][0-9]{9}$ && $risk =~ ^(low|medium|high|unknown)$ && $command =~ [^\ ] ]] &&
    is_plain "$reason" && is_plain "$why" && is_plain "$command" ||
    { note "stopped: a message that roamspace does not make"; stop "This message is not from roamspace itself. Something may have changed it at home. Stopped."; }

  # The command comes last, so that it is always right above the question.
  measure; yes=y; echo; echo "------------------------------------------------------------"
  field "Agent says:" "$why"
  case $risk in high | unknown) yes=yes; field "Risk:" "*** ${risk^^} *** $reason" ;; *) field "Risk:" "$risk. $reason" ;; esac
  field "Command:" "$command" || stop "The command cannot be shown. Stopped."
  choose "[$yes] run   [n] refuse   [q] stop" "$yes n q"
  if [ "$key" = "$yes" ] && [ "$(date +%s)" -ge "$until" ]; then
    note "expired risk=$risk $command"; stop "The time of this session is over, so it did not run."
  fi
  age=$(($(date +%s) - at))
  if [ "$key" = "$yes" ] && { [ "$age" -gt 900 ] || [ "$age" -lt -900 ]; }; then
    echo "It did not run: this is from $((age / 60)) minutes ago, or the clock here ($(date '+%F %T')) is wrong."
    note "expired risk=$risk $command"; send "$n" expired; continue
  fi
  if [ "$key" != "$yes" ]; then
    note "refused risk=$risk $command"
    [ "$key" = q ] && { send "$n" bye; stop "Stopped." 0; }
    read -rp "Tell the agent why, or press Enter: " text && printf '%s' "$text" > "$dir/out"
    send "$n" refused; continue
  fi

  note "started risk=$risk $command"
  echo "Running. Ctrl-C ends it."
  run
  note "ended exit=$code $command"
  if show && choose "Exit code $code. That was all. [s] send to the agent   [x] do not send" "s x" && [ "$key" = s ]; then
    send "$n" "ran $code"; note "sent $command"; echo "Sent."
  else
    : > "$dir/out"; send "$n" "withheld $code"; note "not sent $command"; echo "It was not sent. The agent only hears the exit code."
  fi
done
