#!/bin/bash
# An empty container on another machine of the owner, for one workspace. See src/lending.ts.
# Only the key LENT_TO may enter. After LENT_SECONDS it is over, or after LENT_IDLE_SECONDS without anyone.
set -euo pipefail
free_mb() { df --output=avail -BM / | tail -1 | tr -dc 0-9; }
[ "$(free_mb)" -ge 20480 ] || { echo "Its disk is almost full." >&2; exit 1; }
# This runs as whichever user owns the machine. sudo and SSH need their name.
users=$(grep -v '^t3:' /etc/passwd) && printf '%s\nt3:*:%s:%s::%s:/bin/bash\n' "$users" "$(id -u)" "$(id -g)" "$HOME" > /etc/passwd
ulimit -n "$(ulimit -Hn)" || true
# It asks for a right that this container does not have with Docker, and then does not start at all. It can do without.
ping -V > /dev/null 2>&1 || sudo -n setcap -r /usr/bin/ping || true
mkdir -p "$HOME/.local/bin" "$XDG_CACHE_HOME" /state/ssh
cd /state/ssh
# A new one each time: `away` tells by it that this disk is empty.
ssh-keygen -q -t ed25519 -N '' -C '' -f host
printf 'restrict %s\n' "$LENT_TO" > keys
seconds=$LENT_SECONDS idle_seconds=$LENT_IDLE_SECONDS
unset LENT_TO LENT_SECONDS LENT_IDLE_SECONDS
{
  cat <<'C'
Port 2222
HostKey /state/ssh/host
AuthorizedKeysFile /state/ssh/keys
AuthenticationMethods publickey
DisableForwarding yes
PidFile none
UsePAM no
# There is only one user.
StrictModes no
MaxSessions 200
MaxStartups 200
ClientAliveInterval 30
ClientAliveCountMax 10
C
  # Commands get what the image sets, as they do in a workspace.
  printf 'SetEnv'
  while IFS='=' read -r -d '' name value; do
    case $name in HOSTNAME | PWD | OLDPWD | SHLVL | _) continue ;; esac
    value=${value//\\/\\\\}
    printf ' "%s=%s"' "$name" "${value//\"/\\\"}"
  done < <(env -0)
  echo
} > config
timeout "$seconds" /usr/sbin/sshd -D -e -f /state/ssh/config &
# When this script ends, so does all that runs in the container. The machine that borrows ends it earlier
# than this, unless it is gone. Its connection stays open for ten minutes after a command.
alone=0
while kill -0 $! 2> /dev/null; do
  # A command here can kill this too, such as `pkill sleep`.
  sleep 5 || true
  # Since OpenSSH 9.8, each connection has a program of its own.
  if pgrep -f '^sshd(-session)?: t3' > /dev/null; then alone=0; else alone=$((alone + 5)); fi
  [ "$alone" -lt "$idle_seconds" ] || exit 0
  # The owner's own programs need the rest.
  [ "$(free_mb)" -ge 5120 ] || { echo "The disk is almost full, so this ends." >&2; exit 1; }
done
