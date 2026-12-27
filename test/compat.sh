#!/bin/bash
# Checks everything src/t3.ts assumes against a real T3 Code release, in a container like the ones
# roamspace runs. Needs Docker, Node and `pnpm install`. Usage: test/compat.sh <version>
# With WORKSPACE_DISK, a folder on btrfs, it also runs whole workspaces there. That needs Podman and RESTIC. See test/disk.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -x node_modules/.bin/vitest ] || { echo "FAIL  roamspace's own packages are missing: run pnpm install first"; exit 1; }
version=$1
work=$(mktemp -d)
name=roamspace-compat-$$
tag=roamspace-compat:$version
ok() { echo "ok    $1"; }
fail() { echo "FAIL  $1"; docker logs "$name" 2>&1 | grep -E 'WARN|ERROR' | tail -n 20 || true; exit 1; }
lent= agents= disks= storage=
# These containers are removed by the tests that made them, so those have to end first.
trap '[ -z "$lent" ] || wait "$lent" || cat "$work/lent.log"; [ -z "$agents" ] || wait "$agents" || cat "$work/agents.log"; [ -z "$disks" ] || wait "$disks" || cat "$work/disks.log"; [ -z "$storage" ] || wait "$storage" || cat "$work/storage.log"; docker rm -f "$name" > /dev/null 2>&1 || true; rm -rf "$work"' EXIT

# The tested release has a known hash, which every new workspace depends on.
hash=
[ "$version" != "$(sed -n 's/.*TESTED_T3 = "\(.*\)".*/\1/p' src/t3.ts)" ] ||
  hash=$(sed -n 's/.*TESTED_T3_SHA256 = "\(.*\)".*/\1/p' src/image.ts)
docker build -q --build-arg T3_VERSION="$version" --build-arg T3_SHA256="$hash" -t "$tag" image > /dev/null || fail "the image builds"
ok "the image builds with T3 Code $version"
# First, because it keeps the disk busy for minutes, and some of the tests watch the time.
if [ -n "${WORKSPACE_DISK:-}" ]; then
  loaded=$(docker save "$tag" | podman load -q | sed -n 's/^Loaded image[^:]*: //p')
  [ -n "$loaded" ] || fail "Podman gets the image"
  # Podman copies it once for the workspace's user. Not twice at the same time.
  podman rm "$(podman create --userns=keep-id:uid=1000,gid=1000 "$loaded")" > /dev/null
fi
# Mostly waiting, so these run beside the other checks. Their results come last.
LENT_IMAGE=$tag npx vitest run test/lent.test.ts > "$work/lent.log" 2>&1 &
lent=$!
if [ -n "${WORKSPACE_DISK:-}" ]; then
  LENT_IMAGE=$loaded npx vitest run test/workspace.test.ts > "$work/agents.log" 2>&1 &
  agents=$!
  LENT_IMAGE=$loaded npx vitest run test/disk.test.ts > "$work/disks.log" 2>&1 &
  disks=$!
fi
OWN_STORAGE_REAL=docker npx vitest run test/ownStorage.test.ts > "$work/storage.log" 2>&1 &
storage=$!

# An agent's provider that accepts a request and never answers, so a turn stays busy.
printf 'ANTHROPIC_BASE_URL=http://127.0.0.1:9099\nANTHROPIC_AUTH_TOKEN=none\n' > "$work/login.env"
mkdir "$work/state"
# In a workspace, its user always has the number 1000. Here, this machine's user has to read the files.
printf 'root:x:0:0:root:/root:/bin/bash\nt3:*:%s:%s::/state/home:/bin/bash\n' "$(id -u)" "$(id -g)" > "$work/passwd"
chmod 644 "$work/passwd"
start() {
  docker rm -f "$name" > /dev/null 2>&1 || true
  rm -f "$work/state/t3/userdata/server-runtime.json"
  docker run -d --name "$name" --user "$(id -u):$(id -g)" -v "$work/passwd:/etc/passwd:ro" --cap-add=SYS_PTRACE --cap-drop=MKNOD --security-opt=seccomp=unconfined \
    --env-file "$work/login.env" -v "$work/state:/state" "$tag" > /dev/null
  for _ in $(seq 600); do
    [ -e "$work/state/t3/userdata/server-runtime.json" ] && return
    [ "$(docker inspect -f '{{.State.Running}}' "$name")" = true ] || break
    sleep 0.5
  done
  fail "the server reports that it is ready"
}
inside() { docker exec "$name" "$@"; }
probe() { node test/compat.ts "$1" "$work/state" "${@:2}"; }

start
ok "the server reports that it is ready"
docker exec -d "$name" node -e 'require("net").createServer((socket) => socket.on("error", () => {})).listen(9099, "127.0.0.1")'

inside sh -c 'mkdir -p /state/workspaces/demo && cd /state/workspaces/demo && git init -q -b main && git -c user.name=C -c user.email=c@example.invalid commit -q --allow-empty -m Start'
inside t3 project add /state/workspaces/demo --title Demo > /dev/null || fail "t3 project add"
sleep 3
inside timeout 60 t3 thread start /state/workspaces/demo "Hello" --provider claudeAgent --model claude-sonnet-5-5 > "$work/thread.log" 2>&1 || true
for _ in $(seq 600); do probe busy && break; sleep 0.5; done
probe busy || { cat "$work/thread.log"; fail "a running turn counts as busy"; }
ok "a running turn counts as busy"
probe asking || fail "questions for the user can be counted"
for word in secret_request secretStatus responseCapability dynamic_tool_call auth_refresh; do
  inside sh -c "grep -qaF $word /opt/roamspace/t3/t3 || grep -rqaF $word /opt/roamspace/t3" || fail "T3 Code still calls it $word"
