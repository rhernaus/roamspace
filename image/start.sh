#!/bin/bash
set -euo pipefail
# Only this user gets in, so the projects inside can keep ordinary file modes.
chmod 700 /state
umask 022
# This runs as whichever user owns the workspace's files. Give that user a name and this home folder.
for file in passwd group; do
  sed "/^[^:]*:[^:]*:$([ $file = passwd ] && id -u || id -g):/d" "/etc/$file" > "/tmp/$file"
done
printf 't3:x:%s:%s:T3 Code:%s:/bin/bash\n' "$(id -u)" "$(id -g)" "$HOME" >> /tmp/passwd
printf 't3:x:%s:\n' "$(id -g)" >> /tmp/group
cat /tmp/passwd > /etc/passwd && cat /tmp/group > /etc/group
ulimit -n "$(ulimit -Hn)" || true
mkdir -p "$HOME/.local/bin" "$XDG_CACHE_HOME" "$T3CODE_HOME" "$CLAUDE_CONFIG_DIR" "$CODEX_SQLITE_HOME" /state/workspaces
# Codex has one file for rules. Its first part is our note, and stays current. What the user added below it stays too.
# If the user changed the first part, the file is theirs.
new=/etc/claude-code/CLAUDE.md note=$CODEX_HOME/AGENTS.md ours=$CODEX_HOME/.roamspace-agents.md
starts_with() { [ -s "$2" ] && head -c "$(stat -c %s "$2")" "$1" | cmp -s - "$2"; }
if [ ! -e "$note" ]; then
  cp "$new" "$note"
elif ! starts_with "$note" "$new" && starts_with "$note" "$ours"; then
  rules=$(mktemp)
  tail -c "+$(($(stat -c %s "$ours") + 1))" "$note" > "$rules"
  # Into the same file, which can be a link or have a mode of its own.
  cat "$new" "$rules" > "$note"
  rm "$rules"
fi
cmp -s "$new" "$ours" || cp "$new" "$ours"
# Left by the last run. The helper makes it again.
rm -f "$XDG_CACHE_HOME/docker.sock"
# Its device identity and what it serves are in /state, so the address moves along.
if [ -e /state/tailscale/tailscaled.state ]; then
  tailscale workspace-daemon || echo "Tailscale did not start." >&2
fi
cd /state/workspaces
exec t3 serve --host 127.0.0.1 --port 3773
