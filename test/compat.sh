#!/bin/bash
# test/compat.sh [version] checks T3 Code, lending and storage with Docker. With test/disk.sh and RESTIC it
# also checks real workspaces on btrfs. GitHub runs that part on its own, with podman. A workspace can only run the part with Docker.
# Without a version, it takes the tested one.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -x node_modules/.bin/vitest ] || { echo "FAIL  roamspace's own packages are missing: run pnpm install first"; exit 1; }
tested=$(sed -n 's/.*TESTED_T3 = "\(.*\)".*/\1/p' src/t3.ts)
version=${1:-$tested}
# The Docker of a workspace only sees /state.
place=${TMPDIR:-/tmp}
[ ! -d /opt/roamspace ] || place=/state
work=$(mktemp -d -p "$place" compat-XXXXXX)
trap 'rm -rf "$work"' EXIT
tag=roamspace-compat:$version
ok() { echo "ok    $1"; }

# The tested release has a known hash, which every new workspace depends on.
hash=
[ "$version" != "$tested" ] ||
  hash=$(sed -n 's/.*TESTED_T3_SHA256 = "\(.*\)".*/\1/p' src/image.ts)
# As src/image.ts has it: the files of the image, with the docs.
cp -r image "$work/image" && mkdir "$work/image/docs" && cp docs/*.md "$work/image/docs/"
build() {
  "$1" build -q -f "${CI_DOCKERFILE:-image/Dockerfile}" --build-arg T3_VERSION="$version" --build-arg T3_SHA256="$hash" -t "$2" "$work/image" > /dev/null ||
    { echo "FAIL  $1 builds the image"; exit 1; }
  ok "$1 built the image with T3 Code $version"
}

case ${2:-} in
  podman) : "${WORKSPACE_DISK:?run with test/disk.sh}" ;;
  '') ;;
  *) printf 'Usage: test/compat.sh [<version>]\n       RESTIC=<restic> test/disk.sh test/compat.sh [<version>]\n       RESTIC=<restic> test/disk.sh test/compat.sh <version> podman\n' >&2; exit 1 ;;
esac
if [ -n "${WORKSPACE_DISK:-}" ]; then
  [ -x "${RESTIC:?set RESTIC to the restic executable}" ] || { echo "FAIL  cannot run $RESTIC"; exit 1; }
  build podman "localhost/$tag"
  # Podman copies it once for the workspace's user. Not twice at the same time.
  id=$(podman create --pull=never --userns=keep-id:uid=1000,gid=1000 "localhost/$tag")
  podman rm "$id" > /dev/null
  ok "Podman prepared the image for the workspace's user"
  # Vitest exits successfully even when a whole suite was skipped.
  suites=(test/workspace.test.ts test/disk.test.ts)
  LENT_IMAGE=localhost/$tag npx vitest run "${suites[@]}" --reporter=default --reporter=json --outputFile.json="$work/results.json"
  node -e '
    const { testResults } = require(process.argv[1]);
    for (const file of process.argv.slice(2)) {
      const suite = testResults.find(one => one.name === require("node:path").resolve(file));
      if (!suite?.assertionResults.some(test => test.status === "passed")) throw Error("No tests passed in " + file);
    }' "$work/results.json" "${suites[@]}"
  test/screens.sh "localhost/$tag"
  [ "${2:-}" != podman ] || exit 0
fi

build docker "$tag"
name=roamspace-compat-$$
fail() { echo "FAIL  $1"; docker logs "$name" 2>&1 | grep -E 'WARN|ERROR' | tail -n 20 || true; exit 1; }
lent='' storage=''
# These containers are removed by the tests that made them, so those have to end first.
trap '[ -z "$lent" ] || wait "$lent" || cat "$work/lent.log"; [ -z "$storage" ] || wait "$storage" || cat "$work/storage.log"; docker rm -f "$name" > /dev/null 2>&1 || true; rm -rf "$work"' EXIT
# Mostly waiting, so these run beside the other checks. Their results come last.
LENT_IMAGE=$tag npx vitest run test/lent.test.ts > "$work/lent.log" 2>&1 &
lent=$!
OWN_STORAGE_REAL=docker npx vitest run test/ownStorage.test.ts > "$work/storage.log" 2>&1 &
storage=$!

# An agent's provider that accepts a request and never answers, so a turn stays busy.
printf 'ANTHROPIC_BASE_URL=http://127.0.0.1:9099\nANTHROPIC_AUTH_TOKEN=none\n' > "$work/login.env"
mkdir "$work/state"
# In a rootless Docker, such as that of a workspace, this machine's user is root. Claude Code only works as root with IS_SANDBOX.
user=$(id -u):$(id -g) more=()
[[ $(docker info -f '{{.SecurityOptions}}') != *rootless* ]] || { user=0:0; more=(--env=IS_SANDBOX=1); }
# In a workspace, its user always has the number 1000. Here, this machine's user has to read the files.
printf 'root:x:0:0:root:/root:/bin/bash\nt3:*:%s:%s::/state/home:/bin/bash\n' "${user%:*}" "${user#*:}" > "$work/passwd"
chmod 644 "$work/passwd"
start() {
  local state=${1:-$work/state}
  docker rm -f "$name" > /dev/null 2>&1 || true
  rm -f "$state/t3/userdata/server-runtime.json"
  docker run -d --name "$name" --user "$user" "${more[@]}" -v "$work/passwd:/etc/passwd:ro" --cap-add=SYS_PTRACE --cap-drop=MKNOD --security-opt=seccomp=unconfined \
    --env-file "$work/login.env" -v "$state:/state" "$tag" > /dev/null
  ready "$state"
}
ready() {
  for _ in $(seq 600); do
    [ -e "$1/t3/userdata/server-runtime.json" ] && return
    [ "$(docker inspect -f '{{.State.Running}}' "$name")" = true ] || break
    sleep 0.5
  done
  fail "the server reports that it is ready"
}
inside() { docker exec "$name" "$@"; }
probe() { node test/compat.ts "$1" "$work/state" "${@:2}"; }

# Accepts what an agent asks, and never answers.
silent() { docker exec -d "$name" node -e 'require("net").createServer((socket) => socket.on("error", () => {})).listen(9099, "127.0.0.1")'; }

start
ok "the server reports that it is ready"
silent

inside sh -c 'mkdir -p /state/workspaces/demo && cd /state/workspaces/demo && git init -q -b main && git -c user.name=C -c user.email=c@example.invalid commit -q --allow-empty -m Start'
inside t3 project add /state/workspaces/demo --title Demo > /dev/null || fail "t3 project add"
sleep 3
inside timeout 60 t3 thread start /state/workspaces/demo "Hello" --provider claudeAgent --model claude-sonnet-5-5 > "$work/thread.log" 2>&1 || true
for _ in $(seq 600); do probe busy && break; sleep 0.5; done
probe busy || { cat "$work/thread.log"; fail "a running turn counts as busy"; }
ok "a running turn counts as busy"
probe named || fail "the title of a thread with a running turn can be read"
ok "the title of a thread with a running turn can be read"
probe asking || fail "questions for the user can be counted"
for word in secret_request secretStatus responseCapability dynamic_tool_call auth_refresh; do
  inside sh -c "grep -qaF $word /opt/roamspace/t3/t3 || grep -rqaF $word /opt/roamspace/t3" || fail "T3 Code still calls it $word"
done
ok "questions for the user can be counted"
probe awaited || fail "work in the background can be counted"
while read -r rule; do
  inside sh -c "grep -qaE '$rule' /opt/roamspace/t3/t3" < /dev/null || fail "T3 Code still keeps work in the background like this: $rule"
done <<< "$(probe awaits)"
ok "work in the background that an agent waits for can be counted"
session=$(probe session)
inside sh -c "grep -qaF $session /opt/roamspace/t3/t3 || grep -rqaF $session /opt/roamspace/t3" || fail "T3 Code still marks the processes of a Claude session"
texts=$(probe texts)
inside sh -c "grep -qaF '$texts' /opt/roamspace/t3/t3 || grep -rqaF '$texts' /opt/roamspace/t3" || fail "T3 Code still names the sessions in which OpenCode writes a title"
variable=$(probe thread) || fail "a message of an agent is in its thread, and does not count as the user's"
ok "a message of an agent is in its thread, and does not count as the user's"
knows() { inside sh -c "cat /proc/[0-9]*/environ 2> /dev/null | tr '\\0' '\\n' | grep -qxF '$variable'"; }
for _ in $(seq 600); do knows && break; sleep 0.5; done # The agent itself starts a little later.
knows || fail "an agent knows its thread"
ok "an agent knows its thread"
# As the tools for its screen have it.
sessions() { inside sh -c "cat /proc/[0-9]*/environ 2> /dev/null | tr '\\0' '\\n' | sed -n 's/^CLAUDE_CODE_SESSION_ID=//p' | sort -u"; }
titled() { for its in $(sessions); do probe title "$its" && return; done; false; }
for _ in $(seq 600); do titled && break; sleep 0.5; done
titled || fail "the title of the thread of a session can be read"
ok "the title of the thread of a session can be read"
probe parent || fail "a thread says which one delegated it"
# How it makes one. The ID has the encoded ID of the call in it.
inside sh -c "tr '\n' ' ' < /opt/roamspace/t3/t3 | grep -qaE 'relationshipToParent:[[:space:]]*[\"\`]subagent[\"\`]'" || fail "T3 Code still marks a delegated thread"
ok "a thread says which one delegated it"
while read -r rule; do
  inside sh -c "tr '\n' ' ' < /opt/roamspace/t3/t3 | grep -qaE '$rule'" < /dev/null || fail "T3 Code still starts a session that the user does not read like this: $rule"
