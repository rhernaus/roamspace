import * as NodeCrypto from "node:crypto";

import * as Schema from "effect/Schema";

import { Address } from "./clouds.ts";
import { FOR_AWAY, PROGRAMS } from "./image.ts";
import type { WorkspaceStorage } from "./Records.ts";
import { IMAGES } from "./Saves.ts";

const base64url = (text: string) => Buffer.from(text).toString("base64url");
const R2 = /^([0-9a-f]{32})\.(?:\w+\.)?r2\.cloudflarestorage\.com$/u;

/**
 * Makes a key that only reads the workspace images, and ends by itself. Undefined if this bucket's
 * provider offers none. R2's are signed here, without asking Cloudflare:
 * https://developers.cloudflare.com/r2/api/s3/temporary-credentials/
 */
export const imagesOnly = (
  storage: WorkspaceStorage,
  now: number,
  seconds: number,
): WorkspaceStorage | undefined => {
  const { host } = new URL(storage.endpoint);
  const account = R2.exec(host)?.[1];
  if (account === undefined || storage.sessionToken !== undefined) return undefined;
  const issued = Math.floor(now / 1000);
  const payload = [
    { alg: "HS256", typ: "JWT" },
    {
      bucket: storage.bucket,
      scope: "object-read-only",
      paths: { prefixPaths: [`${storage.prefix}/${IMAGES}`], objectPaths: [] },
      sub: account,
      iss: storage.accessKeyId,
      aud: host,
      iat: issued,
      exp: issued + seconds,
    },
  ]
    .map((part) => base64url(JSON.stringify(part)))
    .join(".");
  const signature = NodeCrypto.createHmac("sha256", storage.secretAccessKey)
    .update(payload)
    .digest("base64url");
  const token = `${payload}.${signature}`;
  return {
    ...storage,
    secretAccessKey: NodeCrypto.createHash("sha256").update(token).digest("hex"),
    sessionToken: Buffer.from(`jwt/${token}`).toString("base64"),
  };
};

/** How to reach a rented machine, and how to know that it is the right one. */
export const Access = Schema.Struct({
  address: Address,
  /** Made for this rental. */
  key: Schema.NonEmptyString,
  hostKey: Schema.String.check(Schema.isPattern(/^ssh-ed25519 [A-Za-z0-9+/=]+$/u)),
  /** The owner's own machine. Its name, and the SSH server is in the container already. */
  own: Schema.optionalKey(Schema.NonEmptyString),
});
export type Access = typeof Access.Type;

/** What comes before a command to run it in the container. */
export const enter = ({ own }: Access) => (own === undefined ? "docker exec -i away " : "");

/** The files that ssh needs. `folder` is where the one who uses them finds them. */
export const sshFiles = ({ address, key, hostKey, own }: Access, folder: string) => ({
  ...(own === undefined ? {} : { own }),
  id: key,
  known_hosts: `there ${hostKey}\n`,
  ssh_config: `Host there
  HostName ${address.host}
  Port ${address.port}
  User ${address.user}
  HostKeyAlias there
  IdentityFile ${folder}/id
  IdentitiesOnly yes
  UserKnownHostsFile ${folder}/known_hosts
  GlobalKnownHostsFile /dev/null
  StrictHostKeyChecking yes
  BatchMode yes
  ConnectTimeout 15
  ServerAliveInterval 15
  ServerAliveCountMax 4
  ControlMaster auto
  ControlPath /tmp/away-%C
  ControlPersist 10m
`,
});

/** What the machine writes to its report link, with its host key. Anything else is the end of its log. */
export const READY = /^ready (ssh-ed25519 [A-Za-z0-9+/=]+)$/u;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Runs once on the rented machine. See `Cloud.create` for what it can count on. */
export const bootScript = (input: {
  readonly image: string;
  /** What the engine calls the image. */
  readonly tag: string;
  readonly program: { readonly url: string; readonly sha256: string };
  readonly reportLink: string;
  readonly invite: string;
  /** May enter, for as long as the machine exists. */
  readonly publicKey: string;
}): string => `#!/bin/bash
set -euo pipefail
umask 077
log=$(mktemp)
exec > "$log" 2>&1
report() { curl -fsS --retry 8 --retry-all-errors -X PUT -H 'content-type:' --data-binary "$1" ${quote(input.reportLink)}; }
trap 'code=$?; [ $code = 0 ] || report "exit code $code
$(tail -c 2000 "$log")"' EXIT
mkdir -p "$HOME/.ssh" "$HOME/.local/bin" "$HOME/away"
# An agent has this key. It opens the container and not this machine, where it could stop the timer that ends it.
cat > "$HOME/.local/bin/enter-away" <<'END'
#!/bin/bash
inside=\${SSH_ORIGINAL_COMMAND#docker exec -i away }
[ "$inside" != "$SSH_ORIGINAL_COMMAND" ] || { echo "Only commands in the container can run here." >&2; exit 1; }
exec docker exec -i away sh -c "exec $inside"
END
chmod 700 "$HOME/.local/bin/enter-away"
echo "restrict,command=\\"$HOME/.local/bin/enter-away\\" "${quote(input.publicKey)} >> "$HOME/.ssh/authorized_keys"
# Many commands share one connection, and a save at home silences it for a moment.
printf 'MaxSessions 200\\nMaxStartups 200\\nClientAliveInterval 30\\nClientAliveCountMax 10\\nPasswordAuthentication no\\n' \\
  | sudo tee /etc/ssh/sshd_config.d/00-away.conf > /dev/null
sudo chmod 644 /etc/ssh/sshd_config.d/00-away.conf
sudo ssh-keygen -A
sudo systemctl restart ssh || sudo systemctl restart sshd
ldconfig -p | grep libatomic.so.1 > /dev/null || { sudo apt-get update -q && sudo apt-get install -qy libatomic1; }
program=$HOME/.local/bin/roamspace
curl -fsSL --retry 8 --retry-all-errors -o "$program" ${quote(input.program.url)}
echo ${quote(`${input.program.sha256}  `)}"$program" | sha256sum -c -
chmod 700 "$program"
for _ in $(seq 120); do
  if docker info > /dev/null 2>&1; then break; fi
  sleep 1
done
base64 -d <<< ${Buffer.from(input.invite).toString("base64")} | "$program" join > /dev/null
"$program" prepare ${quote(input.image)}
# As a workspace runs at home, but without anything of the owner. Whatever runs in it leaves room for the timer.
docker run -d --name away --restart=unless-stopped --user "$(id -u):$(id -g)" --cap-add=SYS_PTRACE \\
  --cap-drop=MKNOD --security-opt=seccomp=unconfined --pids-limit=16384 --oom-score-adj=500 --shm-size=1g -v "$HOME/away:/state" \\
  --entrypoint /usr/bin/tini ${quote(input.tag)} -- sleep infinity
# The image can have older scripts.
docker cp "$HOME/.roamspace/programs/${FOR_AWAY}/." away:${PROGRAMS}
docker exec away sh -c 'users=$(grep -v "^t3:" /etc/passwd); printf "%s\\nt3:*:%s:%s::%s:/bin/bash\\n" "$users" "$(id -u)" "$(id -g)" "$HOME" > /etc/passwd; mkdir -p "$HOME/.local/bin" "$XDG_CACHE_HOME"'
report "ready $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
`;
