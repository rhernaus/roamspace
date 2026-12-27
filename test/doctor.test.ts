import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, beforeEach, it } from "@effect/vitest";

import { type Facts, judge, show } from "../src/doctor.ts";
import { install, isNewer, newest } from "../src/update.ts";

const GB = 1024 ** 3;
const good: Facts = {
  ...{ engine: "Podman", answers: true, runs: true, service: true, watches: 524_288, instances: 1024, controllers: "cpu memory pids" },
  ...{ disks: [{ at: "/", free: 100 * GB, has: ["workspaces", "images", "settings"] }], unseen: [], freeMemory: 20 * GB, memory: 30 * GB, clock: 0.4, noDisk: null },
};
const bad = (facts: Partial<Facts>) => judge({ ...good, ...facts }).filter(({ state }) => state !== "ok");

it("finds nothing on a good machine, and each problem on another", () => {
  assert.deepStrictEqual(bad({}), []);
  assert.deepStrictEqual(bad({ storage: true }), []);
  // It only lends.
  assert.deepStrictEqual(bad({ engine: "Docker", runs: false }), []);
  const cases: ReadonlyArray<readonly [Partial<Facts>, string, string]> = [
    [{ engine: "Docker" }, "fail", "roamspace setup"],
    [{ answers: false }, "fail", "No workspace can start"],
    [{ service: false }, "fail", "Nothing is saved"],
    [{ storage: false }, "fail", "start roamspace-storage"],
    [{ controllers: "cpu" }, "warn", "screens"],
    [{ instances: 128 }, "warn", "max_user_instances=1024"],
    [{ disks: [{ at: "/", free: 2 * GB, has: ["images"] }] }, "fail", "Make room"],
    [{ disks: [{ at: "/", free: 12 * GB, has: ["workspaces", "images"] }] }, "warn", "15 GB"],
    // Only the full one of two, by its name.
    [{ disks: [{ at: "/btrfs", free: 2 * GB, has: ["workspaces"] }, { at: "/", free: 90 * GB, has: ["images", "settings"] }] }, "fail", "disk at /btrfs, with workspaces: 2 GB free"],
    [{ disks: [{ at: "/btrfs", free: 12 * GB, has: ["workspaces"] }] }, "warn", "about 5 GB"],
    [{ disks: [{ at: "/data", free: 2 * GB, has: ["saves"] }] }, "fail", "All machines save here, and that can fail. Make room."],
    [{ disks: [{ at: "/data", free: 12 * GB, has: ["saves"] }] }, "warn", "roamspace thin"],
    [{ disks: [{ at: "/", free: 12 * GB, has: ["workspaces", "images", "settings"] }] }, "warn", "with workspaces, images and settings: 12 GB"],
    // It says so, and warns for nothing.
    [{ unseen: [{ has: "images", why: "Could not look." }] }, "info", "-     disk with images: not checked. Could not look."],
    [{ freeMemory: 1 * GB }, "warn", "burst"],
    [{ clock: -400 }, "fail", "set-ntp"],
    [{ clock: undefined }, "warn", "online"],
    [{ noDisk: "Its mount option is missing." }, "fail", "Workspaces cannot start here. Its mount option is missing."],
  ];
  for (const [facts, state, says] of cases) {
    const [one, ...more] = bad(facts);
    assert.deepStrictEqual([one!.state, more.length], [state, 0], JSON.stringify(facts));
    assert.include(show(one!), says);
  }
});

let folder = "";
beforeEach(() => void (folder = fs.mkdtempSync(path.join(os.tmpdir(), "update-"))));
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

const github = (sum: (bytes: string) => string) => (async (address: string) => {
  const text = "the new one";
  if (address.endsWith("/latest")) return new Response(null, { status: 302, headers: { location: "https://github.com/rhernaus/roamspace/releases/tag/v0.16.1" } });
  return new Response(address.endsWith("SHA256SUMS") ? `${sum(text)}  roamspace-linux-x64\n` : text);
}) as unknown as typeof fetch;

it("installs the newest release only if it is what the release names", async () => {
  const program = path.join(folder, "roamspace");
  fs.writeFileSync(program, "the old one", { mode: 0o755 });
  const right = github((text) => NodeCrypto.createHash("sha256").update(text).digest("hex"));
  assert.strictEqual(await newest(right), "0.16.1");
  let refused = "";
  await install("0.16.1", program, github(() => "0".repeat(64))).catch((error: Error) => void (refused = error.message));
  assert.include(refused, "nothing changed");
  assert.strictEqual(fs.readFileSync(program, "utf8"), "the old one");
  await install("0.16.1", program, right);
  assert.strictEqual(fs.readFileSync(program, "utf8"), "the new one");
  assert.strictEqual(fs.statSync(program).mode & 0o777, 0o755);
  assert.deepStrictEqual(fs.readdirSync(folder), ["roamspace"]);
});

it("knows which version is newer", () => {
  for (const [one, other, is] of [["0.16.0", "0.15.9", true], ["0.15.0", "0.15.0", false], ["0.9.0", "0.10.0", false], ["1.0.0", "0.99.9", true]] as const)
    assert.strictEqual(isNewer(one, other), is, `${one} ${other}`);
});
