#!/bin/bash
# While the workspace runs: security updates of Ubuntu, Google Chrome, and the newest Claude Code, Codex and OpenCode. For all
# other updates it only looks, and news.sh tells the agent. /state/no-updates turns it off. start.sh starts it, and not the
# systemd that runs the screens, because not every machine has that.
set -uo pipefail
here=$HOME/.local/state/roamspace

# Whether a program from below this folder runs, however it was started.
runs() { local exe; for exe in /proc/[0-9]*/exe; do [[ $(readlink "$exe" 2> /dev/null) != "$1"/* ]] || return 0; done; return 1; }

# Only security fixes and Google Chrome are for this. What a fix needs comes from Ubuntu itself, and not from its backports.
ours=(-o Dir::Etc::Preferences="$here/only-security" -o Dir::Etc::PreferencesParts=/dev/null)
upgradable() { apt list --upgradable "$@" 2> /dev/null | awk '$3 ~ /^(amd64|all)$/'; }
# Those that wait. Not what the user holds, or pins so that it stays. Not Chrome while it runs: it loads parts of itself later,
# which must be of the same version.
behind() {
  comm -12 <(upgradable "${ours[@]}" | grep -E '^(google-chrome-stable/|[^ ]*resolute-security)' | cut -d/ -f1 | sort) <(upgradable | cut -d/ -f1 | sort) |
    grep -vxF -f <(apt-mark showhold; ! runs /opt/google/chrome || echo google-chrome-stable)
}
# Running programs keep their version.
fix() { sudo -n apt-get -q -y "${ours[@]}" -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confold --only-upgrade --no-remove --no-install-recommends install -- "$@"; }

system() {
  [ -z "$(find "$here/updated" -mmin -1200 2> /dev/null)" ] || return 0
  local fresh=1 names name said
  # After a stop halfway, apt refuses everything until this is done. It does not wait for the lock itself.
  for _ in $(seq 300); do
    said=$(sudo -n env DEBIAN_FRONTEND=noninteractive dpkg --force-confold --configure -a 2>&1 < /dev/null) || { [[ $said = *lock* ]] && sleep 1 && continue; }
    break
  done
  [ -z "$said" ] || echo "$said"
  # Until 0.18.1, this held Chrome while it ran, and undid each hold. So one from then is not from the user.
  [ -e "$here/no-hold" ] || { [ ! -e "$here/looked" ] || sudo -n apt-mark -q unhold google-chrome-stable; touch "$here/no-hold"; }
  sudo -n apt-get -q -o APT::Update::Error-Mode=any update || fresh=''
  # Another source can be gone for good. That must not stop Ubuntu's.
  compgen -G '/var/lib/apt/lists/*ubuntu.com*Packages*' > /dev/null || return 1
  cat > "$here/only-security" << 'P'
Package: *
Pin: release o=Ubuntu,a=resolute-security
Pin-Priority: 990

Package: google-chrome-stable
Pin: origin dl.google.com
Pin-Priority: 990

Package: *
Pin: release o=Ubuntu,a=resolute-updates
Pin-Priority: 500

Package: *
Pin: release o=Ubuntu,a=resolute
Pin-Priority: 500

Package: *
Pin: origin ?*
Pin-Priority: -1

Package: *
Pin: origin ""
Pin-Priority: -1
P
  mapfile -t names < <(behind)
  if [ ${#names[@]} != 0 ]; then
    # One of them can be impossible. That must not stop the others.
    fix "${names[@]}" || for name in "${names[@]}"; do fix "$name"; done
    mapfile -t names < <(behind)
    [ ${#names[@]} = 0 ] || { echo "Still behind: ${names[*]}"; return 1; }
  fi
  # Offline, the lists are old ones. Then it tries again in an hour.
  [ -n "$fresh" ] || curl -fsSI -m 20 -o /dev/null http://archive.ubuntu.com/ubuntu/dists/resolute/InRelease || return 1
  touch "$here/updated"
}

# The updates that are for the agent or the user to decide about, as text for news.sh. Empty if there are none.
waiting() {
  local count all=() names=() tools=() name now newest
  count=$(apt-get -s upgrade --with-new-pkgs 2> /dev/null | grep -c '^Inst [^ ]* \[')
  [ "$count" = 0 ] || all+=("$count $([ "$count" = 1 ] && echo package || echo packages) (\`apt-get upgrade -y --with-new-pkgs\`)")
  # Those that came with the image and not from Ubuntu. If mise has installed one since, that comes first in PATH. The image has
  # the last six no more, but an older workspace does.
  for name in gh glab uv node go bun yq just hyperfine cloudflared; do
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
  # Without an answer, mise could hang.
  timeout -k 10 300 "$BASH" "$0" waiting
  touch "$here/looked"
}

mkdir -p "$here"
[ "${1:-}" != waiting ] || { waiting; exit; }
if [ "${1:-}" = always ]; then
  renice -n 15 $$ > /dev/null
  sleep 300
  while true; do once > "$here/upkeep.log" 2>&1; sleep 3600; done
fi
once
