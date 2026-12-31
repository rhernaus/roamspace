#!/bin/bash
set -euo pipefail
# Only this user gets in, so the projects inside can keep ordinary file modes.
chmod 700 /state
umask 022
mkdir -p "$XDG_CACHE_HOME/roamspace"
sudo -n /opt/roamspace/lib/as-root start || echo "Agents cannot use sudo in this workspace." >&2
[ ! -e /run/roamspace/divided ] || (setsid /opt/roamspace/lib/session > /dev/null 2>&1 < /dev/null &)
ulimit -n "$(ulimit -Hn)" || true
mkdir -p "$HOME/.local/bin" "$XDG_CACHE_HOME" "$T3CODE_HOME" "$CLAUDE_CONFIG_DIR" "$CODEX_SQLITE_HOME" /state/workspaces
# Codex has one file for rules. Our note in it goes from its heading to its last point, and each start puts the current one there. All
# else is the user's. No heading? Then they took it out. No last point? Then nobody knows where theirs begins, and
# workspace-doctor says so. None of this may keep the workspace from starting.
new=/etc/claude-code/CLAUDE.md note=$CODEX_HOME/AGENTS.md
# Through a file next to it, so that a full disk or a stop halfway loses nothing. A link stays a link.
replace() {
  local real
  real=$(readlink -f "$1") && cat > "$real.next" && { [ ! -e "$real" ] || chmod --reference="$real" "$real.next"; } && mv "$real.next" "$real"
}
if [ ! -e "$note" ]; then
  replace "$note" < "$new" || true
elif read -r first last < <(awk '
  !first { if ($0 == "# This machine is a roamspace workspace") first = NR; next }
  !last { if (/^- \*\*About roamspace:\*\*/) last = NR; next }
  !/^ / { exit }
  { last = NR }
  END { if (last) print first, last }' "$note"); then
  { head -n "$((first - 1))" "$note" && cat "$new" && tail -n "+$((last + 1))" "$note"; } | replace "$note" || true
fi
rm -f "$CODEX_HOME/.roamspace-agents.md" || true # Up to 0.26.1, it was compared with this.
# T3 Code updates an agent where it finds it, and only root can write in /usr/local. So a workspace that still uses that
# agent gets its own copy, which comes first in PATH. If that fails, the other one still works. The link
# comes last, so half a copy does not count.
own_agent() {
  local own=$HOME/.local package=lib/node_modules/$2
  [ "$(command -v "$1")" = "/usr/local/bin/$1" ] && [ -d "/usr/local/$package" ] || return 0
  mkdir -p "$(dirname "$own/$package")" && rm -rf "$own/$package" "$own/bin/$1" \
    && cp -dR --reflink=auto "/usr/local/$package" "$own/$package" && cp -P "/usr/local/bin/$1" "$own/bin/$1" \
    || { rm -rf "$own/$package"; return 1; }
}
own_agent claude @anthropic-ai/claude-code || echo "This workspace has no own copy of Claude Code." >&2
own_agent codex @openai/codex || echo "This workspace has no own copy of Codex." >&2
# It is large, so only if someone uses it.
[ ! -d "$HOME/.local/share/opencode" ] || own_agent opencode @opencode/cli || echo "This workspace has no own copy of OpenCode." >&2
# Codex has them from /etc/codex. Only once, so that the user can remove them.
screens=$CLAUDE_CONFIG_DIR/.roamspace-screens
if [ ! -e "$screens" ]; then
  { claude mcp add --scope user screen -- /opt/roamspace/bin/screens tools > /dev/null && touch "$screens"; } || echo "Claude Code did not get the tools for screens." >&2
fi
# Its device identity and what it serves are in /state, so the address moves along.
if [ -e /state/tailscale/tailscaled.state ]; then
  tailscale workspace-daemon || echo "Tailscale did not start." >&2
fi
(setsid tailscale workspace-keep > /dev/null 2>&1 < /dev/null &)
(umask 077 && export -p | grep -vE '^declare -x (HOSTNAME|PWD|OLDPWD|SHLVL|_)=' > "/run/user/$(id -u)/roamspace") || true
(setsid /opt/roamspace/lib/upkeep always > /dev/null 2>&1 < /dev/null &)
# The browser of T3 Code's preview has a sandbox of its own, like Chromium.
unshare -Ur chroot / true 2> /dev/null || export T3CODE_SERVER_BROWSER_SANDBOX=0
cd /state/workspaces
exec t3 serve --host 127.0.0.1 --port 3773
