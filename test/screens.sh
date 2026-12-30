#!/bin/bash
# Tests the screens of agents (test/screens.test.ts) in a new container of this image, with nothing of this machine in it but a
# copy of the code. Never run that test in a workspace: a mistake in screens.py could delete what is there. Needs Podman.
# Usage: test/screens.sh <image> [<option for Vitest>...]
set -euo pipefail
cd "$(dirname "$0")/.."
image=${1:?Usage: test/screens.sh <image> [<option for Vitest>...]}
shift
name=roamspace-screens-$(tr -d - < /proc/sys/kernel/random/uuid)
trap 'podman rm -f -t 0 "$name" > /dev/null' EXIT
# The rights of a workspace, see Containers.ts. T3 Code does not start, so there is nothing in it that someone could miss.
podman run -d --pull=never --name "$name" --userns=keep-id:uid=1000,gid=1000 --user=1000:1000 --no-hosts \
  --cap-add=NET_ADMIN --cap-add=NET_RAW --cap-add=SYS_PTRACE --security-opt=seccomp=unconfined --security-opt=unmask=ALL \
  --cgroupns=private --pids-limit=16384 --shm-size=1g --tmpfs=/run:rw,exec,mode=755 -e ROAMSPACE_SCREENS_TEST=alone \
  --entrypoint /opt/roamspace/bin/tini "$image" -- bash -c '
    mkdir -p "$HOME" /state/workspaces "$XDG_CACHE_HOME/roamspace" /tmp/code
    sudo -n /opt/roamspace/lib/as-root start
    exec /opt/roamspace/lib/session' > /dev/null
ready() { podman exec "$name" bash -c '[ -S /run/user/1000/systemd/private ] && [ -S /tmp/roamspace-screens/service.sock ]'; }
for _ in $(seq 300); do
  ! ready || break
  [ "$(podman inspect -f '{{.State.Running}}' "$name")" = true ] || break
  sleep 1
done
ready || { echo "FAIL  the container for the screens did not start"; podman logs "$name"; exit 1; }
# What only the test uses: windows that write down their keys, pictures, another way to open links, and a portal that hangs here.
podman exec "$name" sh -c 'sudo apt-get update && sudo apt-get install -y python3-tk python3-pil libglib2.0-bin xdg-desktop-portal-gtk' > /dev/null
tar -c node_modules package.json vitest.config.ts tsconfig.json src test image | podman exec -i "$name" tar -x -C /tmp/code
podman exec -w /tmp/code "$name" node_modules/.bin/vitest run --project short test/screens.test.ts "$@"
