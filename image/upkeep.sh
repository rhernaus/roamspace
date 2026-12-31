#!/bin/bash
# While the workspace runs: security updates of Ubuntu, Google Chrome, and the newest Claude Code, Codex and OpenCode. For all
# other updates it only looks, and news.sh tells the agent. /state/no-updates turns that off. It also makes room if the disk is
# almost full, and gives Codex our note. start.sh starts it, and not the systemd that runs the screens, because not every machine has that.
set -uo pipefail
here=$HOME/.local/state/roamspace

# Whether a program from below this folder runs, however it was started.
runs() { local exe; for exe in /proc/[0-9]*/exe; do [[ $(readlink "$exe" 2> /dev/null) != "$1"/* ]] || return 0; done; return 1; }

full() { [[ $(/opt/roamspace/lib/health) =~ (WARN|FAIL)$'\t'"disk for /tmp:" ]]; }
# Whether a program has something in this folder open, or was started with its name. Without -q, which would end the pipe early.
in_use() {
  [ "$({ readlink /proc/[0-9]*/{cwd,exe} /proc/[0-9]*/fd/*; cat /proc/[0-9]*/{maps,cmdline} | tr '\0' '\n'; } 2> /dev/null | grep -cFf <(echo "$1"))" != 0 ]
}
# What is old in /tmp and its caches, only while the disk is almost full. A tool makes its folder again if all of it is gone, as after a
# restart, but half of one can confuse it. So a whole folder goes at once, if nothing was written in it for a day and no program uses
# it. With a socket in it, one does. Which files were only read is not known here. The one that waits longest goes first, and never
# one behind a link. A small file makes no room, and can be the lock of a program.
tidy() {
  local tmp=/tmp cache=/tmp/cache since written old gone
  full && [ -d $cache ] || return 0
  since=$(date -d '1 day ago' +%s)
  find $tmp $cache -mindepth 1 -maxdepth 1 -writable \( -type d ! -path $cache ! -name 'claude-*' ! -name .X11-unix -o -type f -size +1M \) | while read -r old; do
    written=$(find "$old" -printf '%C@\n' | sort -n | tail -n 1)
    [ "${written%.*}" -ge "$since" ] || [ -n "$(find "$old" -type s -print -quit)" ] || echo "$written $old"
  done | sort -n | while read -r _ old; do
    full || break
    ! in_use "$old" && gone=$(mktemp -d $cache/.gone-XXXXXX) && mv "$old" "$gone" || continue
    echo "The disk is almost full, and nothing was written here for a day, so it goes: $old"
    # Go makes its folders read-only.
    find "$gone" -type d -exec chmod u+rwx {} +
    rm -rf --one-file-system "$gone"
    sync -f $cache
  done
}

