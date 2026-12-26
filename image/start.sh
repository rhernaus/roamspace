#!/bin/bash
set -euo pipefail
# Only this user gets in, so the projects inside can keep ordinary file modes.
chmod 700 /state
umask 022
# This runs as whichever user owns the workspace's files. Give that user a name and this home folder. sudo needs that.
for file in passwd group; do
  sed "/^[^:]*:[^:]*:$([ $file = passwd ] && id -u || id -g):/d" "/etc/$file" > "/tmp/$file"
done
printf 't3:*:%s:%s:T3 Code:%s:/bin/bash\n' "$(id -u)" "$(id -g)" "$HOME" >> /tmp/passwd
printf 't3:x:%s:\n' "$(id -g)" >> /tmp/group
cat /tmp/passwd > /etc/passwd && cat /tmp/group > /etc/group
mkdir -p "$XDG_CACHE_HOME/roamspace" # or root makes it
# Brings back what was changed in the system before, and prepares the screens.
sudo -n /usr/local/lib/roamspace/as-root start "$(id -u)" "$(id -g)" || echo "Agents cannot use sudo in this workspace." >&2
[ ! -e /run/roamspace/divided ] || (setsid /usr/local/lib/roamspace/session > /dev/null 2>&1 < /dev/null &)
ulimit -n "$(ulimit -Hn)" || true
mkdir -p "$HOME/.local/bin" "$XDG_CACHE_HOME" "$T3CODE_HOME" "$CLAUDE_CONFIG_DIR" "$CODEX_SQLITE_HOME" /state/workspaces
# Codex has one file for rules. Its first part is our note, and stays current. What the user added below it stays too.
# If the user changed the first part, the file is theirs. None of this may keep the workspace from starting.
new=/etc/claude-code/CLAUDE.md note=$CODEX_HOME/AGENTS.md ours=$CODEX_HOME/.roamspace-agents.md
starts_with() { [ -s "$2" ] && head -c "$(stat -c %s "$2")" "$1" | cmp -s - "$2"; }
# Through a file next to it, so that a full disk or a stop halfway loses nothing. A link stays a link.
replace() {
  local real
  real=$(readlink -f "$1") && cat > "$real.next" && { [ ! -e "$real" ] || chmod --reference="$real" "$real.next"; } && mv "$real.next" "$real"
}
if [ ! -e "$note" ]; then
  replace "$note" < "$new" || true
elif ! starts_with "$note" "$new" && starts_with "$note" "$ours"; then
  { cat "$new" && tail -c "+$(($(stat -c %s "$ours") + 1))" "$note"; } | replace "$note" || true
fi
if starts_with "$note" "$new" && ! cmp -s "$new" "$ours"; then replace "$ours" < "$new" || true; fi
# T3 Code updates an agent where it finds it, and nobody here can write to the image. So a workspace that still uses the
# image's agent gets its own copy, which comes first in PATH. If that fails, the image's agent still works. The link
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
  { claude mcp add --scope user screen -- /usr/local/bin/screens tools > /dev/null && touch "$screens"; } || echo "Claude Code did not get the tools for screens." >&2
fi
# Left by the last run. The helper makes it again.
rm -f "$XDG_CACHE_HOME/docker.sock"
# Its device identity and what it serves are in /state, so the address moves along.
if [ -e /state/tailscale/tailscaled.state ]; then
  tailscale workspace-daemon || echo "Tailscale did not start." >&2
fi
(umask 077 && export -p | grep -vE '^declare -x (HOSTNAME|PWD|OLDPWD|SHLVL|_)=' | sudo -n install -m 600 -o "$(id -u)" /dev/stdin /run/roamspace/environment) || true
(setsid /usr/local/lib/roamspace/upkeep always > /dev/null 2>&1 < /dev/null &)
# The browser of T3 Code's preview has a sandbox of its own, like Chromium.
unshare -Ur chroot / true 2> /dev/null || export T3CODE_SERVER_BROWSER_SANDBOX=0
cd /state/workspaces
exec t3 serve --host 127.0.0.1 --port 3773
