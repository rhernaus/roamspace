#!/usr/bin/env bash
# Lets an agent in a roamspace workspace ask for commands on this machine, which it cannot reach itself. They come
# through a storage bucket. You see each one here. You choose whether it asks you about all of them, or only about
# those that you did not ask for, and the same for what they print. See https://github.com/rhernaus/roamspace
#
# Usage: paste the line that `roamspace relay` shows. It ends with: bash relay.sh '<link>'
#        Behind a web proxy, first: export https_proxy=http://proxy:3128
#        Does the full screen not work well in your terminal? Press p, or first: export RELAY_PLAIN=1
# Needs: bash 4.4, curl, openssl 1.1.1, and what every Linux has. No rights of an administrator.
set -u -o pipefail
unset secret typed pass inner outer link in_link out_link # If one was exported, commands would see it.
mask=$(umask); umask 077 # Files of relay are only for you. Commands make theirs as always.
LIMIT=${RELAY_LIMIT:-120} # Seconds that a command may take.
MOST=50000                # Bytes of output that are kept, shown and sent at most.
LOG=${RELAY_LOG:-$HOME/relay.log}

# In memory if possible, so that a full disk does no harm.
dir=$(mktemp -d -p /dev/shm 2> /dev/null || mktemp -d) || exit 1
runner='' reader='' code='' began='' over='' gone='' step='' n=1 ending='The terminal is gone, or you pressed Ctrl-C.'
finish() { # Ends all of the command, also when this session is closed.
  [ -z "$runner" ] || kill -TERM -- "-$runner"
  [ -z "$reader" ] || kill -KILL -- "-$reader"
} 2> /dev/null
leave() { # However this ends, your agent hears it, unless the storage is away.
  trap '' HUP INT TERM
  close_view; finish
  if [ -n "$began" ] && [ -z "$over" ]; then
    case $step in
      runs) pack "$n" unknown /dev/null && mv "$dir/message" "$dir/sent"; n=$((n + 1)) ;;
      ran) pack "$n" "withheld $code $by" /dev/null && mv "$dir/message" "$dir/sent"; n=$((n + 1)) ;;
      sent) n=$((n + 1)) ;;
    esac
    pack "$n" bye /dev/null && put -m 5
  fi
  rm -rf "$dir"
  [ -z "$began" ] || log "Session ended. $ending"
} 2> /dev/null
trap leave EXIT; trap 'exit 130' INT
trap 'gone=1' HUP TERM # `press` looks at it. If this stopped inside `read -t`, the alarm of that would end `leave` halfway.
stop() { ending=$1; close_view; echo; echo "$1${began:+ The log is $LOG.}" >&2; exit "${2:-1}"; }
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
  resized=''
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
draw_command() { # The command comes last, so that it is right above the question.
  local all
  all=$(draw_head && if [[ $command = *$'\n'* ]]; then
    echo "Command:" && printf '%s\n' "$command" | number_lines
  else
    field "Command:" "$command"
  fi) || return 1
  printf '\n---- #%s, %s %s\n%s\n' "$n" "$(date +%H:%M)" "$(printf -- '-%.0s' {1..40})" "$all"
  # If that is more than fits, the start is gone from the screen by then.
  [ "$(printf '%s\n' "$all" | wc -l)" -le $((page - 2)) ] || { echo && draw_head; }
}
draw_output() { expand "$dir/out" | cat -v | fold -w $((columns > 34 ? columns - 4 : 30)) | sed 's/^/| /'; }

