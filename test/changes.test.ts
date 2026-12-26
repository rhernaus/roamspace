/** image/changes.py, on a folder that stands in for the system. test/workspace.test.ts has it in a real workspace. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, beforeEach, it } from "@effect/vitest";

let folder = "";
const at = (...names: string[]) => path.join(folder, ...names);
const write = (name: string, text: string) => {
  fs.mkdirSync(path.dirname(at("root", name)), { recursive: true });
  fs.writeFileSync(at("root", name), text);
};
const read = (name: string) => fs.readFileSync(at("root", name), "utf8");
const run = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync("python3", [path.resolve("image/changes.py"), ...args], {
    encoding: "utf8",
    env: { ...process.env, CHANGES_ROOT: at("root"), CHANGES_IMAGE: at("image.json"), CHANGES_OWNER: `${process.getuid!()}` },
  });
  assert.strictEqual(stderr, "");
  return { status, out: stdout };
};
const list = () => {
  const { status, out } = run("list", at("began"), at("state"), at("state.kept"));
  return { status, names: out.split("\0").filter(Boolean) };
};
const pack = (names: string[]) => {
  fs.writeFileSync(at("names"), names.map((name) => `${name}\0`).join(""));
  assert.strictEqual(spawnSync("tar", ["cSf", at("a.tar"), "-C", at("root"), "--no-recursion", "--null", "--verbatim-files-from", "-T", at("names")]).status, 0);
};

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "changes-"));
  write("etc/hosts", "this machine");
  write("etc/app.conf", "a setting");
  write("opt/t3-0.1.18/t3", "T3 Code 18");
  write("usr/local/bin/away", "away 16");
  write("usr/local/bin/just", "just");
  write("usr/local/go/test/one.go", "go");
  write("usr/share/packaged/data", "of a package");
  write("var/lib/dpkg/info/app.list", "/etc/app.conf\n/usr/local/bin/packaged\n");
  run("image");
  spawnSync("sleep", ["0.02"]);
  fs.writeFileSync(at("missing"), "");
  fs.writeFileSync(at("began"), "");
  spawnSync("sleep", ["0.02"]);
});
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

it("finds what an agent changed, and nothing else", () => {
  assert.deepStrictEqual(list(), { status: 0, names: [] });
  write("etc/hosts", "another machine");
  write("etc/app.conf", "changed");
  write("usr/local/bin/packaged", "a package brings it");
  write("usr/local/bin/away", "of an agent");
  write("opt/odd\\nname\n", "odd");
  // As after `chown -R`: its content is still that of the image.
  fs.chmodSync(at("root/usr/local/bin/just"), 0o755);
  const { names } = list();
  assert.includeMembers(names, ["etc/app.conf", "opt/odd\\nname\n"]);
  for (const name of ["etc/hosts", "usr/local/bin/packaged", "usr/local/bin/away", "usr/local/bin/just", "opt/t3-0.1.18/t3"])
    assert.notInclude(names, name);
  // The next time, only if something is different since.
  fs.renameSync(at("state"), at("state.kept"));
  assert.strictEqual(list().status, 3);
  write("etc/app.conf", "chanGed");
  assert.strictEqual(list().status, 0);
});

it("puts all of it back in a new image, also a link in place of a folder", () => {
  fs.rmSync(at("root/usr/local/go/test"), { recursive: true });
  fs.symlinkSync("/tmp", at("root/usr/local/go/test"));
  write("opt/mine/program", "mine");
  fs.chmodSync(at("root/opt/mine/program"), 0o751);
  // An archive of an older version can have what this one never keeps.
  pack([...list().names, "usr/local/bin/away", "opt/t3-0.1.18/t3"]);

  fs.rmSync(at("root/opt/mine"), { recursive: true });
  fs.rmSync(at("root/usr/local/go/test"));
  write("usr/local/go/test/one.go", "go");
  write("usr/local/bin/away", "away 17");
  assert.deepStrictEqual(run("restore", at("a.tar")), { status: 0, out: "" });
  assert.strictEqual(fs.readlinkSync(at("root/usr/local/go/test")), "/tmp");
  assert.strictEqual(read("opt/mine/program"), "mine");
  assert.strictEqual(fs.statSync(at("root/opt/mine/program")).mode & 0o777, 0o751);
  assert.strictEqual(read("usr/local/bin/away"), "away 17");
  // Once more, over itself.
  assert.strictEqual(run("restore", at("a.tar")).status, 0);
});

it("keeps what an agent changed in a file of a package, and puts it back over the package", () => {
  const theirs = "echo of the package\n";
  const md5 = createHash("md5").update(theirs).digest("hex");
  const install = () => {
    for (const name of ["start", "other", "later"]) write(`opt/app/${name}`, theirs);
    write("var/lib/dpkg/info/vendor.list", "/.\n/opt\n/opt/app\n/opt/app/start\n/opt/app/other\n/opt/app/later\n");
    write("var/lib/dpkg/info/vendor.md5sums", `${md5}  opt/app/start\n${md5}  opt/app/other\n${md5}  opt/app/later\n`);
  };
  install();
  assert.deepStrictEqual(list().names, []);
  write("opt/app/start", "echo mine\n");
  write("opt/app/later", "echo mine too\n");
  assert.deepStrictEqual(list().names, ["opt/app/later", "opt/app/start"]);
  pack(list().names);
  // The package comes back, and someone is faster with one of them.
  install();
  write("opt/app/later", "echo newer\n");
  run("packaged", at("a.tar"), at("missing"));
  assert.deepStrictEqual(["start", "other", "later"].map((name) => read(`opt/app/${name}`)), ["echo mine\n", theirs, "echo newer\n"]);
});

it("leaves the file of a package alone if the archive has only half of the change", () => {
  const theirs = "of the package\n";
  write("opt/app/start", theirs);
  write("var/lib/dpkg/info/vendor.list", "/opt/app/start\n");
  write("var/lib/dpkg/info/vendor.md5sums", `${createHash("md5").update(theirs).digest("hex")}  opt/app/start\n`);
  write("opt/app/start", "mine\n".repeat(10_000));
  pack(["opt/app/start"]);
  write("opt/app/start", theirs);
  fs.truncateSync(at("a.tar"), 17_000);
  run("packaged", at("a.tar"), at("missing"));
  assert.strictEqual(read("opt/app/start"), theirs);
  assert.deepStrictEqual(fs.readdirSync(at("root/opt/app")), ["start"]);
});

it("waits for a package that is not there yet, and for no others", () => {
  write("opt/app/start", "mine\n");
  write("opt/own", "an agent's own");
  pack(["opt/app/start", "opt/own"]);
  assert.strictEqual(run("packaged", at("a.tar"), at("missing")).status, 0);
  // Without a network: a save halfway did not have the file, so it is gone with its package.
  fs.rmSync(at("root/opt/app"), { recursive: true });
  fs.writeFileSync(at("missing"), "vendor\n");
  assert.strictEqual(run("packaged", at("a.tar"), at("missing")).status, 1);
  assert.isFalse(fs.existsSync(at("root/opt/app")));
});

it("goes on with the others if one of them has no place anymore", () => {
  const theirs = "of the package\n";
  const names = ["opt/app/gone/start", "opt/app/later"];
  for (const name of names) write(name, "mine\n");
  write("var/lib/dpkg/info/vendor.list", names.map((name) => `/${name}\n`).join(""));
  write("var/lib/dpkg/info/vendor.md5sums", names.map((name) => `${createHash("md5").update(theirs).digest("hex")}  ${name}\n`).join(""));
  pack(names);
  fs.rmSync(at("root/opt/app/gone"), { recursive: true });
  write("opt/app/gone", "a file now");
  write("opt/app/later", theirs);
  assert.strictEqual(run("packaged", at("a.tar"), at("missing")).status, 0);
  assert.strictEqual(read("opt/app/later"), "mine\n");
});

it("says that a change is still to do if there is no room for it", () => {
  const theirs = "of the package\n";
  write("var/lib/dpkg/info/vendor.list", "/opt/app/start\n");
  write("var/lib/dpkg/info/vendor.md5sums", `${createHash("md5").update(theirs).digest("hex")}  opt/app/start\n`);
  write("opt/app/start", "mine\n");
  pack(["opt/app/start"]);
  write("opt/app/start", theirs);
  fs.chmodSync(at("root/opt/app"), 0o500);
  assert.strictEqual(run("packaged", at("a.tar"), at("missing")).status, 1);
  assert.strictEqual(read("opt/app/start"), theirs);
  fs.chmodSync(at("root/opt/app"), 0o700);
  assert.strictEqual(run("packaged", at("a.tar"), at("missing")).status, 0);
  assert.strictEqual(read("opt/app/start"), "mine\n");
});

it("remembers whose files they are until their package is back, also after an early save and a move", () => {
  const me = os.userInfo().username;
  const named = (user: string) => spawnSync("tar", ["cf", at("a.tar"), "-C", at("root"), `--owner=${user}:4711`, `--group=${user}:4711`, "etc/app.conf"]);
  named("service-of-a-package");
  run("names", at("a.tar"), at("owners"));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(at("owners"), "utf8"))["etc/app.conf"].slice(0, 2), ["service-of-a-package", "service-of-a-package"]);
  // Without the user, tar only writes a number.
  spawnSync("tar", ["cf", at("a.tar"), "--numeric-owner", "-C", at("root"), "etc/app.conf"]);
  run("names", at("a.tar"), at("owners"));
  run("owners", at("owners"), at("began"));
  assert.include(fs.readFileSync(at("owners"), "utf8"), "service-of-a-package");
  // In another system, its settings are not put back, so nobody has to own them.
  named("service-of-a-package");
  run("names", at("a.tar"), at("others"), "other");
  assert.isFalse(fs.existsSync(at("others")));
  // Also what was waiting before.
  run("names", at("a.tar"), at("others"));
  assert.isTrue(fs.existsSync(at("others")));
  run("names", at("a.tar"), at("others"), "other");
  assert.isFalse(fs.existsSync(at("others")));
  // One that is there needs no reminder.
  named(me);
  run("names", at("a.tar"), at("owners"));
  assert.isFalse(fs.existsSync(at("owners")));
});

it("leaves out settings that are as their package made them", () => {
  const theirs = "newer defaults\n";
  write("etc/theirs.conf", theirs);
  write("etc/ssl/certs/ca-certificates.crt", "a list that is made again");
  fs.symlinkSync("/usr/share/ca-certificates/mozilla/One.crt", at("root/etc/ssl/certs/One.pem"));
  fs.symlinkSync("One.pem", at("root/etc/ssl/certs/0a1b2c3d.0"));
  write("var/lib/dpkg/status", `Package: app\nConffiles:\n /etc/theirs.conf ${createHash("md5").update(theirs).digest("hex")}\nDescription: x\n`);
  assert.deepStrictEqual(list().names.filter((name) => !name.endsWith("/certs") && name !== "etc" && name !== "etc/ssl"), []);
  // The same text, but not for everyone anymore.
  fs.chmodSync(at("root/etc/theirs.conf"), 0o600);
  assert.include(list().names, "etc/theirs.conf");
  fs.chmodSync(at("root/etc/theirs.conf"), 0o644);
  write("etc/theirs.conf", "mine\n");
  fs.symlinkSync("my-server.pem", at("root/etc/ssl/certs/99887766.0"));
  fs.symlinkSync("One.pem", at("root/etc/ssl/certs/app-ca.pem")); // someone's own name for a known one
  for (const name of ["my-server.pem", "123abcde.0"]) write(`etc/ssl/certs/${name}`, "nobody else has this one");
  assert.includeMembers(list().names, ["etc/theirs.conf", "etc/ssl/certs/my-server.pem", "etc/ssl/certs/123abcde.0", "etc/ssl/certs/99887766.0", "etc/ssl/certs/app-ca.pem"]);
  assert.notInclude(list().names, "etc/ssl/certs/0a1b2c3d.0");
  // A program that a package runs each day, and that someone turned off.
  write("etc/cron.daily/theirs", theirs);
  write("var/lib/dpkg/status", `Package: app\nConffiles:\n /etc/cron.daily/theirs ${createHash("md5").update(theirs).digest("hex")}\n`);
  fs.chmodSync(at("root/etc/cron.daily/theirs"), 0o755);
  assert.notInclude(list().names, "etc/cron.daily/theirs");
  fs.chmodSync(at("root/etc/cron.daily/theirs"), 0o644);
  assert.include(list().names, "etc/cron.daily/theirs");
});

it("keeps a folder in place of a file of the image", () => {
  fs.rmSync(at("root/usr/local/bin/just"));
  write("usr/local/bin/just/inside", "x");
  const { names } = list();
  assert.includeMembers(names, ["usr/local/bin/just", "usr/local/bin/just/inside"]);
  pack(names);
  fs.rmSync(at("root/usr/local/bin/just"), { recursive: true });
  write("usr/local/bin/just", "just");
  assert.deepStrictEqual(run("restore", at("a.tar")), { status: 0, out: "" });
  assert.strictEqual(read("usr/local/bin/just/inside"), "x");
});

it("says first which system it is of, so that an archive that is cut off still tells", () => {
  for (const name of ["etc/a.conf", "etc/roamspace-system", "opt/large"]) write(name, name === "opt/large" ? "x".repeat(50_000) : "ubuntu-26.04");
  const { names } = list();
  assert.strictEqual(names[0], "etc/roamspace-system");
  assert.includeMembers(names, ["etc/a.conf", "opt/large"]);
  pack(names);
  fs.truncateSync(at("a.tar"), 3000);
  const { stdout } = spawnSync("tar", ["--occurrence=1", "-xOf", at("a.tar"), "etc/roamspace-system"], { encoding: "utf8" });
  assert.strictEqual(stdout, "ubuntu-26.04");
});

it("leaves the settings of another system alone, and puts back the rest", () => {
  for (const name of ["etc/apt/sources.list.d/theirs.list", "etc/app.conf", "opt/mine", "root/notes"]) write(name, "from Debian");
  pack(list().names);
  for (const name of ["opt/mine", "root/notes"]) fs.rmSync(at("root", name));
  fs.rmSync(at("root/etc/apt"), { recursive: true });
  write("etc/app.conf", "of Ubuntu");
  assert.deepStrictEqual(run("restore", at("a.tar"), "other"), { status: 0, out: "" });
  assert.deepStrictEqual(["opt/mine", "root/notes", "etc/app.conf"].map(read), ["from Debian", "from Debian", "of Ubuntu"]);
  assert.isFalse(fs.existsSync(at("root/etc/apt")));
});

it("notices an archive with a damaged part, or without its end", () => {
  for (const name of ["etc/one", "etc/two"]) write(name, name);
  pack(["etc/one", "etc/two"]);
  const good = fs.readFileSync(at("a.tar"));
  const damaged = Buffer.from(good);
  damaged.fill(0x41, 1024, 1536); // the header of the second file
  for (const [bytes, says] of [[damaged, "damaged"], [good.subarray(0, 2048), "end is missing"], [good.subarray(0, 1100), "cut off"]] as const) {
    fs.writeFileSync(at("a.tar"), bytes);
    const { status, out } = run("restore", at("a.tar"));
    assert.strictEqual(status, 1, says);
    assert.strictEqual(read("etc/one"), "etc/one");
  }
  fs.writeFileSync(at("a.tar"), good);
  assert.strictEqual(run("restore", at("a.tar")).status, 0);
});

it("puts back what it can from an archive that is cut off, and says so", () => {
  write("etc/one", "1");
  write("opt/two", "2".repeat(50_000));
  pack(["etc/one", "opt/two"]);
  fs.truncateSync(at("a.tar"), 20_000);
  for (const name of ["etc/one", "opt/two"]) fs.rmSync(at("root", name));
  const { status, out } = run("restore", at("a.tar"));
  assert.strictEqual(status, 1);
  assert.include(out, "Not put back");
  assert.strictEqual(read("etc/one"), "1");
  assert.isFalse(fs.existsSync(at("root/opt/two")), "no half files");
});