# Codex has one file for rules. Our note in it goes from its heading to its last point, and each start and each round puts the current one
# there. All else is the user's. No heading? Then they took it out. No last point? Then nobody knows where theirs begins, and
# workspace-doctor says so.
note() {
  local new=/etc/claude-code/CLAUDE.md note=$CODEX_HOME/AGENTS.md first last
  # Through a file next to it, so that a full disk or a stop halfway loses nothing. A link stays a link.
  replace() {
    local real
    real=$(readlink -f "$note") && cat > "$real.next" || return
    if cmp -s "$real.next" "$real"; then rm "$real.next"; else { [ ! -e "$real" ] || chmod --reference="$real" "$real.next"; } && mv "$real.next" "$real"; fi
  }
  if [ ! -e "$note" ]; then
    replace < "$new"
  elif read -r first last < <(awk '
    !first { if ($0 == "# This machine is a roamspace workspace") first = NR; next }
    !last { if (/^- \*\*About roamspace:\*\*/) last = NR; next }
    !/^ / { exit }
    { last = NR }
    END { if (last) print first, last }' "$note"); then
    { head -n "$((first - 1))" "$note" && cat "$new" && tail -n "+$((last + 1))" "$note"; } | replace
  fi
  rm -f "$CODEX_HOME/.roamspace-agents.md" # Up to 0.26.1, it was compared with this.
}

# As root, and at most until the end of this round. The rest is for the next one.
root() { local left=$((end - SECONDS)); [ "$left" -gt 0 ] && sudo -n env LC_ALL=C DEBIAN_FRONTEND=noninteractive timeout -k 60 "$left" "$@"; }
# What can be updated, as "name/suites".
upgradable() {
  local all
  all=$(LC_ALL=C apt list --upgradable "$@" 2> /dev/null) || return 1
  awk '$3 ~ /^(amd64|all)$/ {print $1}' <<< "$all"
}
# Those that wait: with a fix from Ubuntu's security updates, or a new Chrome. The pins in only-security are only to find them.
# The user's own pins and holds decide whether they come, and from where. A newer version of Ubuntu itself has the fix too.
# Not Chrome while it runs: it loads parts of itself later, which must be of the same version.
behind() {
  local found theirs held
  found=$(upgradable -o Dir::Etc::Preferences="$here/only-security" -o Dir::Etc::PreferencesParts=/dev/null) && theirs=$(upgradable) && held=$(apt-mark showhold) || return 1
  ! runs /opt/google/chrome || held+=$'\ngoogle-chrome-stable'
  comm -12 <(grep -E '^google-chrome-stable/|resolute-security' <<< "$found" | cut -d/ -f1 | sort) \
    <(grep -E '^google-chrome-stable/|resolute-(security|updates)' <<< "$theirs" | cut -d/ -f1 | sort) | { grep -vxF "$held" || true; }
}
# Running programs keep their version. With --only-upgrade, apt also leaves alone what someone installed and what only came along.
fix=(apt-get -q -y -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confold --only-upgrade --no-remove --no-install-recommends)

system() {
  [ -z "$(find "$here/updated" -mmin -1200 2> /dev/null)" ] || return 0
  local end=$((SECONDS + 3600)) bad='' names name said
  # After a stop halfway, apt refuses everything until this is done. It does not wait for the lock itself.
  for _ in $(seq 300); do
    said=$(root dpkg --force-confold --configure -a 2>&1 < /dev/null) && break
    [[ $said = *' lock was locked by '* ]] || { bad=1; break; }
    sleep 1
  done
  [ -z "$said" ] || echo "$said"
  said=$(root apt-get -q update 2>&1) || [ $? = 100 ] || bad=1
  echo "$said"
  # Another source can be gone for good. That must not stop Ubuntu's.
  awk '/^(Err|E|W):/ && (/ubuntu\.com|dl\.google\.com/ || !/^W/ && !/:\/\//) {bad = 1} END {exit bad}' <<< "$said" || bad=1
  compgen -G '/var/lib/apt/lists/*ubuntu.com*Packages*' > /dev/null || return 1
  cat > "$here/only-security" << 'P'
Package: *
Pin: release o=Ubuntu,a=resolute-security
Pin-Priority: 990

Package: google-chrome-stable
Pin: origin dl.google.com
Pin-Priority: 990
P
  names=$(behind) || return 1
  if [ -n "$names" ]; then
    # shellcheck disable=SC2086 # One word for each.
    root "${fix[@]}" install -- $names || for name in $names; do root "${fix[@]}" install -- "$name"; done
    names=$(behind) || return 1
    [ -z "$names" ] || { echo "Still behind:" $names; return 1; }
  fi
  [ -z "$bad" ] || return 1
  touch "$here/updated"
}

# The updates that are for the agent or the user to decide about, as text: all of them for doctor.sh, and for news.sh only those of
# what someone chose, and of Node, because projects run on it. Empty if there are none.
waiting() {
  local count all=() chosen=() names=() tools=() name now newest
  # Without an answer, it could hang.
  mise() { timeout -k 1 20 mise "$@"; }
  some() { echo "$1 $2$([ "$1" = 1 ] || echo s)"; }
  mapfile -t names < <(apt-get -s upgrade --with-new-pkgs 2> /dev/null | sed -n 's/^Inst \([^ ]*\) \[.*/\1/p' | sort)
  [ ${#names[@]} = 0 ] || all+=("$(some ${#names[@]} package) (\`apt-get upgrade -y --with-new-pkgs\`)")
  # As packagesHere in away.mjs: not what the image had. A workspace from before 0.19.0 has no list of that.
  mapfile -t names < <(comm -12 <(printf '%s\n' "${names[@]}") <(apt-mark showmanual | grep -vxFf <(cat /var/lib/roamspace/packages 2> /dev/null) | sort))
  [ ${#names[@]} = 0 ] || chosen+=("$(some ${#names[@]} package) (\`apt-get install -y --only-upgrade ${names[*]}\`)")
  names=()
  # Those that came with the image and not from Ubuntu. If mise has installed one since, that comes first in PATH. Only an older
  # workspace has the last five.
  for name in gh glab uv node cloudflared go bun yq just hyperfine; do
    [ "$(command -v $name)" = "/usr/local/bin/$name" ] && now=$({ $name --version || $name version; } 2> /dev/null | grep -oEm1 '[0-9]+(\.[0-9]+)+' | head -n 1) && [ -n "$now" ] || continue
    [ $name != node ] || name=node@${now%%.*}
    newest=$(mise latest "$name" 2> /dev/null) && [[ $newest =~ ^[0-9.]+$ ]] || continue
    [ "$(printf '%s\n' "$now" "$newest" | sort -V | tail -n 1)" = "$now" ] || { names+=("${name%@*}"); [[ $name = *@* ]] && chosen+=("node (\`mise use -g $name\`)") || name+=@latest; tools+=("$name"); }
  done
  [ ${#tools[@]} = 0 ] || all+=("$(printf '%s, ' "${names[@]}" | sed 's/, $//; s/\(.*\), /\1 and /') (\`mise use -g ${tools[*]}\`)")
  newest=$(mise version --json 2> /dev/null | jq -r '.latest // empty' 2> /dev/null)
  # Not in the folders of this user, who could not write there anymore.
  [ -z "$newest" ] || [[ $(mise version) = "$newest "* ]] || all+=("mise itself (\`sudo HOME=/root XDG_CACHE_HOME=/root/.cache MISE_DATA_DIR=/root/.local/share/mise mise self-update -y --no-plugins\`)")
  count=$(mise -C "$HOME" outdated --json 2> /dev/null | jq length 2> /dev/null)
  [ "${count:-0}" = 0 ] || { name="$(some "$count" tool) of mise (\`mise -C ~ upgrade\`)"; all+=("$name"); chosen+=("$name"); }
  save() { printf '%s, ' "${@:2}" | sed 's/, $//' > "$here/$1.new" && mv -f "$here/$1.new" "$here/$1"; }
  save waiting "${all[@]}"
  save waiting-chosen "${chosen[@]}"
}

# Only a workspace's own copy, and not while it runs.
agent() {
  local name=$1 package=$2 newest at=$HOME/.local/lib/node_modules/$2 next=$here/next
  [ -d "$at" ] && ! runs "$at" || return 0
  newest=$(npm view "$package" version 2> /dev/null) || return 1
  [ "$newest" != "$(jq -r .version "$at/package.json")" ] || return 0
  # Beside the old one first, because that takes a while and can fail.
  rm -rf "$next"
  timeout 20m npm install -g --prefix "$next" --no-audit --no-fund --allow-scripts="$package" "$package@$newest" && "$next/bin/$name" --version || { rm -rf "$next"; return 1; }
  # As in the Dockerfile: one of its four programs, which works on each machine that this workspace moves to.
  if [ "$name" = opencode ]; then
    (cd "$next/lib/node_modules/$package" && mv -f node_modules/@opencode/cli-linux-x64-baseline/bin/opencode bin/opencode.exe && rm -r node_modules) && "$next/bin/$name" --version || { rm -rf "$next"; return 1; }
  fi
  if runs "$at"; then rm -rf "$next"; return 0; fi
  # The working one only moves aside if there is room for it, and comes back if the new one does not get there.
  rm -rf "$at.old" && [ ! -e "$at.old" ] && mv "$at" "$at.old" || { rm -rf "$next"; return 1; }
  if mv "$next/lib/node_modules/$package" "$at" && cp -P "$next/bin/$name" "$HOME/.local/bin/.$name.next" && mv -fT "$HOME/.local/bin/.$name.next" "$HOME/.local/bin/$name"; then
    rm -rf "$at.old" "$next"
  else
    rm -rf "$at" "$next" "$HOME/.local/bin/.$name.next"
    mv "$at.old" "$at"
    return 1
  fi
}

# The file has the date of the first time that it failed. The doctor tells about it if that is long ago.
try() {
  local failed=$here/failed-$1
  if { if [ "$1" = system ]; then system; else agent "$1" "$3"; fi; }; then rm -f "$failed"; elif [ ! -e "$failed" ]; then echo "$2" > "$failed"; fi
}

once() {
  [ ! -e /state/no-updates ] || return 0
  # For news.sh.
  local newest
  newest=$(curl -fsSI -m 20 https://github.com/rhernaus/roamspace/releases/latest | sed -n 's|^location: .*/tag/v\([0-9.]*\).*|\1|Ip')
  [ -z "$newest" ] || echo "$newest" > "$here/newest"
  try system "the system"
  try claude "Claude Code" @anthropic-ai/claude-code
  try codex Codex @openai/codex
  try opencode OpenCode @opencode/cli
  waiting
  touch "$here/looked"
}

mkdir -p "$here"
case ${1:-} in
  note) note ;;
  always)
    # The first time, the workspace has just started. After each round, this begins anew, because an update can have brought a newer one.
    [ "${2:-}" = again ] || { renice -n 15 $$ > /dev/null; sleep 300; }
    { note; tidy; once; } > "$here/upkeep.log" 2>&1
    sleep 3600
    exec "$0" always again
    ;;
  *) once ;;
esac
