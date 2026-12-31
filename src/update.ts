/** Replaces this program by a release, if it has the hash that the release names. For all machines at once, see src/updates.ts. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

export const RELEASES = "https://github.com/rhernaus/roamspace/releases";
/** What a version changes, and first what to do for it. Only of that one: each has its own. */
export const notesOf = (version: string) => `${RELEASES}/tag/v${version}\nDoes this skip versions? Then read theirs too: ${RELEASES}`;
const FILE = "roamspace-linux-x64";

/** Such as 0.15.0, from the address that `latest` leads to. */
export const newest = async (get: typeof fetch = fetch): Promise<string> => {
  const { headers } = await get(`${RELEASES}/latest`, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(20_000) });
  const version = /\/tag\/v(\d+\.\d+\.\d+)$/u.exec(headers.get("location") ?? "")?.[1];
  if (version === undefined) throw new Error("GitHub did not say which release is the newest.");
  return version;
};

export const isNewer = (one: string, other: string) => {
  const [a, b] = [one, other].map((version) => version.split(".").map(Number));
  const at = a!.findIndex((part, i) => part !== b![i]);
  return at !== -1 && a![at]! > (b![at] ?? 0);
};

/** Writes it next to `program` and renames it, so that nothing ever sees half of it. */
export const install = async (version: string, program: string, get: typeof fetch = fetch) => {
  const load = async (name: string) => {
    const answer = await get(`${RELEASES}/download/v${version}/${name}`, { signal: AbortSignal.timeout(10 * 60_000) });
    if (!answer.ok) throw new Error(`GitHub answered ${answer.status} for ${name}.`);
    return Buffer.from(await answer.arrayBuffer());
  };
  const [bytes, sums] = await Promise.all([load(FILE), load("SHA256SUMS")]);
  const wanted = sums.toString().split("\n").find((line) => line.endsWith(`  ${FILE}`))?.slice(0, 64);
  if (wanted === undefined || NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== wanted)
    throw new Error("The download is not what the release names, so nothing changed. Try again.");
  const next = `${program}.${process.pid}.next`;
  try {
    NodeFS.writeFileSync(next, bytes, { mode: 0o755 });
    NodeFS.renameSync(next, program);
  } finally {
    NodeFS.rmSync(next, { force: true });
  }
};
