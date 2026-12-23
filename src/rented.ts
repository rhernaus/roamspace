import * as NodeCrypto from "node:crypto";

import * as Schema from "effect/Schema";

import { recordKey, type WorkspaceStorage } from "./Records.ts";
import { IMAGES, savesPrefix } from "./Saves.ts";

/** What a rented machine knows about its own end. */
export const Rented = Schema.Struct({
  /** When the provider ends it, in milliseconds since 1970. */
  until: Schema.Finite,
  /** Gives the workspace back after this long without a turn. */
  idleMs: Schema.Finite,
});
export type Rented = typeof Rented.Type;

/** A rented machine gives the workspace back this long before its end. */
export const GIVE_BACK_MS = 10 * 60_000;

/** Whether a rented machine gives the workspace back now. `cut` does not wait for a turn. */
export const giveBackNow = (
  rented: Rented,
  seen: { readonly recall: boolean; readonly busy: boolean; readonly activeAt: number },
  now: number,
): { readonly cut: boolean } | undefined => {
  if (now >= rented.until - GIVE_BACK_MS) return { cut: true };
  if (seen.busy) return undefined;
  return seen.recall || now - seen.activeAt >= rented.idleMs ? { cut: false } : undefined;
};

const base64url = (text: string) => Buffer.from(text).toString("base64url");
const R2 = /^([0-9a-f]{32})\.(?:\w+\.)?r2\.cloudflarestorage\.com$/u;

interface Reach {
  readonly scope: "object-read-only" | "object-read-write";
  /** Relative to the bucket's prefix. */
  readonly folders: ReadonlyArray<string>;
  readonly objects: ReadonlyArray<string>;
}

export const reachWorkspace = (name: string, workspace: string): Reach => ({
  scope: "object-read-write",
  folders: [savesPrefix(workspace)],
  objects: [recordKey(name)],
});
export const REACH_IMAGES: Reach = { scope: "object-read-only", folders: [IMAGES], objects: [] };

/**
 * Makes a key that reaches only a part of the bucket, and ends by itself. Undefined if this
 * bucket's provider offers none. R2's are signed here, without asking Cloudflare:
 * https://developers.cloudflare.com/r2/api/s3/temporary-credentials/
 */
export const limitStorage = (
  storage: WorkspaceStorage,
  reach: Reach,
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
      scope: reach.scope,
      paths: {
        prefixPaths: reach.folders.map((folder) => `${storage.prefix}/${folder}`),
        objectPaths: reach.objects.map((object) => `${storage.prefix}/${object}`),
      },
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

/** What the machine writes to its report link. Anything else is the end of its log. */
export const READY = "ready";
export const RUNNING = "running";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Runs once on the rented machine. See `Cloud.create` for what it can count on. */
export const bootScript = (input: {
  readonly machine: string;
  readonly name: string;
  readonly image: string;
  readonly docker: boolean;
  readonly program: { readonly url: string; readonly sha256: string };
  readonly reportLink: string;
  readonly invite: string;
  readonly giveUpAfterSeconds: number;
}): string => `#!/bin/bash
set -euo pipefail
umask 077
log=$(mktemp)
exec > "$log" 2>&1
report() { curl -fsS --retry 8 --retry-all-errors -X PUT -H 'content-type:' --data-binary "$1" ${quote(input.reportLink)}; }
trap 'code=$?; [ $code = 0 ] || report "exit code $code
$(tail -c 2000 "$log")"' EXIT
# The save tool tells machines apart by this name.
sudo hostnamectl set-hostname ${input.machine}
echo "127.0.1.1 ${input.machine}" | sudo tee -a /etc/hosts > /dev/null
sudo loginctl enable-linger "$(id -un)"
export XDG_RUNTIME_DIR=/run/user/$(id -u)
export DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus
ldconfig -p | grep libatomic.so.1 > /dev/null || { sudo apt-get update -q && sudo apt-get install -qy libatomic1; }
program=$HOME/.local/bin/roamspace
mkdir -p "$HOME/.local/bin"
curl -fsSL --retry 8 --retry-all-errors -o "$program" ${quote(input.program.url)}
echo ${quote(`${input.program.sha256}  `)}"$program" | sha256sum -c -
chmod 700 "$program"
for _ in $(seq 120); do
  if docker info > /dev/null 2>&1 && systemctl --user show-environment > /dev/null 2>&1; then break; fi
  sleep 1
done
base64 -d <<< ${Buffer.from(input.invite).toString("base64")} | "$program" join > /dev/null
"$program" prepare ${input.docker ? "--docker " : ""}${quote(input.image)}
report ${READY}
failures=0
until "$program" start ${input.name}; do
  # Normal until the machine that has it now has released it.
  tail -n 3 "$log" | grep 'belongs to' > /dev/null || failures=$((failures + 1))
  if [ $failures = 5 ] || [ $SECONDS -gt ${input.giveUpAfterSeconds} ]; then exit 1; fi
  sleep 3
done
# From here someone can work in it, so nothing may look like a failed start.
trap - EXIT
report ${RUNNING}
`;