done <<< "$(probe unread)"
ok "the news can see which sessions the user does not read"
inside sh -c "grep -qaE '$(probe typed)' /opt/roamspace/t3/t3 || grep -rqaE '$(probe typed)' /opt/roamspace/t3" || fail "T3 Code still marks what the user types"
ok "T3 Code still marks what the user types"
while read -r part; do
  inside sh -c "grep -qaE '$part' /opt/roamspace/t3/t3" < /dev/null || fail "T3 Code still keeps the model for text generation like this: $part"
done <<< "$(probe chosen)"
ok "T3 Code still keeps the model for text generation in the same way"
while read -r call; do
  inside sh -c "tr '\n' ' ' < /opt/roamspace/t3/t3 | grep -qaE '$call'" < /dev/null || fail "T3 Code still takes and leaves port 443 like this: $call"
done <<< "$(probe serves)"
ok "T3 Code still takes and leaves port 443 on Tailscale in the same way"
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
read -r head log <<< "$(shell "$(token)" | node -pe 'const its = JSON.parse(require("fs").readFileSync(0)); `${its.snapshotSequence} ${its.eventLogId}`')"
[ "$head" -gt 0 ] || fail "the server tells its position"
shell "$(token)" "?resumeFrom=$head" | grep -q '"resumable":true' || fail "a current position resumes"
ok "a device resumes from the server's own position"

