#!/bin/bash
set -euo pipefail
# Only this user gets in, so the projects inside can keep ordinary file modes.
chmod 700 /state
umask 022
mkdir -p "$XDG_CACHE_HOME/roamspace"
# With a word, only T3 Code starts again. What goes on beside it is there already.
again=${1:-}
[ -n "$again" ] || sudo -n /opt/roamspace/lib/as-root start || echo "Agents cannot use sudo in this workspace." >&2
[ -n "$again" ] || [ ! -e /run/roamspace/divided ] || (setsid /opt/roamspace/lib/session > /dev/null 2>&1 < /dev/null &)
ulimit -n "$(ulimit -Hn)" || true
mkdir -p "$HOME/.local/bin" "$XDG_CACHE_HOME" "$T3CODE_HOME" "$CLAUDE_CONFIG_DIR" "$CODEX_SQLITE_HOME" /state/workspaces
/opt/roamspace/lib/upkeep note || true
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
[ -n "$again" ] || (setsid tailscale workspace-keep > /dev/null 2>&1 < /dev/null &)
(umask 077 && export -p | grep -vE '^declare -x (HOSTNAME|PWD|OLDPWD|SHLVL|_)=' > "/run/user/$(id -u)/roamspace") || true
[ -n "$again" ] || (setsid /opt/roamspace/lib/upkeep always > /dev/null 2>&1 < /dev/null &)
# The browser of T3 Code's preview has a sandbox of its own, like Chromium.
unshare -Ur chroot / true 2> /dev/null || export T3CODE_SERVER_BROWSER_SANDBOX=0
cd /state/workspaces
# The container ends with this script. So T3 Code can start again, and all else goes on: after SIGHUP, or if it ended by itself. Not if
# that was within a minute: then the service on the machine starts all of it again, and says what is wrong. An own copy in ~/.local/bin
# comes first. Bash would let a program in the background, and all that it starts, ignore two signals.
why='' SECONDS=0
env --default-signal=INT,QUIT t3 serve --host 127.0.0.1 --port 3773 &
t3=$!
trap 'why=stop; kill "$t3" 2> /dev/null || true' TERM INT
trap 'why=${why:-again}; kill "$t3" 2> /dev/null || true' HUP
# A signal ends the first `wait`, and not T3 Code.
while wait "$t3" && code=0 || code=$?; kill -0 "$t3" 2> /dev/null; do :; done
[ "$why" = again ] || { [ -z "$why" ] && [ "$SECONDS" -ge 60 ]; } || exit "$code"
exec /opt/roamspace/bin/start-workspace again
