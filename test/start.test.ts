/**
 * A whole start by image/as-root.sh, on a folder that stands in for the system, with an apt that only pretends. An agent's
 * change in the file of a package must survive whatever cuts a start off. test/workspace.test.ts has it in a real workspace.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, beforeEach, it } from "@effect/vitest";

const THEIRS = "of the package\n";
let folder = "";
const at = (...names: string[]) => path.join(folder, ...names);
const write = (name: string, text: string, mode = 0o644) => {
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  fs.writeFileSync(at(name), text, { mode });
};
const program = (name: string, text: string) => write(name, `#!/bin/bash\n${text}\n`, 0o755);
const file = () => (fs.existsSync(at("root/opt/app/start")) ? fs.readFileSync(at("root/opt/app/start"), "utf8") : "gone");
const waiting = () => (fs.existsSync(at("root/state/system-pending")) ? fs.readdirSync(at("root/state/system-pending")) : []);
const bash = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync("bash", args, { encoding: "utf8" });
  assert.strictEqual(status, 0, `${stdout}${stderr}`);
};

const asRoot = (...args: string[]) => bash(at("programs/as-root"), ...args);
const keep = () => asRoot("keep");
/** What `watch` does first. */
const installAgain = () => bash("-c", `${fs.readFileSync(at("programs/as-root"), "utf8").split("\ncase $1 in")[0]}\ninstall_again`, at("programs/as-root"));
/** A new container has the image and /state, and nothing else. */
const start = () => {
  for (const name of fs.readdirSync(at("root"))) if (name !== "state") fs.rmSync(at("root", name), { recursive: true });
  for (const name of ["root", "srv", "usr/local", "opt", "run", "var/log"]) fs.mkdirSync(at("root", name), { recursive: true });
  write("root/etc/passwd", "");
  write("root/etc/group", "");
  write("root/etc/os-release", "ID=ubuntu\nVERSION_ID=26.04\n");
  write("root/var/lib/dpkg/info/base.list", "/etc/os-release\n");
  write("root/var/lib/apt/lists/archive.ubuntu.com_Packages", "");
  spawnSync("sleep", ["0.02"]);
  asRoot("start", `${process.getuid!()}`, `${process.getgid!()}`);
};
const network = (there: boolean) => (there ? fs.rmSync(at("offline"), { force: true }) : write("offline", ""));
const install = (name: string) => bash(at("bin/apt-get"), "install", "--", name);

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "start-"));
  fs.mkdirSync(at("root/state/cache"), { recursive: true });
  const text = fs
    .readFileSync("image/as-root.sh", "utf8")
    .replace(/^export PATH=\S+/m, `export PATH=${at("bin")}:${process.env.PATH}`)
    .replace("own_programs=/usr/local/lib/roamspace", `own_programs=${at("programs")}`)
    .replace("-C / ", `-C ${at("root")} `)
    .replace(/(?<![\w}*.])\/(?=(state|run|etc|var|sys|usr\/local)\b)/g, `${at("root")}/`);
  write("programs/as-root", text, 0o755);
  write("programs/packages", "base\n");
  write("image.json", '{"files":{},"modes":{}}');
  program("programs/changes", `CHANGES_ROOT=${at("root")} CHANGES_IMAGE=${at("image.json")} CHANGES_OWNER=${process.getuid!()} exec python3 ${path.resolve("image/changes.py")} "$@"`);
  const info = at("root/var/lib/dpkg/info");
  program("bin/dpkg-query", `[[ $* != *Provides* ]] || exit 0; cd ${info}; for one in *.list; do echo "\${one%.list}"; done`);
  program("bin/apt-mark", `[ ! -e ${at("unsaved")} ] || exit 1; exec dpkg-query`);
  program("bin/pgrep", "exit 1");
  program("bin/setsid", "");
  // Of the packages, only `vendor` can be had.
  program(
    "bin/apt-get",
    `[ ! -e ${at("offline")} ] || exit 1
[[ $* == *install* ]] || exit 0
all=$*; [ "\${all##*-- }" = vendor ] || exit 1
mkdir -p ${at("root/opt/app")}; echo "${THEIRS.trim()}" > ${at("root/opt/app/start")}
echo /opt/app/start > ${info}/vendor.list; echo "${createHash("md5").update(THEIRS).digest("hex")}  opt/app/start" > ${info}/vendor.md5sums`,
  );
  start();
  install("vendor");
  write("root/opt/app/start", "mine\n");
  keep();
});
afterEach(() => {
  fs.chmodSync(at("root/state"), 0o700);
  fs.rmSync(folder, { recursive: true, force: true });
});

it("has the package and the change in it after each start", () => {
  for (let time = 0; time < 3; time++) {
    start();
    installAgain();
    assert.strictEqual(file(), "mine\n");
    assert.deepStrictEqual(waiting(), []);
    keep();
  }
});

it("still has the change after a start that was cut off, and many without a network", () => {
  start();
  // apt wrote over it, a save had that, and then came the stop.
  install("vendor");
  keep();
  network(false);
  for (let time = 0; time < 7; time++) {
    start();
    installAgain();
    write("root/opt/own", `${time}`);
    keep();
    assert.strictEqual(file(), "gone");
    assert.strictEqual(waiting().length, 1);
  }
  network(true);
  start();
  installAgain();
  assert.strictEqual(file(), "mine\n");
  assert.deepStrictEqual(waiting(), []);
});

it("does not bring back what someone undid, also if another package can never be installed again", () => {
  write("root/state/packages", "by-hand\nvendor\n");
  write("root/opt/own", "an agent's own");
  keep();
  write("root/state/packages", "by-hand\nvendor\n");
  start();
  // Removed while the packages come back.
  fs.rmSync(at("root/opt/own"));
  installAgain();
  assert.strictEqual(file(), "mine\n");
  assert.deepStrictEqual(waiting(), []);
  write("root/opt/app/start", THEIRS);
  keep();
  start();
  installAgain();
  assert.strictEqual(file(), THEIRS);
});

it("still has the change after a stop right after it was put back", () => {
  for (const saved of [true, false]) {
    write("root/state/packages", "by-hand\nvendor\n");
    write("root/opt/own", "an agent's own");
    start();
    // A save while apt is busy, and a file of an agent that is removed meanwhile.
    install("vendor");
    keep();
    fs.rmSync(at("root/opt/own"), { force: true });
    if (!saved) write("unsaved", "");
    installAgain();
    assert.strictEqual(file(), "mine\n");
    fs.rmSync(at("unsaved"), { force: true });
    start();
    installAgain();
    assert.strictEqual(file(), "mine\n");
  }
});

it("goes on without room for anything in /state, and loses nothing when there is room again", () => {
  for (const early of [true, false]) {
    fs.chmodSync(at("root/state"), 0o500);
    start();
    assert.strictEqual(fs.readFileSync(at("root/run/roamspace/missing"), "utf8"), "vendor\n");
    assert.strictEqual(file(), "mine\n");
    install("vendor");
    // There is room before the packages are back, or only later.
    if (early) {
      fs.chmodSync(at("root/state"), 0o700);
      keep();
    } else {
      installAgain();
      assert.strictEqual(file(), "mine\n");
      fs.chmodSync(at("root/state"), 0o700);
      keep();
    }
    start();
    installAgain();
    assert.strictEqual(file(), "mine\n");
    assert.deepStrictEqual(waiting(), []);
  }
});
