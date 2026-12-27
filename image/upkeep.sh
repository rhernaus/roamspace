#!/bin/bash
# While the workspace runs: security updates of Ubuntu, Google Chrome, and the newest Claude Code, Codex and OpenCode. For all
# other updates it only looks, and news.sh tells the agent. /state/no-updates turns it off. start.sh starts it, and not the
# systemd that runs the screens, because not every machine has that.
set -uo pipefail
here=$HOME/.local/state/roamspace

# Whether a program from below this folder runs, however it was started.
runs() { local exe; for exe in /proc/[0-9]*/exe; do [[ $(readlink "$exe" 2> /dev/null) != "$1"/* ]] || return 0; done; return 1; }

system() {
  [ -z "$(find "$here/updated" -mmin -1200 2> /dev/null)" ] || return 0
  local fresh=1
  sudo -n apt-get -q -o APT::Update::Error-Mode=any update || fresh=''
  # Another source can be gone for good. That must not stop Ubuntu's.
  compgen -G '/var/lib/apt/lists/*ubuntu.com*Packages*' > /dev/null || return 1
  # Chrome loads parts of itself later, which must be of the same version.
  if runs /opt/google/chrome; then sudo -n apt-mark -q hold google-chrome-stable; else sudo -n apt-mark -q unhold google-chrome-stable; fi
  # What is installed has priority 100. So all else in the lists is only for a new package that a fix needs.
  cat > "$here/only-security" << 'P'
Package: *
Pin: release o=Ubuntu,a=resolute-security
Pin-Priority: 500

Package: google-chrome-stable
Pin: origin dl.google.com
Pin-Priority: 500

Package: *
Pin: origin ?*
Pin-Priority: 50
P
  # Running programs keep their version.
  sudo -n apt-get -q -y -o Dir::Etc::Preferences="$here/only-security" -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confold upgrade --with-new-pkgs || return 1
  # Offline, the lists are old ones. Then it tries again in an hour.
  [ -n "$fresh" ] || curl -fsSI -m 20 -o /dev/null http://archive.ubuntu.com/ubuntu/dists/resolute/InRelease || return 1
  touch "$here/updated"
}

# The updates that are for the agent or the user to decide about, as text for news.sh. Empty if there are none.
waiting() {
  local count all=() names=() tools=() name now newest
  count=$(apt-get -s upgrade --with-new-pkgs 2> /dev/null | grep -c '^Inst [^ ]* \[')
  [ "$count" = 0 ] || all+=("$count $([ "$count" = 1 ] && echo package || echo packages) (\`apt-get upgrade -y --with-new-pkgs\`)")
  # Those that came with the image and not from Ubuntu. If mise has installed one since, that comes first in PATH.
  for name in gh glab uv node; do
    [ "$(command -v $name)" = "/usr/local/bin/$name" ] && now=$($name --version | grep -oEm1 '[0-9]+(\.[0-9]+)+' | head -n 1) && [ -n "$now" ] || continue
    [ $name != node ] || name=node@${now%%.*}
    newest=$(mise latest "$name" 2> /dev/null) && [[ $newest =~ ^[0-9.]+$ ]] || continue
    [ "$(printf '%s\n' "$now" "$newest" | sort -V | tail -n 1)" = "$now" ] || { names+=("${name%@*}"); tools+=("$name"); }
  done
  [ ${#tools[@]} = 0 ] || all+=("$(printf '%s, ' "${names[@]}" | sed 's/, $//; s/\(.*\), /\1 and /') (\`mise use -g ${tools[*]}\`)")
  newest=$(mise version --json 2> /dev/null | jq -r '.latest // empty' 2> /dev/null)
  # Not with the cache of this user, who could not write there anymore.
  [ -z "$newest" ] || [[ $(mise version) = "$newest "* ]] || all+=("mise itself (\`sudo XDG_CACHE_HOME=/root/.cache mise self-update -y\`)")
  count=$(mise -C "$HOME" outdated --json 2> /dev/null | jq length 2> /dev/null)
  [ "${count:-0}" = 0 ] || all+=("$count $([ "$count" = 1 ] && echo tool || echo tools) of mise (\`mise -C ~ upgrade\`)")
  printf '%s, ' "${all[@]}" | sed 's/, $//' > "$here/waiting"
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
  # Playwright's own browser, which many projects ask for. It is in the cache, so again after each start.
  compgen -G "$PLAYWRIGHT_BROWSERS_PATH/chromium*/INSTALLATION_COMPLETE" > /dev/null || timeout 20m npx -y playwright@latest install chromium || true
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
  while true; do once > "$here/upkeep.log" 2>&1; sleep 3600; done
fi
once