for _ in $(seq 600); do probe delivered && break; sleep 0.5; done
probe delivered || fail "the agent gets the message"
# Two older saves: one of a workspace that went on, and one of a workspace that was stopped to go back.
# Not with `docker pause`, which a rootless Docker without control groups does not have.
docker exec "$name" sh -c 'kill -STOP -1'
cp -a "$work/state" "$work/running"
docker exec "$name" sh -c 'kill -CONT -1'
docker stop -t 30 "$name" > /dev/null
cp -a "$work/state" "$work/stopped"
thread=${variable#*=}
for save in running stopped; do
  node test/compat.ts end "$work/$save"
  start "$work/$save"
  silent
  # It takes what waits in order. So once it has this message, it would have continued the turn too.
  inside t3 thread send "$thread" "Again" > "$work/send.log" 2>&1 || { cat "$work/send.log"; fail "a message works after going back to a save"; }
  for _ in $(seq 600); do node test/compat.ts again "$work/$save" && break; sleep 0.5; done
  node test/compat.ts again "$work/$save" || fail "an agent gets a message after going back to a save"
  node test/compat.ts ended "$work/$save" || fail "no turn goes on by itself after going back to a save of a workspace that was $save"
done
ok "no turn goes on by itself after going back to a save, and a new message works"
probe continue
mkdir -p "$work/state/home/.local/share/opencode"
printf 'Another older note\n' > "$work/state/codex/.roamspace-agents.md"
printf '# This machine is a roamspace workspace\n\nAn older note\n- **About roamspace:** its\n  end\nMy own rule\n' > "$work/state/codex/AGENTS.md"
start
silent
{ cat image/agents.md; echo "My own rule"; } | cmp -s - "$work/state/codex/AGENTS.md" || fail "Codex gets the new note, above the user's own rules"
ok "Codex gets the new note, above the user's own rules"
for _ in $(seq 600); do probe resumed && break; sleep 0.5; done
probe resumed || fail "T3 Code continues a turn that a stop cut short"
ok "T3 Code continues a turn that a stop cut short"
# As `restartT3` in src/Containers.ts does it. The stand-in for the provider is beside T3 Code, and has to go on.
for _ in $(seq 600); do probe delivered && break; sleep 0.5; done
probe delivered || fail "the turn that goes on is with the agent"
inside sh -c 'echo mine > /tmp/mine'
serving=$(inside pgrep -of 't3 serve')
rm "$work/state/t3/userdata/server-runtime.json"
docker kill --signal=HUP "$name" > /dev/null
ready "$work/state"
[ "$(inside pgrep -of 't3 serve')" != "$serving" ] && inside grep -q mine /tmp/mine && inside pgrep -f 'listen.9099' > /dev/null || fail "only T3 Code restarts"
for _ in $(seq 600); do probe resumed 2 && break; sleep 0.5; done
probe resumed 2 || fail "T3 Code continues a turn after a restart of only T3 Code"
ok "only T3 Code restarts, and continues its turn"
for agent in "claude @anthropic-ai/claude-code" "codex @openai/codex" "opencode @opencode/cli"; do
  read -r command package <<< "$agent"
  # What T3 Code runs: npm, in the folder where it finds the agent.
  # shellcheck disable=SC2016 # The shell in the container expands these.
  inside sh -c 'own() { [ "$(command -v "$1")" = "$HOME/.local/bin/$1" ] && "$1" --version; }
    own "$1" && at=$(readlink -f "$(command -v "$1")") &&
    npm install -g --prefix "${at%%/lib/node_modules/*}" "--allow-scripts=$2" "$2@latest" && own "$1"' \
    sh "$command" "$package" > "$work/update.log" 2>&1 || { cat "$work/update.log"; fail "T3 Code can update $command"; }
done
ok "T3 Code can update the agents"
inside t3 project add /state/workspaces --title Second > /dev/null
probe renumbered || fail "a continued copy starts its own event numbers"
# The lost copy went on past the save, so its devices hold later positions than the save has. Newer ones also say from which start of T3 Code.
for position in $((head - 1)) $((head + 50)); do
  for from in "" "&eventLogId=$log"; do
    shell "$(token)" "?resumeFrom=$position$from" | grep -q '"snapshotSequence"' || fail "position $position$from gets a full snapshot"
  done
done
ok "after a takeover, devices of the lost copy get a full snapshot"

inside t3 connect --help | grep -q -- --for || fail "t3 connect --for exists"
inside t3 pair --help | grep -q -- --tailscale || fail "t3 pair --tailscale exists"
ok "the connect commands exist"
for secret in $(probe secrets); do
  inside sh -c "grep -qaF '$secret' /opt/roamspace/t3/t3 || grep -rqaF '$secret' /opt/roamspace/t3" || fail "T3 Code still stores $secret"
done
ok "T3 Code still stores its T3 Connect link under the same names"

if ! wait "$lent" || ! grep -E 'Tests .*passed' "$work/lent.log"; then
  cat "$work/lent.log"; fail "a lent container keeps others out of the machine"
fi
ok "a lent container keeps others out of the machine, and ends by itself"
if ! wait "$storage" || ! grep -E 'Tests .*passed' "$work/storage.log"; then
  cat "$work/storage.log"; fail "roamspace can keep the storage itself"
fi
ok "roamspace can keep the storage itself"
echo "T3 Code $version works."