done
ok "questions for the user can be counted"
variable=$(probe thread) || fail "a message of an agent is in its thread, and does not count as the user's"
ok "a message of an agent is in its thread, and does not count as the user's"
knows() { inside sh -c "cat /proc/[0-9]*/environ 2> /dev/null | tr '\\0' '\\n' | grep -qxF '$variable'"; }
for _ in $(seq 600); do knows && break; sleep 0.5; done # The agent itself starts a little later.
knows || fail "an agent knows its thread"
ok "an agent knows its thread"
inside sh -c "grep -qaE '$(probe typed)' /opt/roamspace/t3/t3 || grep -rqaE '$(probe typed)' /opt/roamspace/t3" || fail "T3 Code still marks what the user types"
ok "T3 Code still marks what the user types"
# The text of several answers has line breaks between them.
answers() { inside sh -c "cat /opt/roamspace/t3/t3 | tr '\n' ' ' | grep -qaE '$(probe answer)'"; }
answers || fail "T3 Code still keeps the answer on a card as a message of whoever gave it"
for part in questionAnswer user_input_request; do
  inside sh -c "grep -qaF $part /opt/roamspace/t3/t3" || fail "T3 Code still keeps what was chosen on a card: $part"
done
ok "T3 Code still keeps the answer on a card as a message of whoever gave it"

token() { inside t3 auth session issue --token-only; }
server=http://127.0.0.1:3773
protocol=$(inside curl -sS "$server/.well-known/t3/environment" | node -pe 'JSON.parse(require("fs").readFileSync(0)).orchestrationProtocolVersion')
shell() {
  inside curl -sSf -H "authorization: Bearer $1" -H "x-t3-orchestration-protocol: $protocol" "$server/api/orchestration/shell${2:-}"
}
head=$(shell "$(token)" | node -pe 'JSON.parse(require("fs").readFileSync(0)).snapshotSequence')
[ "$head" -gt 0 ] || fail "the server tells its position"
shell "$(token)" "?resumeFrom=$head" | grep -q '"resumable":true' || fail "a current position resumes"
ok "a device resumes from the server's own position"

for _ in $(seq 600); do probe delivered && break; sleep 0.5; done
probe delivered || fail "the agent gets the message"
docker stop -t 30 "$name" > /dev/null
probe continue
mkdir -p "$work/state/home/.local/share/opencode"
printf 'An older note\n' > "$work/state/codex/.roamspace-agents.md"
printf 'An older note\nMy own rule\n' > "$work/state/codex/AGENTS.md"
start
{ cat image/agents.md; echo "My own rule"; } | cmp -s - "$work/state/codex/AGENTS.md" || fail "Codex gets the new note, above the user's own rules"
ok "Codex gets the new note, above the user's own rules"
for _ in $(seq 600); do probe resumed && break; sleep 0.5; done
probe resumed || fail "T3 Code continues a turn that a stop cut short"
ok "T3 Code continues a turn that a stop cut short"
for agent in "claude @anthropic-ai/claude-code" "codex @openai/codex" "opencode @opencode/cli"; do
  read -r command package <<< "$agent"
  # What T3 Code runs: npm, in the folder where it finds the agent.
  inside sh -c 'own() { [ "$(command -v "$1")" = "$HOME/.local/bin/$1" ] && "$1" --version; }
    own "$1" && at=$(readlink -f "$(command -v "$1")") &&
    npm install -g --prefix "${at%%/lib/node_modules/*}" "--allow-scripts=$2" "$2@latest" && own "$1"' \
    sh "$command" "$package" > "$work/update.log" 2>&1 || { cat "$work/update.log"; fail "T3 Code can update $command"; }
done
ok "T3 Code can update the agents"
inside t3 project add /state/workspaces --title Second > /dev/null
# The lost copy went on past the save, so its devices hold later positions than the save has.
for position in $((head - 1)) $((head + 50)); do
  shell "$(token)" "?resumeFrom=$position" | grep -q '"snapshotSequence"' || fail "position $position gets a full snapshot"
done
probe renumbered || fail "a continued copy starts its own event numbers"
ok "after a takeover, devices of the lost copy get a full snapshot"

inside t3 connect --help | grep -q -- --for || fail "t3 connect --for exists"
inside t3 pair --help | grep -q -- --tailscale || fail "t3 pair --tailscale exists"
ok "the connect commands exist"
for secret in $(probe secrets); do
  inside sh -c "grep -qaF '$secret' /opt/roamspace/t3/t3 || grep -rqaF '$secret' /opt/roamspace/t3" || fail "T3 Code still stores $secret"
done
ok "T3 Code still stores its T3 Connect link under the same names"

wait "$lent" && grep -E 'Tests .*passed' "$work/lent.log" ||
  { cat "$work/lent.log"; fail "a lent container keeps others out of the machine"; }
ok "a lent container keeps others out of the machine, and ends by itself"
if [ -n "$agents" ]; then
  wait "$agents" && grep -E 'Tests .*passed' "$work/agents.log" ||
    { cat "$work/agents.log"; fail "agents are root in a workspace, and have screens"; }
  ok "agents are root in a workspace, and have screens"
  wait "$disks" && grep -E 'Tests .*passed' "$work/disks.log" ||
    { cat "$work/disks.log"; fail "a workspace keeps every file, also when it moves and when it is from before 0.18.0"; }
  ok "a workspace keeps every file, also when it moves and when it is from before 0.18.0"
fi
wait "$storage" && grep -E 'Tests .*passed' "$work/storage.log" ||
  { cat "$work/storage.log"; fail "roamspace can keep the storage itself"; }
ok "roamspace can keep the storage itself"
echo "T3 Code $version works."