# There are two views of the same text. The plain one prints it line by line. The full one has a bar with a timer, and the
# question at the bottom, and you can scroll. Both keep all in $lines, and ask only after you saw all of it.
full=1; [ -z "${RELAY_PLAIN:-}" ] && [ "${TERM:-dumb}" != dumb ] || full=''
lines=() view=0 hint='' typed='' state='' since=0 color=7 is_open='' resized=''
open_view() { # Lines that are too long do not go on below, because the bar would move.
  [ -n "$full" ] || return 0
  stty -echo; printf '\e[?1049h\e[?7l'; is_open=1; measure
}
close_view() { [ -z "$is_open" ] || { is_open=''; printf '\e]0;relay\a\e[0m\e[?7h\e[?1049l'; stty echo; }; }
flip() { if [ -n "$full" ]; then close_view; full=''; else full=1; open_view; fi; }
now_is() { # now_is <state> <color>: for the bar, and for the title of the window. Never with text of an agent
  state=$1 color=$2 since=$SECONDS
  [ -z "$is_open" ] || printf '\e]0;relay: %s\a' "$1"
}
bar() {
  local time=$((SECONDS - since)) left right=" until $ends "
  printf -v left ' relay on %s | %s %d:%02d' "$host" "$state" $((time / 60)) $((time % 60))
  printf -v left '%-*s' $((columns - ${#right})) "$left"
  printf '\e[1;1H\e[0;30;4%sm%s\e[0m' "$color" "${left:0:columns - ${#right}}$right"
}
paint() { # The start of a line says what it is. Text of others never starts a line, so it cannot get such a color.
  case $1 in
    '---- '*) printf '\e[1;36m%s' "$1" ;;
    'Risk:       ***'*) printf '\e[1;31m%s' "$1" ;;
    'Risk:       medium'*) printf '\e[33m%s' "$1" ;;
    'Risk:       low'*) printf '\e[32m%s' "$1" ;;
    'Agent says: '* | 'Command:'* | 'You asked:  '*) printf '\e[1m%s\e[0m%s' "${1:0:12}" "${1:12}" ;;
    '| '*) printf '\e[2m|\e[0m%s' "${1:1}" ;;
    *) printf '%s' "$1" ;;
  esac
}
draw() { # All of the full view, at once
  [ -n "$is_open" ] || return 0
  local i foot
  mapfile -t foot < <(printf '%s\n' "$hint" | fold -s -w "$columns")
  page=$((rows - 2 - ${#foot[@]})); [ "$page" -gt 0 ] || page=1
  [ "$view" -le $((${#lines[@]} - page)) ] || view=$((${#lines[@]} - page))
  [ "$view" -ge 0 ] || view=0
  printf '%s' "$(
    bar
    for ((i = view; i < view + page; i += 1)); do printf '\n'; paint "${lines[i]:-}"; printf '\e[0m\e[K'; done
    printf '\n\e[1m%s\e[0m\e[K' "${foot[@]}"
    printf '\n'; draw_typed
  )"
}
draw_typed() { # Only the last line, because this can go over a slow connection.
  printf '\e[G> %s\e[K' "${typed: -$((${#typed} < columns - 4 ? ${#typed} : columns - 4))}"
}
say() { # Adds lines at the end
  local part
  mapfile -t part < <(printf '%s\n' "$1" | fold -s -w "$columns"); lines+=("${part[@]}")
  if [ -n "$is_open" ]; then view=${#lines[@]}; draw; else printf '%s\n' "${part[@]}"; fi
}
show_hint() { if [ -n "$is_open" ]; then view=${#lines[@]}; draw; else printf '%s\n' "$hint" | fold -s -w "$columns"; fi; }
press() { # press <seconds>. Sets $k to a sign, to the name of another key, or to nothing if there was none
  local more=''
  k=''; IFS= read -rsn1 -t "$1" k
  case $? in 0) [ -n "$k" ] || k=enter ;; 1) stop "The terminal is gone." ;; *) k='' ;; esac
  [ -z "$gone" ] || stop "The terminal is gone."
  if [ "$k" = $'\e' ]; then
    IFS= read -rsn2 -t 0.2 more
    case $more in '[A' | OA) k=up ;; '[B' | OB) k=down ;; '[5') k=back ;; '[6') k=next ;; *) k=other ;; esac
    case $more in '[5' | '[6') read -rsn1 -t 0.2 ;; esac
  fi
  [ -z "$is_open" ] || { printf '\e7'; bar; printf '\e8'; }
}
scroll() {
  case $k in up) view=$((view - 1)) ;; down) view=$((view + 1)) ;; back) view=$((view - page)) ;; next | enter) view=$((view + page)) ;; *) return ;; esac
  draw
}
forget() { while read -rsn1 -t "${1:-0.1}"; do :; done; } # Keys that were pressed before now
is_answer() { # is_answer <answers>. Puts what you typed in $key and $text. Only an answer with a : can have words after it
  key=${typed%% *} text=${typed#"${typed%% *}"} typed=''
  key=${key,,} key=${key%:} text=${text# }
  case " $1 " in *" $key: "*) [ -n "$key" ] ;; *" $key "*) [ -n "$key" ] && [ -z "$text" ] ;; *) return 1 ;; esac
}
input() { # input <question>. Sets $typed. For what is not a choice
  if [ -z "$is_open" ]; then read -rp "$1 > " typed || stop "The terminal is gone."; return; fi
  hint=$1 typed=''; draw
  while press 1; [ "$k" != enter ]; do edit; done
}
edit() { # Puts $k in $typed
  case $k in '') return ;; $'\177' | $'\b') typed=${typed%?} ;; [[:print:]]) typed+=$k ;; *) return ;; esac
  draw_typed
}
# choose <function that writes the text> <answers before you saw all> <what they do> <answers> <what they do>. Sets $key and $text
choose() {
  local top=${#lines[@]} part seen i question may
  while :; do
    measure; "$1" > "$dir/shown" || stop "This cannot be shown${code:+, so it was not sent. The command did run, with exit code $code}. Stopped."
    mapfile -t part < "$dir/shown"; lines=("${lines[@]:0:top}" "${part[@]}") typed='' key='' seen=0 view=$top
    forget
    if [ -n "$is_open" ]; then
      hint='' seen=$top
      while [ -z "$resized" ]; do
        if [ "$seen" -ge ${#lines[@]} ]; then question=$5 may=$4; else question="$((seen - top)) of ${#part[@]} lines. [Enter] more   $3" may=$2; fi
        [ "$hint" = "$question" ] || { hint=$question; draw; }
        [ "$seen" -ge $((view + page)) ] || { seen=$((view + page)); [ "$seen" -lt ${#lines[@]} ] || view=${#lines[@]}; continue; }
        press 1
        if [ "$k" != enter ]; then scroll; edit; continue; fi
        if [ -z "$typed" ]; then [ "$seen" -ge ${#lines[@]} ] || scroll; continue; fi
        is_answer "$may" || { draw_typed; continue; }
        case $key in a) seen=${#lines[@]} view=$seen ;; p) flip; break ;; *) return ;; esac
      done
    else
      for ((i = 0; i < ${#part[@]}; i += page)); do
        printf '%s\n' "${part[@]:i:page}"; seen=$((i + page))
        while [ "$seen" -lt ${#part[@]} ]; do
          read -rp "$seen of ${#part[@]} lines. [Enter] more   $3 > " typed || stop "The terminal is gone."
          [ -n "$typed" ] || break
          is_answer "$2" || continue
          case $key in a) printf '%s\n' "${part[@]:seen}"; break 2 ;; p) break 2 ;; *) return ;; esac
        done
      done
      while [ "$key" != p ]; do
        read -rp "$5 > " typed || stop "The terminal is gone."
        ! is_answer "$4" || [ "$key" = p ] || return 0
      done
      flip
    fi
  done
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
pack() { # pack <number> <what happened> <file that goes along>: puts it in $dir/message
  local last=/dev/null
  [ "$2" = bye ] && [ -e "$dir/sent" ] && last=$dir/sent # They may not have read that yet.
  { { echo "$2"; cat "$3"; } | cipher -e | base64 -w 0 > "$dir/body" &&
    { echo "$1 $({ printf '%s' "$id|out|$1|"; cat "$dir/body"; } | hmac)"; cat "$dir/body"; echo; cat "$last"; } > "$dir/message"; }
}
put() { web "$out_link" -X PUT -H 'content-type:' -o "$dir/reply" --data-binary "@$dir/message" "$@"; }
send() { # send <number> <what happened>, with the output in $dir/out. Tries until it is there
  pack "$1" "$2" "$dir/out" || stop "There is no space for temporary files. The answer was not sent."
  over=1; trap 'exit 130' INT
  for _ in {1..60}; do
    put
    [ "$status" = 200 ] && { : > "$dir/out"; mv "$dir/message" "$dir/sent"; over='' step=sent; trap '' INT; return; }
    say "It cannot be sent now ($status). Trying again. Ctrl-C stops."; sleep 5
  done
  stop "It is not sure that this arrived. Tell your agent what happened. Stopped."
}
call_you() { # call_you <what you have to do>. The agent tells you in the chat, if you do not answer soon.
  now_is '*** NEEDS YOU ***' 3; printf '\a'
  pack "$n" "$1" /dev/null && put -m 5 # One try, because nothing depends on it.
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
  [ "$status" = 404 ] && { over=1; stop "The session was ended at home." 0; }
  [ "$status" = 200 ] || { [ "${lines[-1]}" = "The storage does not answer ($status). Trying again." ] || say "The storage does not answer ($status). Trying again."; return 1; }
  [[ ${lines[-1]} != "The storage does not answer"* ]] || say "It answers again."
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
  { while kill -0 "$runner"; do press 0.2; [ -z "$resized" ] || { measure; draw; }; done
    wait "$runner"; code=$?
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
draw_choice() {
  printf '\n%s\n' "A second AI compares each command with what you asked, here and in the chat. It can be wrong." \
    "What you did not ask for always needs your approval. What may happen without you?" | fold -s -w "$columns"
  printf '%s\n' "[1] nothing" "[2] what I asked for runs, and I look at the output" "[3] that, and its output goes to the agent"
}
how_much() { # What you want to decide yourself
  now_is 'waits for your choice' 3
  choose draw_choice "1 2 3 p" "" "1 2 3 p" "[1] [2] [3]   [p] plain or full view"
  auto_run='' auto_send=''
  case $key in
    1) mode="Nothing runs without you." ;;
    2) auto_run=1 mode="What you asked for runs, and you look at the output." ;;
    3) auto_run=1 auto_send=1 mode="What you asked for runs, and its output goes to the agent." ;;
  esac
  note "From now on: $mode"
}
wait_for() {
  trap '' INT # Only q ends the session.
  now_is 'waits for the agent' 6
  hint="Waiting for the agent. $mode [c] choose again   [q] stop   [p] plain or full view${is_open:+   Up and Down look back}"
  [ -n "$is_open" ] || echo
  show_hint
}
hide() { # Hides lines of the output with a text that you type. Not in the arguments of a program: others can see those.
  local count
  [ -n "$text" ] || { input "Hide each line with this text"; text=$typed; }
  [ -n "$text" ] || return 0
  count=$(text=$text LC_ALL=C awk -v to="$dir/said" 'index(tolower($0), tolower(ENVIRON["text"])) { $0 = "[relay: the user hid this line]"; n += 1 }
    { print > to } END { print n + 0 }' "$dir/out") && mv "$dir/said" "$dir/out" ||
    stop "There is no space for the output, so it was not sent. The command did run, with exit code $code."
  say "Lines hidden: $count."
}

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
[ "${ask[0]:-}" = 3 ] || stop "This relay.sh is from another version of roamspace. Run the whole line that \`roamspace relay\` showed."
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
began=1 ends=$(date -d "@$until" +%H:%M)
trap '' INT; trap 'resized=1' WINCH
note "Session started, as $me on $host. You asked: $goal"
open_view; measure
say "$(field "You asked:" "$goal")"
say "Commands run as $me on $host, $LIMIT seconds each at most. The log is $LOG."
how_much

for ((n = 1; ; n += 1)); do
  code='' step=''; wait_for
  until receive "$n"; do
    [ "$(date +%s)" -lt "$until" ] || stop "The time of this session is over." 0
    for ((end = SECONDS + 2; SECONDS < end; )); do
      press 1
      case $k in
        q) : > "$dir/out"; send "$n" bye; over=1; stop "Stopped." 0 ;;
        c) how_much; wait_for ;;
        p) flip; wait_for ;;
        *) scroll ;;
      esac
      [ -z "$resized" ] || { measure; draw; }
    done
  done
  # Only what roamspace itself sends. Without this, a command hidden in $at would run when bash counts with it.
  kind=${ask[0]:-} at=${ask[1]:-} risk=${ask[2]:-} fits=${ask[3]:-} reason=${ask[4]:-} why=${ask[5]:-}
  printf -v command '%s\n' "${ask[@]:6}"; command=${command%$'\n'}
  [[ ${#ask[@]} -ge 7 && $kind = command && $at =~ ^[1-9][0-9]{9}$ && $risk =~ ^(low|medium|high|unknown)$ && $fits =~ ^(yes|no|unsure|unknown)$ ]] &&
    is_plain "$reason" && is_plain "$why" && is_command "$command" ||
    { note "Stopped at a message that roamspace does not make."; stop "This message is not from roamspace itself. Something may have changed it at home. Stopped."; }
  age=$(($(date +%s) - at)) by=you ask_why='' look=1 danger="$risk. $reason"
  case $risk in high | unknown) danger="*** ${risk^^} *** $reason" ;; esac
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

  if [ "$by" = auto ]; then
    measure; shown=$(draw_command) || stop "The command cannot be shown. Stopped."
    say "$shown"; say "You asked for this, so it runs by itself."; key=y; [ -z "$auto_send" ] || look=''
  else
    call_you asks-run
    while :; do
      answers="y s n: q p" choice="[y] run, then I look   [s] run and send   " old=''
      case $risk in high | unknown) old=1 ;; esac
      [ "$age" -le 900 ] && [ "$age" -ge -900 ] || old=1 ask_why="This is from $((age / 60)) minutes ago, or the clock here ($(date '+%F %T')) is wrong."
      [ -z "$old" ] || answers="yes n: q p" choice="[yes] run, then I look   "
      choose draw_command "n: q p" "[n] refuse, or n and why   [q] stop" "$answers" "${choice}[n] refuse, or n and why   [q] stop"
      age=$(($(date +%s) - at))
      # It can have become old while the question was there.
      [[ $key = [ys] && $age -gt 900 ]] || break
    done
  fi
  about="#$n risk=$risk fits=$fits $reason"
  case $key in
    n)
      note "$about You refused it:" "$command"
      printf '%s' "$text" > "$dir/out"; send "$n" refused; say "#$n Refused.${text:+ The agent hears why.}"; continue ;;
    q)
      note "$about You refused it:" "$command"
      : > "$dir/out"; send "$n" bye; over=1; stop "Stopped." 0 ;;
    y | yes | s) ;;
    *) stop "This is no answer, so nothing ran. Stopped." ;;
  esac
  if [ "$(date +%s)" -ge "$until" ]; then
    note "$about Not run, because the time was over:" "$command"; stop "The time of this session is over, so it did not run."
  fi
  [ "$key" = s ] && look=''

  [ "$by" = auto ] || { pack "$n" runs /dev/null && put -m 5; } # So the agent does not ask you for what you did.
  [ "$by" = auto ] && note "$about Runs by itself:" "$command" || note "$about You allowed it:" "$command"
  now_is "runs #$n" 2; step=runs hint="Running since $(date +%T), $LIMIT seconds at most. Ctrl-C ends it."
  show_hint
  run; step=ran
  note "#$n ended with exit code $code after $took seconds."
  if [ -n "$by_you" ]; then
    look=1
    [ -z "$auto_run" ] || { auto_run='' auto_send='' mode="Nothing runs without you."; say "You ended it, so from now on everything needs your approval. [c] lets you choose again."
      note "You ended #$n, so everything needs your approval again."; }
  fi
  result="#$n Exit code $code, $took s."
  if [ ! -s "$dir/out" ]; then
    send "$n" "ran $code $by"; note "#$n had no output."; say "$result No output. The agent knows."; continue
  fi
  if [ -z "$look" ]; then
    measure; shown=$(draw_output) || stop "The output cannot be shown, so it was not sent. The command did run, with exit code $code."
    size=$(wc -c < "$dir/out"); say "$shown"; send "$n" "ran $code $by"
    note "#$n output went to the agent without a look, $size bytes."; say "$result Sent."; continue
  fi
  call_you asks-send
  while choose draw_output "a x: p" "[a] show all   [x] do not send" "s h: x: p" "$result [s] send   [h] hide lines   [x] do not send, or x and why"; [ "$key" = h ]; do hide; done
  if [ "$key" = s ]; then
    size=$(wc -c < "$dir/out"); send "$n" "ran $code $by"; note "#$n you sent the output, $size bytes."; say "$result Sent."
  else
    printf '%s' "$text" > "$dir/out"; send "$n" "withheld $code $by"; note "#$n you kept the output."
    say "$result Not sent. The agent only hears the exit code${text:+, and why}."
  fi
done
