#!/usr/bin/env bash
# Lets an agent in a roamspace workspace ask for commands on this machine, which it cannot reach itself. They come
# through a storage bucket. You see each one here. You choose whether it asks you about all of them, or only about
# those that you did not ask for, and the same for what they print. See https://github.com/rhernaus/roamspace
#
# Usage: paste the line that `roamspace relay` shows. It ends with: bash relay.sh '<link>'
#        Behind a web proxy, first: export https_proxy=http://proxy:3128
# Needs: bash 4.4, curl, openssl 1.1.1, and what every Linux has. No rights of an administrator.
set -u -o pipefail
unset secret typed pass inner outer link in_link out_link # If one was exported, commands would see it.
mask=$(umask); umask 077 # Files of relay are only for you. Commands make theirs as always.
LIMIT=${RELAY_LIMIT:-120} # Seconds that a command may take.
MOST=50000                # Bytes of output that are kept, shown and sent at most.
LOG=${RELAY_LOG:-$HOME/relay.log}

# In memory if possible, so that a full disk does no harm.
dir=$(mktemp -d -p /dev/shm 2> /dev/null || mktemp -d) || exit 1
runner='' reader='' code='' began='' ending='The terminal is gone, or you pressed Ctrl-C.'
finish() { # Ends all of the command, also when this session is closed.
  [ -z "$runner" ] || kill -TERM -- "-$runner"
  [ -z "$reader" ] || kill -KILL -- "-$reader"
} 2> /dev/null
trap 'finish; stty echo 2> /dev/null; rm -rf "$dir"; { [ -z "$began" ] || log "Session ended. $ending"; } 2> /dev/null' EXIT
stop() { ending=$1; echo; echo "$1" >&2; exit "${2:-1}"; }
log() { echo "$(date '+%F %T') $*" >> "$LOG"; }
note() { # note <what happened> [command]. Each line of the command has a mark, so that none looks like another note.
  { log "$1" && { [ $# = 1 ] || printf '%s\n' "$2" | sed 's/^/    | /' >> "$LOG"; }; } ||
    stop "The log $LOG cannot be written. ${code:+The command did run, with exit code $code. }Stopped. For another place: export RELAY_LOG=<file>"
}

# ---- The screen
is_plain() { local LC_ALL=C; [[ $1 =~ ^[\ -~]+$ && ${#1} -le 300 ]]; } # Nothing hidden, and not too much to read
is_command() { local LC_ALL=C plain=$'^[\n -~]+$'; [[ $1 =~ $plain && $1 =~ [^[:space:]] && ${#1} -le 16000 ]]; }
is_link() { local LC_ALL=C; [[ $1 =~ ^https://[A-Za-z0-9.:-]+/[A-Za-z0-9._~%/?=\&-]+$ && $1 = "$server"/* ]]; }
measure() { # Of the terminal itself, and 80 by 24 if it does not say
  read -r rows columns < <(stty size < /dev/tty)
  [ "${columns:-0}" -gt 0 ] && [ "${rows:-0}" -gt 0 ] || { rows=24; columns=80; }
  page=$((rows > 9 ? rows - 4 : 5)) width=$((columns > 34 ? columns - 14 : 20))
}
field() { # A label, and text that starts further to the right on every line. So no text can look like a label.
  printf '%-12s' "$1"; printf '%s\n' "$2" | fold -s -w "$width" | sed '2,$s/^/            /'
}
number_lines() { # A number for each line of the command, so that a line that is too wide does not look like two
  local line label=0 mark
  while IFS= read -r line; do
    label=$((label + 1)) mark=$label
    while :; do
      printf '%10s  %s\n' "$mark" "${line:0:width}" || return 1
      line=${line:width} mark=''; [ -n "$line" ] || break
    done
  done
}
draw_head() { # What you have to know about the command
  [ -z "$ask_why" ] || printf '%s\n' "$ask_why" || return 1
  field "Agent says:" "$why" && field "Risk:" "$danger"
}
draw_command() { # To $dir/shown. The command comes last, so that it is right above the question.
  { draw_head && if [[ $command = *$'\n'* ]]; then
      echo "Command:" && printf '%s\n' "$command" | number_lines
    else
      field "Command:" "$command"
    fi; } > "$dir/shown" || return 1
  # If that is more than fits, the start is gone from the screen by then.
  [ "$(wc -l < "$dir/shown")" -le "$page" ] || { echo && draw_head; } >> "$dir/shown"
}
forget() { while read -rsn1 -t "${1:-0.1}"; do :; done; } # Keys that were pressed before now
choose() { # choose <question> <answers>
  forget
  while read -rp "$1 > " key || stop "The terminal is gone."; do
    [ -n "$key" ] && case " $2 " in *" $key "*) return ;; esac
  done
}
turn() { # turn <word for the other key> <key>. Shows $dir/shown page by page. Fails if you stop halfway
  local lines i
  mapfile -t lines < "$dir/shown"
  for ((i = 0; i < ${#lines[@]}; i += page)); do
    printf '%s\n' "${lines[@]:i:page}"
    ((i + page >= ${#lines[@]})) || choose "$((i + page)) of ${#lines[@]} lines. [m] more   [$2] $1" "m $2"
    [ "$key" = "$2" ] && return 1
  done
  return 0
}

# ---- The bucket. Secrets go through pipes and the environment: others can see the arguments of a program.
last_word() { sed 's/^.* //'; }
hmac() { { printf "$inner"; cat; } | openssl dgst -sha256 -binary | { printf "$outer"; cat; } | openssl dgst -sha256 | last_word; }
cipher() { pass="enc-$secret" openssl enc -aes-256-cbc -pbkdf2 -iter 10000 -md sha256 -pass env:pass "$@"; }
use() { # use <secret>: encrypts and signs with this from now on
  local mac_key i byte part
  secret=$1 inner='' outer=''
  mac_key=$(printf 'mac-%s' "$secret" | openssl dgst -sha256 | last_word)
  for ((i = 0; i < 64; i += 1)); do # The two keys of an HMAC, as text for printf
    byte=0; [ "$i" -lt 32 ] && byte=$((16#${mac_key:i*2:2}))
    printf -v part '\\x%02x' $((byte ^ 0x36)); inner+=$part
    printf -v part '\\x%02x' $((byte ^ 0x5c)); outer+=$part
  done
}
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
unpack() { # unpack <direction> <number>: puts the lines of $dir/message in $ask. 1: another number, 2: a wrong signature
  local number mac
  read -r number mac < "$dir/message"
  [ "$number" = "$2" ] || return 1
  tail -n +2 "$dir/message" | tr -d '\n' > "$dir/body" || stop "There is no space for temporary files. Stopped."
  [ "$mac" = "$({ printf '%s' "$id|$1|$2|"; cat "$dir/body"; } | hmac)" ] || return 2
  mapfile -t ask < <(base64 -d < "$dir/body" | cipher -d)
}
receive() { # receive <number>. Fails if that message is not there yet
  web "$in_link" -o "$dir/message"
  [ "$status" = 404 ] && stop "The session was ended at home." 0
  [ "$status" = 200 ] || { echo "The storage does not answer ($status). Trying again."; sleep 5; return 1; }
  unpack in "$1"
  case $? in 1) return 1 ;; 2) stop "This message is not from your workspace, or someone changed it. Stopped." ;; esac
}

run() { # Runs $command apart from this terminal. Sets $code and $by_you, and puts what it said in $dir/out
  local how='' from=$SECONDS
  by_you=''
  rm -f "$dir/pipe" && mkfifo "$dir/pipe" && : > "$dir/rest" || stop "There is no space for temporary files. Nothing ran."
  # It reads on to the end, also if it cannot keep more, because the command would break off otherwise.
  setsid bash -c 'stdbuf -o0 head -c "$1" > "$2/said" || : > "$2/full"; wc -c > "$2/rest"' relay "$MOST" "$dir" \
    < "$dir/pipe" 2> /dev/null & reader=$!
  disown "$reader" # Bash says nothing when it ends.
  (umask "$mask"; exec setsid timeout -k 5 "$LIMIT" bash -c "$command") < /dev/null > "$dir/pipe" 2>&1 & runner=$!
  trap 'how="the user ended it" by_you=1; kill -TERM -- "-$runner" 2> /dev/null' INT # Ctrl-C ends the command, and not relay.
  { wait "$runner"; code=$?
    while kill -0 "$runner"; do wait "$runner"; code=$?; done
    kill -KILL -- "-$runner"
  } 2> /dev/null
  took=$((SECONDS - from))
  [[ $code =~ ^(124|137)$ && $took -ge $LIMIT ]] && how="it was ended after $LIMIT seconds"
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
draw_output() {
  measure
  expand "$dir/out" | cat -v | fold -w $((columns > 34 ? columns - 4 : 30)) | sed 's/^/| /' > "$dir/shown" ||
    stop "The output cannot be shown, so it was not sent. The command did run, with exit code $code."
  [ -s "$dir/shown" ] || echo "(no output)"
}
how_much() { # What you want to decide yourself
  echo
  echo "A second AI compares each command with what you asked, here and in the chat. It can be wrong."
  echo "What you did not ask for always needs your approval."
  choose "What you did ask for:  [a] runs by itself   [e] asks me each time" "a e"
  auto_run='' run_how="needs your approval"; [ "$key" = a ] && auto_run=1 run_how="runs by itself"
  choose "What commands print:   [a] goes to the agent by itself   [e] asks me each time" "a e"
  auto_send='' send_how="needs your approval"; [ "$key" = a ] && auto_send=1 send_how="goes to the agent by itself"
  note "From now on, what you asked for $run_how. What commands print $send_how."
}
wait_for() { echo; echo "Waiting for the agent. [q] stop   [c] choose again"; }

# ---- The link gives a message that only the code opens. It holds two links that work for a few hours, what you asked
# for, and a key. With that key both sides make a new secret, so after this the code and the link are worth nothing.
link=${1:-} server=$(printf '%s\n' "${1:-}" | cut -d/ -f1-3)
is_link "$link" && [[ $link =~ /relay/([0-9a-f]{16})/start\? ]] ||
  stop "Run the whole line that \`roamspace relay\` showed. It ends with a link between quotes."
id=${BASH_REMATCH[1]}
echo "This connects only to $server."
web "$link" -o "$dir/message"
case $status in
  200) ;;
  403 | 404) stop "This line was used before, or it is too old. For a new one, run \`roamspace relay\` again." ;;
  *) stop "The storage cannot be reached ($status)." ;;
esac
while :; do
  read -rp "Code: " typed || stop "The terminal is gone."
  typed=$(printf '%s' "$typed" | tr 'a-z' 'A-Z' | tr -dc 'A-Z')
  if [[ $typed =~ ^[ABCDEFGHJKMNPRSTVWXYZ]{10}$ ]]; then
    # Slow on purpose, so that nobody can try many codes on a copy of the message.
    use "$(pass=$typed openssl enc -aes-256-cbc -pbkdf2 -iter 1000000 -md sha256 -S "$id" -pass env:pass -P < /dev/null |
      sed -n 's/^key=//p' | tr 'A-F' 'a-f')"
    unpack start 0 && break
  fi
  echo "That is not the code. It has 10 letters, such as ABCDE-FGHJK."
done
typed=''
[ "${ask[0]:-}" = 2 ] || stop "This relay.sh is from another version of roamspace. Run the whole line that \`roamspace relay\` showed."
until=${ask[1]:-} join_until=${ask[2]:-} in_link=${ask[3]:-} out_link=${ask[4]:-} goal=${ask[5]:-} theirs=${ask[6]:-}
[[ $until =~ ^[1-9][0-9]{9}$ && $join_until =~ ^[1-9][0-9]{9}$ && $theirs =~ ^[A-Za-z0-9+/=]{100,200}$ ]] &&
  is_link "$in_link" && is_link "$out_link" && is_plain "$goal" || stop "This message is not from roamspace itself. Stopped."
[ "$(date +%s)" -lt "$join_until" ] || stop "This code is too old, or the clock here ($(date '+%F %T')) is wrong."
web "$in_link" -o "$dir/message"
[ "$status" = 200 ] && [ "$(head -c 1 "$dir/message")" = 0 ] ||
  stop "The storage cannot be reached ($status), or this code was used before. For a new one, run \`roamspace relay\` again."
{ openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$dir/key" 2> /dev/null &&
  mine=$(openssl pkey -in "$dir/key" -pubout -outform DER | base64 -w 0) &&
  { echo "-----BEGIN PUBLIC KEY-----"; printf '%s\n' "$theirs" | fold -w 64; echo "-----END PUBLIC KEY-----"; } > "$dir/peer" &&
  new=$({ openssl pkeyutl -derive -inkey "$dir/key" -peerkey "$dir/peer" && printf '%s' "$id|$theirs|$mine"; } |
    openssl dgst -sha256 | last_word) && rm "$dir/key" "$dir/peer"; } || stop "openssl cannot make a key here. Stopped."
me=$(id -un) host=$(hostname)
printf '%s\n' "$mine" "$me" "$host" "$LIMIT" > "$dir/out"
send 0 hello
use "$new"; new=''
measure; echo; field "You asked:" "$goal"
echo "Commands run as $me on $host, $LIMIT seconds each at most. The agent knows that. The log is $LOG."
began=1; note "Session started, as $me on $host. You asked: $goal"
how_much

for ((n = 1; ; n += 1)); do
  code=''; wait_for
  until receive "$n"; do
    [ "$(date +%s)" -lt "$until" ] || stop "The time of this session is over." 0
    read -rsn1 -t 2 key
    case $?$key in 0q) send "$n" bye; stop "Stopped." 0 ;; 0c) how_much; wait_for ;; 1) stop "The terminal is gone." ;; esac
  done
  # Only what roamspace itself sends. Without this, a command hidden in $at would run when bash counts with it.
  kind=${ask[0]:-} at=${ask[1]:-} risk=${ask[2]:-} fits=${ask[3]:-} reason=${ask[4]:-} why=${ask[5]:-}
  printf -v command '%s\n' "${ask[@]:6}"; command=${command%$'\n'}
  [[ ${#ask[@]} -ge 7 && $kind = command && $at =~ ^[1-9][0-9]{9}$ && $risk =~ ^(low|medium|high|unknown)$ && $fits =~ ^(yes|no|unsure|unknown)$ ]] &&
    is_plain "$reason" && is_plain "$why" && is_command "$command" ||
    { note "Stopped at a message that roamspace does not make."; stop "This message is not from roamspace itself. Something may have changed it at home. Stopped."; }
  age=$(($(date +%s) - at)) by=you ask_why=''
  if [ -n "$auto_run" ]; then
    read -rsn1 -t 0.1 key
    case $? in
      0) ask_why="This needs your approval, because you pressed a key." ;;
      1) stop "The terminal is gone." ;;
      *) by=auto ;;
    esac
    # What the user wants can have changed since then.
    [ "$age" -le 120 ] && [ "$age" -ge -120 ] || by=you ask_why="This needs your approval, because it is from $((age / 60)) minutes ago, or the clock here is wrong."
    [ "$fits" = yes ] || by=you ask_why="This needs your approval, because it may not be what you asked for."
  fi

  measure; yes=y key='' danger="$risk. $reason"
  case $risk in high | unknown) yes=yes danger="*** ${risk^^} *** $reason" ;; esac
  [ "$by" = auto ] || printf '\a' # You may be looking elsewhere.
  echo; echo "------------------------------------------------------------"
  draw_command || stop "The command cannot be shown. Stopped."
  if [ "$by" = auto ]; then
    cat "$dir/shown"; echo "You asked for this, so it runs by itself."; key=$yes
  else
    turn refuse n && choose "[$yes] run   [n] refuse   [q] stop" "$yes n q"
  fi
  about="#$n risk=$risk fits=$fits $reason"
  if [ "$key" = "$yes" ] && [ "$(date +%s)" -ge "$until" ]; then
    note "$about Not run, because the time was over:" "$command"; stop "The time of this session is over, so it did not run."
  fi
  age=$(($(date +%s) - at))
  if [ "$key" = "$yes" ] && { [ "$age" -gt 900 ] || [ "$age" -lt -900 ]; }; then
    echo "It did not run: this is from $((age / 60)) minutes ago, or the clock here ($(date '+%F %T')) is wrong."
    note "$about Not run, because it was too old:" "$command"; send "$n" expired; continue
  fi
  if [ "$key" != "$yes" ]; then
    note "$about You refused it:" "$command"
    [ "$key" = q ] && { send "$n" bye; stop "Stopped." 0; }
    read -rp "Tell the agent why, or press Enter: " text && printf '%s' "$text" > "$dir/out"
    send "$n" refused; continue
  fi

  [ "$by" = auto ] && note "$about Runs by itself:" "$command" || note "$about You allowed it:" "$command"
  echo "Running. Ctrl-C ends it."
  run
  note "#$n ended with exit code $code after $took seconds."
  if [ -n "$by_you" ] && [ -n "$auto_run$auto_send" ]; then
    auto_run='' auto_send=''; echo "You ended it, so from now on everything needs your approval. [c] lets you choose again."
    note "You ended #$n, so everything needs your approval again."
  fi
  draw_output; size=$(wc -c < "$dir/out") key=''
  if [ -n "$auto_send" ]; then
    cat "$dir/shown"; send "$n" "ran $code $by"; note "#$n output went to the agent by itself, $size bytes."
    echo "Exit code $code. This went to the agent by itself."
  elif turn "do not send" x && choose "Exit code $code. That was all. [s] send to the agent   [x] do not send" "s x" && [ "$key" = s ]; then
    send "$n" "ran $code $by"; note "#$n you sent the output, $size bytes."; echo "Sent."
  else
    : > "$dir/out"; send "$n" "withheld $code $by"; note "#$n you kept the output."; echo "It was not sent. The agent only hears the exit code."
  fi
done
