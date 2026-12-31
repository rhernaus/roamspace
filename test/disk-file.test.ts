/** `roamspace setup --disk`: what it runs, with stand-ins for what needs root. `test/setup-disk.sh` does it for real, at GitHub. */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, beforeEach, it } from "@effect/vitest";

import { isDirect, isInFstab, planOf, propose, sizeIn, tooLarge } from "../src/disk.ts";

const GB = 1024 ** 3;
let root = "";
const at = (...parts: ReadonlyArray<string>) => path.join(root, ...parts);
const program = (name: string, script: string) => fs.writeFileSync(at("bin", name), `#!/bin/bash\n${script}\n`, { mode: 0o755 });

beforeEach(() => {
  // As with a home folder that has a space in its name.
  root = fs.mkdtempSync(path.join(os.tmpdir(), "a disk-"));
  fs.mkdirSync(at("bin"));
  fs.mkdirSync(at("workspaces"), { mode: 0o700 });
  fs.writeFileSync(at("fstab"), "UUID=1 / ext4 defaults 0 1"); // without an end of the line
  program("fallocate", 'echo "$2" > "$3"');
  program("mkfs.btrfs", 'echo btrfs >> "$2"');
  program("mountpoint", `[ -e "${at("mounted")}" ]`);
  program("sudo", `case "$1" in
    mount) [ -z "$FAIL_MOUNT" ] || { echo "mount: unknown filesystem type 'btrfs'" >&2; exit 32; }; touch "${at("mounted")}";;
    tee) case "\${@: -1}" in /etc/fstab) cat >> "${at("fstab")}";; *) cat > "${at("rules")}"; echo "\${@: -1}" >> "${at("rules")}";; esac;;
    udevadm) [ ! -e "${at("mounted")}" ];; # the rule has to be there before the mount
    rm) rm -f "${at("rules")}";;
    chown) ;;
    *) exec "$@";;
  esac`);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const plan = (names: ReadonlyArray<string> = []) =>
  planOf({ directory: at("workspaces"), file: at("workspaces.btrfs"), old: names.length === 0 ? null : at("workspaces.old"), names, size: 100 * GB, user: "1000:1000" });
const sh = (script: string, env = {}) =>
  spawnSync("sh", ["-ec", script], { encoding: "utf8", env: { ...process.env, PATH: `${at("bin")}:${process.env.PATH}`, ...env } });

it("makes the file, and writes a line that fstab can read", () => {
  const { commands } = plan();
  const { status, stderr } = sh(commands.join("\n"));
  assert.deepStrictEqual([status, stderr], [0, ""]);
  assert.strictEqual(fs.readFileSync(at("workspaces.btrfs"), "utf8"), "100G\nbtrfs\n");
  const lines = fs.readFileSync(at("fstab"), "utf8").trimEnd().split("\n");
  assert.strictEqual(lines[0], "UUID=1 / ext4 defaults 0 1");
  const fields = lines.at(-1)!.split(" ");
  assert.deepStrictEqual(fields.slice(2), ["btrfs", "loop,noatime,nofail,user_subvol_rm_allowed,flushoncommit", "0", "0"]);
  assert.deepStrictEqual(fields.slice(0, 2).map((field) => field.replaceAll("\\040", " ")), [at("workspaces.btrfs"), at("workspaces")]);
  assert.isTrue(isInFstab(lines.join("\n"), at("workspaces")));
  assert.isFalse(isInFstab(`# ${lines.at(-1)}`, at("workspaces")));
  assert.isFalse(isInFstab(lines.join("\n"), at("other")));
  assert.strictEqual(
    fs.readFileSync(at("rules"), "utf8"),
    'KERNEL=="loop*", ATTR{loop/backing_file}=="*/workspaces.btrfs", ATTR{loop/dio}=="0", RUN+="/usr/sbin/losetup --direct-io=on $devnode"\n/etc/udev/rules.d/60-roamspace.rules\n',
  );
});

it("knows whether the file has direct I/O", () => {
  const file = at("workspaces.btrfs");
  const direct = () => isDirect(file, at("block"));
  const loop = (name: string, of: string, dio: number) => {
    fs.mkdirSync(at("block", name, "loop"), { recursive: true });
    fs.writeFileSync(at("block", name, "loop/backing_file"), `${of}\n`);
    fs.writeFileSync(at("block", name, "loop/dio"), `${dio}\n`);
  };
  // A disk without a loop device, and one of something else.
  fs.mkdirSync(at("block/sda"), { recursive: true });
  loop("loop0", "/var/lib/snapd/snaps/core.snap", 0);
  assert.isUndefined(direct());
  fs.writeFileSync(file, "");
  assert.isUndefined(direct(), "it is not mounted");
  loop("loop1", file, 0);
  assert.isFalse(direct());
  loop("loop1", file, 1);
  assert.isTrue(direct());
});

it("keeps the files of released workspaces beside it, and which save each has", () => {
  for (const name of ["demo", "site"]) {
    fs.mkdirSync(at("workspaces", name, "states"), { recursive: true });
    fs.writeFileSync(at("workspaces", name, "lease.json"), name);
  }
  const { status, stderr } = sh(plan(["demo", "site"]).commands.join("\n"));
  assert.deepStrictEqual([status, stderr], [0, ""]);
  for (const name of ["demo", "site"]) {
    assert.deepStrictEqual(fs.readdirSync(at("workspaces", name)), ["lease.json"]);
    assert.deepStrictEqual(fs.readdirSync(at("workspaces.old", name)).toSorted(), ["lease.json", "states"]);
  }
});

it("leaves nothing if the disk cannot be mounted", () => {
  for (const names of [[], ["demo"]]) {
    for (const name of names) {
      fs.mkdirSync(at("workspaces", name));
      fs.writeFileSync(at("workspaces", name, "lease.json"), name);
    }
    const { commands, undo } = plan(names);
    assert.notStrictEqual(sh(commands.join("\n"), { FAIL_MOUNT: "yes" }).status, 0);
    assert.strictEqual(sh(undo.replaceAll("/etc/udev/rules.d/60-roamspace.rules", `"${at("rules")}"`)).status, 0);
    assert.deepStrictEqual(fs.readdirSync(root).toSorted(), ["bin", "fstab", "workspaces"]);
    assert.deepStrictEqual(fs.readdirSync(at("workspaces")), names);
    assert.strictEqual(fs.readFileSync(at("fstab"), "utf8"), "UUID=1 / ext4 defaults 0 1");
  }
});

it("knows sizes, and what fits", () => {
  assert.deepStrictEqual(["100G", "100gb", "2T", "100", "0G", "-5G", "1.5T", "100M", "G"].map(sizeIn), [100 * GB, 100 * GB, 2048 * GB, ...Array(6).fill(undefined)]);
  assert.isUndefined(tooLarge(100 * GB, { at: "/", free: 115 * GB }));
  assert.include(tooLarge(100 * GB, { at: "/", free: 80 * GB })!, "/ has 80 GB free, and 15 GB of that has to stay free for images. So 100 GB does not fit. Choose at most 65G, or make room first.");
  assert.include(tooLarge(1 * GB, { at: "/", free: 9 * GB })!, "Make room first.");
});

it("proposes a size that fits, or says how much room to make", () => {
  for (const [free, says] of [[500, "add `--disk 100G`"], [115, "add `--disk 100G`"], [114.9, "add `--disk 99G`"], [25, "add `--disk 10G`"]] as const) {
    assert.include(propose({ at: "/", free: free * GB }), says);
    assert.isUndefined(tooLarge(sizeIn(/--disk (\w+)/u.exec(says)![1]!)!, { at: "/", free: free * GB }));
  }
  assert.include(propose({ at: "/home", free: 20.5 * GB }), "The disk at /home has 20 GB free, so first make 5 GB of room");
});
