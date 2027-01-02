import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, beforeEach, it } from "@effect/vitest";

import { type Facts, freeIdIn, judge, show } from "../src/doctor.ts";
import { install, isNewer, newest } from "../src/update.ts";

const GB = 1024 ** 3;
const good: Facts = {
  ...{ engine: "Podman", isInstalled: true, answers: true, isRoot: false, runtime: "crun", hasIds: true, freeId: 165_536, version: "4.3.0", session: "works", lingers: true, canLinger: true, hasTools: true },
  ...{ runs: true, service: true, watches: 524_288, instances: 1024, controllers: "cpu memory pids" },
  ...{ disks: [{ at: "/", free: 100 * GB, has: ["workspaces", "images", "settings"] }], freeMemory: 20 * GB, memory: 30 * GB, clock: 0.4, noDisk: null },
};
const bad = (facts: Partial<Facts>) => judge({ ...good, ...facts }).filter(({ state }) => state !== "ok");

it("finds nothing on a good machine, and each problem on another", () => {
  assert.deepStrictEqual(bad({}), []);
  assert.deepStrictEqual(bad({ storage: true }), []);
  assert.deepStrictEqual(bad({ direct: true }), []);
  assert.deepStrictEqual(bad({ comes: 94 * GB }), []);
  // Newer, or it does not say.
  for (const version of ["4.9.3", "5.0.0", ""]) assert.deepStrictEqual(bad({ version }), []);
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
    [{ disks: [{ at: "/", free: 90 * GB, has: ["workspaces", "images", "settings"] }, { at: "/mnt/disk", free: 12 * GB, has: ["storage"] }] }, "warn", "disk at /mnt/disk, with storage: 12 GB free"],
    [{ direct: false }, "warn", "sudo udevadm trigger --settle --sysname-match='loop*'"],
    [{ freeMemory: 1 * GB }, "warn", "burst"],
    [{ clock: -400 }, "fail", "set-ntp"],
    [{ clock: undefined }, "warn", "online"],
    [{ service: undefined, isInstalled: false, answers: false }, "fail", "sudo apt-get install -y podman crun`"],
    [{ hasIds: false }, "fail", 'sudo usermod --add-subuids 165536-231071 --add-subgids 165536-231071 "$(id -un)" && podman system migrate'],
    [{ session: "none", lingers: false }, "fail", "dbus-user-session"],
    [{ session: "no systemd", lingers: false }, "fail", "/etc/wsl.conf"],
    // `setup` turns it on by itself, or stops on it.
    [{ lingers: false }, "warn", 'sudo loginctl enable-linger "$(id -un)"'],
    [{ lingers: false, canLinger: false }, "fail", 'sudo loginctl enable-linger "$(id -un)"'],
    [{ version: "3.4.4" }, "fail", "Podman 3.4.4 is too old\n      roamspace needs Podman 4.3 or newer. "],
    [{ version: "4.2.1", runs: false }, "fail", "update Ubuntu to 24.04"],
    [{ isRoot: true }, "fail", "ordinary user"],
    [{ runtime: "runc" }, "warn", "sudo apt-get install -y crun"],
    [{ hasTools: false }, "fail", "sudo apt-get install -y btrfs-progs"],
    // About to move here. The doctor itself does not look at that.
    [{ comes: 95.5 * GB }, "fail", "The workspace needs 96 GB, and 5 GB more has to stay free. Make room."],
    [{ silence: "Cannot reach the storage." }, "fail", "the storage does not answer\n      Cannot reach the storage."],
    // One problem, and not two.
    [{ storage: false, silence: "Cannot reach the storage." }, "fail", "start roamspace-storage"],
    [{ noDisk: "Its mount option is missing." }, "fail", "Its mount option is missing."],
  ];
  for (const [facts, state, says] of cases) {
    const [one, ...more] = bad(facts);
    assert.deepStrictEqual([one!.state, more.length], [state, 0], JSON.stringify(facts));
    assert.include(show(one!), says);
  }
});

it("gives a user numbers that nobody has yet", () => {
  assert.strictEqual(freeIdIn("\n"), 100_000);
  assert.strictEqual(freeIdIn("one:100000:65536\ntwo:165536:65536\none:100000:65536"), 231_072);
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
