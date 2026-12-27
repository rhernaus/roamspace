#!/bin/bash
# T3 Code finds Tailscale through this name. The container may not create a network interface,
# so the daemon runs in userspace, with its socket where this user can write.
set -euo pipefail
umask 077
socket=/tmp/tailscaled.sock
daemon() {
  if [ -S "$socket" ] && /opt/roamspace/tailscale/tailscale --socket="$socket" status --json > /dev/null 2>&1; then return; fi
  mkdir -p /state/tailscale
  setsid /opt/roamspace/tailscale/tailscaled --tun=userspace-networking --statedir=/state/tailscale \
    --socket="$socket" --port=0 > /tmp/tailscaled.log 2>&1 < /dev/null &
  # Not longer than a minute, because T3 Code starts after this. Not if it has ended.
  local pid=$!
  for _ in $(seq 300); do
    [ -S "$socket" ] && return
    kill -0 "$pid" 2> /dev/null || break
    sleep 0.2
  done
  tail -n 3 /tmp/tailscaled.log >&2
  return 1
}
# T3 Code has port 443, and `serve` and `funnel` take that one if they get no other. What T3 Code itself runs is in src/t3.ts.
keeps_t3() {
  case "${2:-help}" in status | get-config | set-config | drain | clear | advertise | help) return ;; esac
  case "$*" in "serve "*[\ :]3773 | "serve --https=443 --set-path=/ off" | "serve --tcp=443 off") return ;; esac
  [[ " $* " =~ \ --?(help|h|service)[\ =] ]] || [[ " $* " =~ \ --?(https?|tcp|tls-terminated-tcp)[\ =]([0-9]+)\  && ${BASH_REMATCH[2]} != 443 ]]
}
case "${1:-}" in
  workspace-daemon) daemon ;;
  # It can stop, such as when the memory was full. A workspace can also join later.
  workspace-keep) while sleep 60; do [ ! -e /state/tailscale/tailscaled.state ] || daemon || true; done ;;
  # workspace-join <device name>, with an auth key on standard input or nothing to sign in by link.
  workspace-join)
    daemon
    key=$(cat)
    # `up` refuses if it does not hear about what is not the default.
    ssh=$(/opt/roamspace/tailscale/tailscale --socket="$socket" debug prefs 2> /dev/null | jq -r '.RunSSH // false' || echo false)
    if [ -n "$key" ]; then
      printf %s "$key" > /dev/shm/tailscale-key
      trap 'rm -f /dev/shm/tailscale-key' EXIT
      /opt/roamspace/tailscale/tailscale --socket="$socket" up --ssh="$ssh" --hostname="$2" --auth-key=file:/dev/shm/tailscale-key --timeout=60s
    else
      /opt/roamspace/tailscale/tailscale --socket="$socket" up --ssh="$ssh" --hostname="$2"
    fi
    ;;
  serve | funnel)
    keeps_t3 "$@" || { echo "Port 443 is the address of T3 Code here, so name another one: \`tailscale $1 --bg --https=8443 <port>\`, and to end that: \`tailscale $1 --https=8443 off\`." >&2; exit 1; }
    exec /opt/roamspace/tailscale/tailscale --socket="$socket" "$@"
    ;;
  *) exec /opt/roamspace/tailscale/tailscale --socket="$socket" "$@" ;;
esac
