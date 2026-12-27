#!/bin/bash
# While the workspace runs: security updates of Ubuntu, Google Chrome, and the newest Claude Code, Codex and OpenCode. For all
# other updates it only looks, and news.sh tells the agent. /state/no-updates turns that off. It also makes room if the disk is
# almost full. start.sh starts it, and not the systemd that runs the screens, because not every machine has that.
set -uo pipefail
here=$HOME/.local/state/roamspace browser=''

# Whether a program from below this folder runs, however it was started.
runs() { local exe; for exe in /proc/[0-9]*/exe; do [[ $(readlink "$exe" 2> /dev/null) != "$1"/* ]] || return 0; done; return 1; }

full() { [[ $(/opt/roamspace/lib/health) =~ (WARN|FAIL)$'\t'"disk for /tmp:" ]]; }
# Whether a program has something in this folder open, or was started with its name. Without -q, which would end the pipe early.
in_use() {
  [ "$({ readlink /proc/[0-9]*/{cwd,exe} /proc/[0-9]*/fd/*; cat /proc/[0-9]*/{maps,cmdline} | tr '\0' '\n'; } 2> /dev/null | grep -cFf <(echo "$1"))" != 0 ]
}
# Old caches, only while the disk is almost full. A tool makes its folder again if all of it is gone, as after a restart, but half
# of one can confuse it. So a whole folder goes at once, if nothing was written in it for a day and no program uses it. Which
# files were only read is not known here. The one that waits longest goes first, and never one behind a link.
tidy() {
  local cache=/tmp/cache since written dir gone
  full && [ -d $cache ] || return 0
  since=$(date -d '1 day ago' +%s)
  find $cache -mindepth 1 -maxdepth 1 -type d | while read -r dir; do
    written=$(find "$dir" -printf '%C@\n' | sort -n | tail -n 1)
    [ "${written%.*}" -ge "$since" ] || echo "$written $dir"
  done | sort -n | while read -r _ dir; do
    full || break
    ! in_use "$dir" && gone=$(mktemp -d $cache/.gone-XXXXXX) && mv "$dir" "$gone" || continue
    echo "The disk is almost full, so this old cache goes: $dir"
    # Go makes its folders read-only.
    find "$gone" -type d -exec chmod u+rwx {} +
    rm -rf --one-file-system "$gone"
    sync -f $cache
  done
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
# Which of these cannot come, because of something that they need. By halves, because each look at them takes seconds.
impossible() {
  "${fix[@]}" -s install -- "$@" > /dev/null 2>&1 && return
  if [ $# = 1 ]; then echo "$1"; else impossible "${@:1:$#/2}"; impossible "${@:$#/2+1}"; fi
}

system() {
  [ -z "$(find "$here/updated" -mmin -1200 2> /dev/null)" ] || return 0
  local end=$((SECONDS + 3600)) bad='' names name said blocked=()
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
  # What a fix needs can be held or pinned. Then it cannot come before the user changes that, and `waiting` says so.
  # shellcheck disable=SC2086 # One word for each.
  [ -z "$names" ] || mapfile -t blocked < <(impossible $names)
  printf '%s\n' "${blocked[@]}" > "$here/blocked"
  names=$(grep -vxF "$(cat "$here/blocked")" <<< "$names")
  if [ -n "$names" ]; then
    # shellcheck disable=SC2086
    root "${fix[@]}" install -- $names || for name in $names; do root "${fix[@]}" install -- "$name"; done
    names=$(behind) || return 1
    names=$(grep -vxF "$(cat "$here/blocked")" <<< "$names")
    [ -z "$names" ] || { echo "Still behind:" $names; return 1; }
  fi
  [ -z "$bad" ] || return 1
  touch "$here/updated"
}

# The updates that are for the agent or the user to decide about, as text for news.sh. Empty if there are none.
waiting() {
  local count all=() names=() tools=() name now newest
  # Without an answer, it could hang.
  mise() { timeout -k 1 20 mise "$@"; }
  count=$(apt-get -s upgrade --with-new-pkgs 2> /dev/null | grep -c '^Inst [^ ]* \[')
  [ "$count" = 0 ] || all+=("$count $([ "$count" = 1 ] && echo package || echo packages) (\`apt-get upgrade -y --with-new-pkgs\`)")
  name=$(paste -sd ' ' "$here/blocked" 2> /dev/null)
  [ -z "$name" ] || all+=("security fixes that a hold or a pin of this workspace blocks (\`apt-get install -s $name\` says which)")
  # Until 0.18.1, upkeep.sh held it itself while it ran, and a stop could leave that. Nobody knows anymore whose it is.
  ! apt-mark showhold 2> /dev/null | grep -qx google-chrome-stable || all+=("Google Chrome, which is held (\`sudo apt-mark unhold google-chrome-stable\`)")
  # Those that came with the image and not from Ubuntu. If mise has installed one since, that comes first in PATH. Only an older
  # workspace has the last five.
  for name in gh glab uv node cloudflared go bun yq just hyperfine; do
    [ "$(command -v $name)" = "/usr/local/bin/$name" ] && now=$({ $name --version || $name version; } 2> /dev/null | grep -oEm1 '[0-9]+(\.[0-9]+)+' | head -n 1) && [ -n "$now" ] || continue
    [ $name != node ] || name=node@${now%%.*}
    newest=$(mise latest "$name" 2> /dev/null) && [[ $newest =~ ^[0-9.]+$ ]] || continue
    [ "$(printf '%s\n' "$now" "$newest" | sort -V | tail -n 1)" = "$now" ] || { names+=("${name%@*}"); [[ $name = *@* ]] || name+=@latest; tools+=("$name"); }
  done
  [ ${#tools[@]} = 0 ] || all+=("$(printf '%s, ' "${names[@]}" | sed 's/, $//; s/\(.*\), /\1 and /') (\`mise use -g ${tools[*]}\`)")
  newest=$(mise version --json 2> /dev/null | jq -r '.latest // empty' 2> /dev/null)
  # Not in the folders of this user, who could not write there anymore.
  [ -z "$newest" ] || [[ $(mise version) = "$newest "* ]] || all+=("mise itself (\`sudo HOME=/root XDG_CACHE_HOME=/root/.cache MISE_DATA_DIR=/root/.local/share/mise mise self-update -y --no-plugins\`)")
  count=$(mise -C "$HOME" outdated --json 2> /dev/null | jq length 2> /dev/null)
  [ "${count:-0}" = 0 ] || all+=("$count $([ "$count" = 1 ] && echo tool || echo tools) of mise (\`mise -C ~ upgrade\`)")
  printf '%s, ' "${all[@]}" | sed 's/, $//' > "$here/waiting.new" && mv -f "$here/waiting.new" "$here/waiting"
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
  # Playwright's own browser, which many projects ask for. It is in the cache, so again after each start, but not after `tidy`.
  if [ -z "$browser" ] && ! full; then
    { compgen -G "$PLAYWRIGHT_BROWSERS_PATH/chromium*/INSTALLATION_COMPLETE" > /dev/null || timeout 20m npx -y playwright@latest install chromium; } && browser=there
  fi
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
if [ "${1:-}" = always ]; then
  renice -n 15 $$ > /dev/null
  sleep 300
  while true; do { tidy; once; } > "$here/upkeep.log" 2>&1; sleep 3600; done
fi
once
