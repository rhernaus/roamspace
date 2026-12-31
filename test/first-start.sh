#!/bin/bash
# Makes this Ubuntu 24.04 machine a rented one, and checks it. Only for a machine that is thrown away: GitHub's.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "This changes the machine, so it only runs at GitHub." >&2; exit 1; }
cd "$(dirname "$0")/.."
work=$(mktemp -d)
chmod 755 "$work"

# GitHub's machine has more than a new one.
sudo systemctl stop docker.service docker.socket containerd.service || true
dpkg-query -W -f '${Package}\n' | grep -E '^(docker|containerd|moby|runc)' | xargs -r sudo apt-get purge -qy

cat > "$work/program" <<'END'
#!/bin/bash
set -e
case $1 in
  join) cat > /dev/null ;;
  prepare)
    docker build -t test - <<'D'
FROM ubuntu:24.04
RUN apt-get update -q && apt-get install -qy tini curl && chmod 666 /etc/passwd
ENV HOME=/state/home XDG_CACHE_HOME=/tmp/cache
D
    mkdir -p ~/.roamspace/programs/scripts/bin && printf '#!/bin/sh\necho newest\n' > ~/.roamspace/programs/scripts/bin/away && chmod -R 755 ~/.roamspace/programs/scripts
    ;;
esac
END
chmod 755 "$work/program"
ssh-keygen -q -t ed25519 -N '' -f "$work/id"
node -e '
  require("node:http").createServer((asked, answer) => {
    asked.pipe(require("node:fs").createWriteStream(process.argv[1])).on("finish", () => answer.end());
  }).listen(8099, "127.0.0.1")' "$work/report" &
trap 'kill $! || true' EXIT
# Hetzner and DigitalOcean give root a password that has to be changed first.
sudo chage -d 0 root
# Node itself does not load the text files that the code imports.
npx esbuild test/first-start.ts --bundle --platform=node --log-level=warning --outfile="$work/first-start.cjs"
node "$work/first-start.cjs" "$work/program" http://127.0.0.1:8099/ "$work/id.pub" > "$work/first"
sudo env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin setsid -w bash "$work/first" < /dev/null

cat "$work/report"
key=$(sed -n 's/^ready //p' "$work/report")
test -n "$key"
echo "there $key" > "$work/known"
there() {
  ssh -i "$work/id" -o IdentitiesOnly=yes -o BatchMode=yes -o HostKeyAlias=there \
    -o UserKnownHostsFile="$work/known" -o StrictHostKeyChecking=yes roamspace@127.0.0.1 "$@"
}
check() { echo "ok    $1"; }

test "$(there "docker exec -i away sh -c 'echo \"a  b\" \$HOME'")" = "a  b /state/home"
test "$(echo piped | there docker exec -i away cat)" = piped
check "a command runs in the container"
test "$(there docker exec -i away /opt/roamspace/bin/away)" = newest
check "the container has the scripts of this version"
for command in 'sudo -n true' 'true' 'docker ps' 'docker exec -i other true' ''; do
  if there "$command" < /dev/null > /dev/null 2>&1; then echo "FAIL  the key can run: $command" >&2; exit 1; fi
done
check "the key opens nothing else"
sudo sshd -T | grep -qx 'passwordauthentication no'
sudo sshd -T | grep -qx 'permitrootlogin no'
sudo passwd -S root | grep -q '^root L'
check "nobody can sign in with a password"
sudo iptables -C DOCKER-USER -d 169.254.169.254 -p tcp --dport 80 -j REJECT
code=0; there docker exec -i away curl -sS -m 5 http://169.254.169.254/ || code=$?
test "$code" = 7 # Refused at once, and not only slow.
check "the container cannot read the start script from the provider"
systemctl is-active roamspace-end
systemctl is-enabled roamspace-end
bash -n /usr/local/sbin/roamspace-end
test "$(there docker exec -i away cat /sys/fs/cgroup/pids.max)" = 16384
test "$(there docker exec -i away cat /proc/self/oom_score_adj)" = 500
test "$(cat "/proc/$(systemctl show -P MainPID roamspace-end)/oom_score_adj")" = -1000
check "the timer runs, also after a restart, and beside anything in the container"
