/**
 * What a workspace does with its own software: which updates install themselves, what an agent hears about the others, and
 * what it hears about a command that is not there. With lists of packages that only pretend, and nothing is installed.
 */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, beforeEach, it } from "@effect/vitest";

import * as T3 from "../src/t3.ts";

/** Apt itself decides here, so only where it is. */
const HAS_APT = spawnSync("sh", ["-c", "command -v apt-get dpkg jq"]).status === 0;
let home = "";
const at = (...names: string[]) => path.join(home, ...names);
const write = (file: string, text: string, mode = 0o644) => {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  fs.writeFileSync(at(file), text, { mode });
};
const program = (name: string, text: string) => write(`bin/${name}`, `#!/bin/bash\n${text}\n`, 0o755);
/** One of the image's scripts, with this folder in place of the workspace's. */
const scriptOf = (file: string, more = "") => {
  const text = fs
    .readFileSync(`image/${file}`, "utf8")
    // First of all: upkeep.sh deletes in these two.
    .replaceAll("/tmp/cache", `${home}/tmp/cache`)
    .replace("local tmp=/tmp ", `local tmp=${home}/tmp `)
    .replace(/(?<![\w/])\/state\//gu, `${home}/state/`)
    .replaceAll("/dev/dri/", `${home}/dri/`)
    .replaceAll("/dev/nvidiactl", `${home}/nvidiactl`)
    .replaceAll("/etc/apt/", `${home}/etc/`)
    .replaceAll("/var/lib/", `${home}/var/lib/`)
    .replaceAll("/usr/local/bin/", `${home}/image/`)
    .replaceAll("/usr/share/", `${home}/share/`)
    .replaceAll("/etc/init.d", `${home}/init`)
    .replaceAll("/opt/google", `${home}/google`)
    .replaceAll("/opt/roamspace/lib", `${home}/lib`)
    .replaceAll("/sys/fs/cgroup/", `${home}/cgroup/`)
    .replaceAll("/sys/block/", `${home}/block/`)
    .replaceAll("/run/", `${home}/run/`);
  // Never in the real one.
  if (file === "upkeep.sh") assert.notMatch(text.replace(/^\s*#.*$/gmu, ""), /(?<![\w-])(?<!disk for )\/tmp(?!\/system-)/u);
  return more === "" ? text : `${text.slice(0, text.indexOf('\nmkdir -p "$here"'))}\nmkdir -p "$here"; ${more}`;
};
// Bash takes the socket of Node for an SSH session. In a workspace, it then gets the real settings, unless this is there.
const settings = () => ({ CLAUDE_CONFIG_DIR: at("claude"), HOME: at("state/home"), PATH: `${at("bin")}:${at("image")}:${process.env.PATH}`, APT_CONFIG: at("apt.conf") });
const run = (file: string, more = "", args: string[] = [], input = "") => {
  const { stdout, stderr, status } = spawnSync("bash", ["-c", scriptOf(file, more), file, ...args], { env: settings(), encoding: "utf8", input });
  return { out: stdout.trim(), errors: stderr.trim(), status };
};

const pack = (name: string, version: string, more = "") =>
  `Package: ${name}\nVersion: ${version}\nArchitecture: amd64\nMaintainer: x\nDescription: x\n${more}`;
const installed = (name: string, more = "") => pack(name, "1.0", `Status: install ok installed\n${more}`);
const listed = (packages: string[]) => packages.map((one) => `${one}Filename: ./x.deb\nSize: 1\nSHA256: ${"0".repeat(64)}\n`).join("\n");
/** What `apt-get update` would have fetched. */
const source = (host: string, folder: string, origin: string, suite: string, packages: string[]) => {
  const list = `var/lib/apt/lists/${host}_${folder.replaceAll("/", "_")}_dists_${suite}`;
  write(`${list}_InRelease`, `Origin: ${origin}\nLabel: ${origin}\nSuite: ${suite}\nCodename: resolute\nArchitectures: amd64\n${suite.endsWith("backports") ? "NotAutomatic: yes\nButAutomaticUpgrades: yes\n" : ""}Components: main\nDate: Sat, 26 Dec 2026 00:00:00 UTC\n`);
  write(`${list}_main_binary-amd64_Packages`, listed(packages));
  fs.appendFileSync(at("sources.list"), `deb [trusted=yes arch=amd64] http://${host}/${folder} ${suite} main\n`);
};
const here = "state/home/.local/state/roamspace";

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "system-"));
  for (const one of ["etc", "var/lib/apt/lists/partial", "cache/archives/partial", "state/home", "image"]) fs.mkdirSync(at(one), { recursive: true });
  // Each package is from the image, where it was the newest one then.
  const old = ["libfixed", "libold", "plain", "tool", "local", "web", "google-chrome-stable"].map((name) => installed(name));
  write("var/lib/dpkg/status", [...old, installed("needy", "Depends: libold\n")].join("\n"));
  const fixed = [pack("libfixed", "1.1", "Depends: libnew\n"), pack("needy", "1.1", "Depends: libold (>= 1.1)\n"), pack("web", "1.1")];
  source("security.ubuntu.com", "ubuntu", "Ubuntu", "resolute-security", fixed);
  source("archive.ubuntu.com", "ubuntu", "Ubuntu", "resolute-updates", [pack("libfixed", "1.2", "Depends: libnew\n"), pack("plain", "1.1"), pack("libnew", "1.0"), pack("libold", "1.1")]);
  source("archive.ubuntu.com", "ubuntu", "Ubuntu", "resolute-backports", [pack("libnew", "7.0"), pack("libold", "7.0")]);
  source("dl.google.com", "linux", "Google LLC", "stable", [pack("google-chrome-stable", "2.0")]);
  source("example.org", "deb", "Someone", "main", [pack("tool", "3.0"), pack("web", "3.0")]);
  // A folder as a source, which says nothing about where it is from.
  const folder = listed([pack("local", "4.0")]);
  write("repo/Packages", folder);
  write(`var/lib/apt/lists/${at("repo").replaceAll("/", "_")}_._Packages`, folder);
  fs.appendFileSync(at("sources.list"), `deb [trusted=yes arch=amd64] file:${at("repo")} ./\n`);
  write("apt.conf", `APT::Architecture "amd64"; APT::Architectures "amd64"; APT::Get::Simulate "true"; Debug::NoLocking "true";
Dir::Etc "${home}/etc"; Dir::Etc::sourcelist "${home}/sources.list"; Dir::State "${home}/var/lib/apt"; Dir::State::status "${home}/var/lib/dpkg/status"; Dir::Cache "${home}/cache"; Dir::Log "${home}/cache";\n`);
  program("sudo", '[ "$1" != -n ] || shift; exec "$@"');
  // It writes down what it is asked. The real one answers, and what that would install counts as installed.
  write("bin/install.mjs", `import fs from "node:fs";
const [lists, file] = ["${home}/var/lib/apt/lists", "${home}/var/lib/dpkg/status"];
const known = fs.readdirSync(lists).filter((one) => one.endsWith("_Packages")).flatMap((one) => fs.readFileSync(lists + "/" + one, "utf8").split("\\n\\n"));
let all = fs.readFileSync(file, "utf8").split(/\\n\\n+/u);
const out = fs.readFileSync(0, "utf8");
for (const [, name, version] of out.matchAll(/^Inst ([^\\s:]+)\\S* .*?\\((\\S+)/gmu)) {
  const entry = known.find((one) => one.startsWith("Package: " + name + "\\nVersion: " + version + "\\n"));
  all = [...all.filter((one) => !one.startsWith("Package: " + name + "\\n")), entry.trim() + "\\nStatus: install ok installed"];
}
fs.writeFileSync(file, all.map((one) => one.trim() + "\\n").join("\\n"));
process.stdout.write(out);`);
  program("apt-get", `echo "$*" >> "${home}/asked"; for word; do [ "$word" != update ] || { cat "${home}/update" 2> /dev/null; exit 0; }; done
case " $* " in *" -s "*) exec /usr/bin/apt-get "$@" ;; esac
[ ! -e "${home}/hangs" ] || exec sleep 60
[[ " $* " != *" $(cat "${home}/broken" 2> /dev/null || echo none) "* ]] || { echo "E: it does not work" >&2; exit 100; }
[ ! -e "${home}/interrupted" ] || { echo "E: dpkg was interrupted" >&2; exit 100; }
/usr/bin/apt-get "$@" > "${home}/out"; code=$?; [ $code != 0 ] || { grep "set to manually" "${home}/out" >> "${home}/marked"; "${process.execPath}" "${home}/bin/install.mjs" < "${home}/out"; }; exit $code`);
  program("apt-mark", `echo "$*" >> "${home}/asked"; case $1 in showhold) cat "${home}/held" 2> /dev/null ;; showmanual) exec /usr/bin/apt-mark "$@" ;; esac; true`);
  program("dpkg", `echo "dpkg $*" >> "${home}/asked"; [[ \${LC_ALL:-} = C* ]] || exit 3; if [ -e "${home}/locked" ]; then cat "${home}/locked" >&2; rm "${home}/locked"; exit 2; fi; rm -f "${home}/interrupted"`);
  program("curl", `exit "$(cat "${home}/offline" 2> /dev/null || echo 0)"`);
  program("mise", "exit 1");
});
// A program that a test just ended can still write its last file there.
afterEach(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 50, retryDelay: 20 }));

/** What the service wrote about the last save, and how many GB are free. */
const health = (save: string | undefined, free: number) => {
  write("lib/health", scriptOf("health.sh"), 0o755);
  if (save !== undefined) write("run/away/out/save", save);
  write("free", `${free}`);
  program("df", `printf ' Avail\\n  %sG\\n' "$(cat "${home}/free")"`);
};
/** What a session hears when it starts. Not what this test itself runs in counts, but what it says here. */
const newsFor = (env: Record<string, string> = {}, more: object = {}) =>
  spawnSync("bash", ["-c", scriptOf("news.sh")], {
    env: { ...settings(), ...env },
    encoding: "utf8",
    input: JSON.stringify({ session_id: "00000000-0000-4000-8000-000000000001", source: "startup", ...more }),
  }).stdout.trim();
const minutesAgo = (minutes: number) => Math.floor(Date.now() / 1000) - minutes * 60;

/** One round, and which packages it brought. */
const round = () => {
  fs.rmSync(at(here, "updated"), { force: true });
  const { out } = run("upkeep.sh", "try system 'the system'");
  return [...out.matchAll(/^Inst (\S+) .*?\((\S+)/gmu)].map(([, name, version]) => `${name} ${version}`).sort();
};
const isDone = () => fs.existsSync(at(here, "updated")) && !fs.existsSync(at(here, "failed-system"));

it.skipIf(!HAS_APT)("installs security fixes and Google Chrome by itself each day, and no other update", () => {
  // A fix can need a new package, or a newer version of one that is there. Not from Ubuntu's backports, and the web server
  // stays with the other source that its newest version is from.
  assert.deepStrictEqual(round(), ["google-chrome-stable 2.0", "libfixed 1.2", "libnew 1.0", "libold 1.1", "needy 1.1"]);
  assert.isTrue(isDone());
  // Once a day.
  const asked = fs.readFileSync(at("asked"), "utf8");
  run("upkeep.sh", "try system 'the system'");
  assert.strictEqual(fs.readFileSync(at("asked"), "utf8"), asked);
  // Another source can be gone for good.
  write("update", "Err:3 https://example.org/deb main Release\nE: The repository 'https://example.org/deb main Release' no longer has a Release file.\n");
  round();
  assert.isTrue(isDone());
  // Offline, it tries again in an hour, and the doctor hears since when.
  write("update", "W: Failed to fetch http://security.ubuntu.com/ubuntu/dists/resolute-security/InRelease  Temporary failure resolving\n");
  round();
  assert.strictEqual(fs.readFileSync(at(here, "failed-system"), "utf8"), "the system\n");
  assert.isFalse(fs.existsSync(at(here, "updated")));
});

it.skipIf(!HAS_APT)("leaves what the user holds or pins", () => {
  write("held", "libfixed\n");
  write("etc/preferences.d/mine", "Package: google-chrome-stable\nPin: version 1.0\nPin-Priority: 1001\n");
  assert.deepStrictEqual(round(), ["libold 1.1", "needy 1.1"]);
  assert.isTrue(isDone());
});

it.skipIf(!HAS_APT)("does not count a round in which something failed, and does the rest of it", () => {
  // Apt thinks that it can come, and then it does not.
  write("broken", "libfixed");
  assert.deepStrictEqual(round(), ["google-chrome-stable 2.0", "libold 1.1", "needy 1.1"]);
  assert.isFalse(isDone());
  fs.rmSync(at("broken"));
  // An error that only looks like the one of a lock.
  write("locked", "dpkg: error: the clock is blocked\n");
  fs.rmSync(at("asked"));
  assert.deepStrictEqual(round(), ["libfixed 1.2", "libnew 1.0"]);
  assert.isFalse(isDone());
  assert.strictEqual(fs.readFileSync(at("asked"), "utf8").match(/^dpkg /gmu)?.length, 1);
  // Without an answer from apt, nobody knows whether something waits.
  program("apt", "exit 100");
  round();
  assert.isFalse(isDone());
  fs.rmSync(at("bin/apt"));
  round();
  assert.isTrue(isDone());
});

it.skipIf(!HAS_APT)("does not mark a package as chosen by someone, or `away` would install it on every other machine", () => {
  // The fix of needy brings the one of zlib along. Then it asks for zlib, which is new already, and apt would mark that.
  fs.appendFileSync(at("var/lib/dpkg/status"), `\n${installed("zlib")}`);
  write("var/lib/apt/extended_states", "Package: zlib\nArchitecture: amd64\nAuto-Installed: 1\n");
  const list = at("var/lib/apt/lists/security.ubuntu.com_ubuntu_dists_resolute-security_main_binary-amd64_Packages");
  fs.writeFileSync(list, `${fs.readFileSync(list, "utf8").replace("Depends: libold (>= 1.1)", "Depends: zlib (>= 1.1)")}\n${listed([pack("zlib", "1.1")])}`);
  // So that it takes them one by one.
  write("broken", "libfixed");
  assert.deepStrictEqual(round(), ["google-chrome-stable 2.0", "needy 1.1", "zlib 1.1"]);
  assert.match(fs.readFileSync(at("asked"), "utf8"), / install -- zlib$/mu);
  assert.strictEqual(fs.readFileSync(at("marked"), "utf8"), "");
});

it.skipIf(!HAS_APT)("has one limit for a whole round", () => {
  write("hangs", "");
  // The hour is almost over when it begins to install. Not earlier: what comes before that takes long on a busy machine.
  const almost = `eval "$(declare -f root | sed '1s/root/as_root/')"
root() { if [[ "$*" = *" install "* && -z \${begun:-} ]]; then begun=1 end=$((SECONDS + 3)); fi; as_root "$@"; }`;
  run("upkeep.sh", `${almost}; try system 'the system'`);
  assert.isFalse(isDone());
  // Not once more for each package.
  assert.strictEqual(fs.readFileSync(at("asked"), "utf8").split("\n").filter((one) => / install /u.test(one) && !one.includes(" -s ")).length, 1);
});

it.skipIf(!HAS_APT)("leaves Chrome while it runs", async () => {
  // Not a copy of `sleep`, see upkeep.test.ts.
  fs.mkdirSync(at("google/chrome"), { recursive: true });
  fs.copyFileSync("/bin/bash", at("google/chrome/chrome"));
  fs.chmodSync(at("google/chrome/chrome"), 0o755);
  const chrome = spawn(at("google/chrome/chrome"), ["-c", "echo here; read -r"], { stdio: ["pipe", "pipe", "ignore"] });
  const ended = new Promise((resolve) => chrome.once("exit", resolve));
  await new Promise((resolve) => chrome.stdout.once("data", resolve));
  assert.notInclude(round().join(), "chrome");
  assert.isTrue(isDone());
  chrome.stdin.end();
  await ended;
  assert.deepStrictEqual(round(), ["google-chrome-stable 2.0"]);
});

it.skipIf(!HAS_APT)("first ends what a stop left halfway, also if another one still has the lock", () => {
  write("interrupted", "");
  // Of a program that dpkg knows, it gives the name instead of "another process".
  write("locked", "dpkg: error: dpkg frontend lock was locked by /usr/bin/python3.14 process with pid 1\n");
  assert.include(round(), "libfixed 1.2");
  assert.isTrue(isDone());
  assert.match(fs.readFileSync(at("asked"), "utf8"), /^dpkg --force-confold --configure -a\ndpkg --force-confold --configure -a\n/u);
});

it.skipIf(!HAS_APT)("tells an agent about the other updates, at most once a day, with how to install them", () => {
  for (const [name, text] of [["gh", "gh version 2.1.0 (2026)"], ["glab", "glab 1.9.0 (1a2)"], ["uv", "uv 0.1.2"], ["node", "v24.1.0"], ["just", "just 1.0.0"]] as const) write(`image/${name}`, `#!/bin/bash\necho "${text}"\n`, 0o755);
  // From an older image. It has no --version.
  write("image/go", '#!/bin/bash\n[ "$1" = version ] && echo "go version go1.27.5 linux/amd64"\n', 0o755);
  // Someone has this one from mise already.
  program("glab", "echo glab 1.9.0");
  program("mise", `case "$*" in "latest gh") echo 2.10.0 ;; "latest glab" | "latest go") echo 1.28.0 ;; "latest uv") echo 0.1.2 ;; "latest node@24") echo 24.2.0 ;; "latest node") echo 26.0.0 ;; "version --json") echo '{"latest":"2026.12.20"}' ;; version) echo "2026.12.15 linux" ;; *outdated*) echo '{"jq":{"name":"jq"}}' ;; *) exit 1 ;; esac`);
  write("var/lib/roamspace/packages", "libfixed\nlibold\nlocal\nweb\ngoogle-chrome-stable\n");
  write("var/lib/apt/extended_states", "Package: needy\nArchitecture: amd64\nAuto-Installed: 1\n");
  run("upkeep.sh", "waiting");
  const news = () => run("news.sh", "", [], '{"session_id":"00000000-0000-4000-8000-000000000001","source":"startup"}').out;
  // The doctor shows all. The security fix too: this workspace did not install it yet.
  health(undefined, 50);
  assert.include(run("doctor.sh").out, "Updates wait: 8 packages (`apt-get upgrade -y --with-new-pkgs`), gh, node and go (`mise use -g gh@latest node@24 go@latest`), mise itself (`sudo HOME=/root XDG_CACHE_HOME=/root/.cache MISE_DATA_DIR=/root/.local/share/mise mise self-update -y --no-plugins`), 1 tool of mise (`mise -C ~ upgrade`)");
  const text = news();
  // Only what someone chose, and Node. The rest came with the image, or along with another package.
  assert.include(text, "in this workspace: 2 packages (`apt-get install -y --only-upgrade plain tool`), node (`mise use -g node@24`), 1 tool of mise (`mise -C ~ upgrade`). Only");
  assert.include(text, "tell the user");
  assert.notInclude(text, "\n");
  assert.strictEqual(news(), "");

  const told = at("state/home/.config/roamspace/told-updates");
  const yesterday = new Date(Date.now() - 25 * 3_600_000);
  fs.utimesSync(told, yesterday, yesterday);
  // Someone installed something since, so this is not known anymore.
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(at("var/lib/dpkg/status"), later, later);
  assert.strictEqual(news(), "");
  fs.utimesSync(at("var/lib/dpkg/status"), yesterday, yesterday);
  write("state/no-updates", "");
  assert.strictEqual(news(), "");
  fs.rmSync(at("state/no-updates"));
  assert.include(news(), "2 packages");

  // Nothing that someone chose waits.
  write("var/lib/roamspace/packages", "libfixed\nlibold\nlocal\nweb\ngoogle-chrome-stable\nplain\ntool\n");
  program("mise", 'case "$*" in "latest gh") echo 2.10.0 ;; *outdated*) echo "{}" ;; *) exit 1 ;; esac');
  run("upkeep.sh", "waiting");
  fs.rmSync(told);
  assert.strictEqual(news(), "");
  assert.include(run("doctor.sh").out, "Updates wait: 8 packages (`apt-get upgrade -y --with-new-pkgs`), gh (`mise use -g gh@latest`)");
});

it("looks what waits in each round, downloads no browser for tests, and a mise that hangs does not stop the rest", () => {
  program("npm", "exit 1");
  program("npx", `echo "$*" >> "${home}/npx"`);
  program("mise", "sleep 100");
  write("fast.sh", scriptOf("upkeep.sh").replace("timeout -k 1 20", "timeout -k 1 0.2"), 0o755);
  const { status } = spawnSync("bash", [at("fast.sh")], { env: settings(), input: "", timeout: 100_000 });
  assert.strictEqual(status, 0);
  assert.isTrue(fs.existsSync(at(here, "looked")));
  assert.isTrue(fs.existsSync(at(here, "waiting")));
  assert.isFalse(fs.existsSync(at("npx")));
});

it("tells one agent of those that start at the same moment, and nothing if the user wants no updates", async () => {
  write("var/lib/dpkg/status", "");
  write(`${here}/waiting-chosen`, "3 packages");
  write(`${here}/newest`, "99.0.0");
  write("run/away/out/version", "0.18.1");
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(at(here, "waiting-chosen"), later, later);
  const news = () =>
    new Promise<string>((resolve) => {
      const child = spawn("bash", ["-c", scriptOf("news.sh")], { env: settings(), stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (data) => (out += data));
      child.on("close", () => resolve(out));
    });
  write("state/system-note", "Something is gone.");
  // Without a lock, all of them look before the first one has marked what it says.
  for (const name of ["touch", "rm"]) program(name, `[[ $* != *state/* ]] || sleep 0.5; exec /usr/bin/${name} "$@"`);
  const all = (await Promise.all(Array.from({ length: 10 }, news))).join("");
  assert.deepStrictEqual([/3 packages/gu, /roamspace 99\.0\.0 is out/gu, /Something is gone/gu].map((one) => all.match(one)?.length), [1, 1, 1]);
  fs.rmSync(at("state/home/.config/roamspace"), { recursive: true });
  write("state/no-updates", "");
  write("state/system-note", "Something is gone.");
  assert.strictEqual(await news(), "About this workspace: Something is gone. Tell the user, and put back what your work needs.\n");
});

it("tells the agents of a workspace from before 0.18.0 which software its new system does not have", () => {
  const start = () => {
    const text = scriptOf("as-root.sh");
    return spawnSync("bash", ["-c", `${text.slice(0, text.indexOf("\n# A systemd of the user's own"))}\nexport PATH="${at("bin")}:$PATH"; install_once`], { env: settings(), encoding: "utf8" });
  };
  program("runuser", "true");
  program("apt-cache", `printf '%s\\n' cowsay old git`);
  program("apt-get", `[[ $* = *update* ]] || echo "$*" >> "${home}/asked"
[ -e "${home}/online" ] || exit 100
case "$*" in *" -s "*old* | *old*) exit 100 ;; *" -s "*) exit 0 ;; *cowsay*) [ ! -e "${home}/interrupted" ] && [ ! -e "${home}/full" ] ;; esac`);
  const note = () => fs.readFileSync(at("state/system-note"), "utf8");
  write("state/system-note", "Something else.\n");
  // Apt would take the third for "remove git".
  write("state/.packages-before-0.18.0", "cowsay\nold\ngit-\n");
  // Without a network, or if the disk is full just then, the next start does it again.
  start();
  write("online", "");
  write("full", "");
  start();
  assert.strictEqual(note(), "Something else.\n");
  fs.rmSync(at("full"));
  // And first ends what a stop left halfway.
  write("interrupted", "");
  for (const _ of [1, 2]) start();
  assert.match(note(), /^Something else\.\nIt has a new system, .*Gone are Go, .*`apt-get install -y <package>`.* before: git- old\.\n$/u);
  // It is in the image.
  assert.notInclude(note(), "cloudflared");
  const asked = fs.readFileSync(at("asked"), "utf8").split("\n").filter((one) => one.includes(" install "));
  assert.isTrue(asked.every((one) => one.includes(" --no-remove ") && !one.includes("git-")), asked.join("\n"));
  // Also if nobody had installed something.
  fs.rmSync(at("state/system-note"));
  write("state/.packages-before-0.18.0", "");
  start();
  assert.match(note(), /Gone are Go, .*hyperfine\.\n$/u);
});

it("says how to get a command that is not there, and installs nothing", () => {
  write("lib/commands", "dot graphviz\ncargo cargo\ncargo rustup\ngofmt golang-go\nact artemis\npsql postgresql-client-common\npg_dump postgresql-client-common\npg_createcluster postgresql-common\ngsutil gsutil\n");
  write("lib/descriptions", "artemis\tgenome browser\nrustup\tthe installer of Rust\n");
  program("mise", `[ "$1 $2" = "registry --" ] || { touch "${home}/installed"; exit; }; case $3 in go | rust | kubectl | act | gcloud) ;; *) exit 1 ;; esac`);
  const missing = (name: string) => {
    const { errors, out, status } = run("missing.sh", "", [name, "--version"]);
    assert.deepStrictEqual([out, status, errors.split("\n")[0]], ["", 127, `${name}: command not found`]);
    return errors.split("\n").slice(1).join("\n");
  };
  for (const [name, hint] of [
    ["dot", "Install it with: apt-get install -y graphviz"],
    ["kubectl", "Install it with: mise use -g kubectl"],
    ["act", "Install it with: apt-get install -y artemis (genome browser), or: mise use -g act"],
    ["cargo", "It is in these packages: cargo, rustup (the installer of Rust). Install one with: apt-get install -y <package>, or: mise use -g rust"],
    ["gofmt", "Install it with: apt-get install -y golang-go, or: mise use -g go"],
    ["rustfmt", "Install it with: mise use -g rust"],
    ["psql", "Install it with: apt-get install -y postgresql-client"],
    ["pg_dump", "Install it with: apt-get install -y postgresql-client"],
    ["pg_createcluster", "Install it with: apt-get install -y postgresql"],
    ["pg_ctl", "Install it with: apt-get install -y postgresql. Then it is in /usr/lib/postgresql/18/bin"],
    ["postgres", "Install it with: apt-get install -y postgresql. Then it is in /usr/lib/postgresql/18/bin"],
    ["initdb", "Install it with: apt-get install -y postgresql. Then it is in /usr/lib/postgresql/18/bin"],
    ["gsutil", "Install it with: mise use -g gcloud"],
  ] as const)
    assert.strictEqual(missing(name), hint);
  assert.include(missing("nosuchcommand"), "Neither Ubuntu nor mise has a command with this name");
  assert.include(missing("--help"), "Neither Ubuntu nor mise has a command with this name");
  assert.isFalse(fs.existsSync(at("installed")));
});

it("tells each session what is wrong with the saves and the disk, for as long as it is, and the doctor says the same", () => {
  // As if nobody told the user yet.
  const news = () => {
    fs.rmSync(at("state/home/.config/roamspace"), { recursive: true, force: true });
    return newsFor();
  };
  const doctor = () => run("doctor.sh").out;
  // Not known yet, such as just after a restart.
  health(undefined, 50);
  assert.strictEqual(news(), "");
  assert.include(doctor(), "-     When it was last saved is not known yet");
  assert.match(doctor(), /See \/opt\/roamspace\/docs\/known-problems\.md in the workspace$/u);
  health(`${minutesAgo(4)}\n\n`, 50);
  assert.strictEqual(news(), "");
  assert.match(doctor(), /^ok {4}the last save: work until 4 minutes ago\nok {4}disk for \/: 50 GB free\nok {4}disk for \/tmp: 50 GB free$/mu);

  // Also if the user wants no updates.
  write("state/no-updates", "");
  health(`${minutesAgo(4)}\nThe storage cannot be reached. Work continues, but nothing is saved.\n`, 50);
  for (const _ of [1, 2]) assert.match(news(), /^Something is wrong with this workspace\. the last save: work until 4 minutes ago\. The storage cannot be reached\. .*`roamspace doctor`.* tell the user in one line, with what to do\.$/u);
  assert.match(doctor(), /^WARN {2}the last save: work until 4 minutes ago\n {6}The storage cannot be reached\./mu);
  health("0\nThe storage cannot be reached.\n", 50);
  assert.include(news(), "not since the service started. The storage cannot be reached.");
  // The service does not run anymore, or an upload takes long.
  health(`${minutesAgo(35)}\n\n`, 50);
  assert.notInclude(news(), "No newer save", "nobody worked meanwhile");
  health(`${minutesAgo(46)}\n\n`, 50);
  assert.match(news(), /work until 46 minutes ago\. No newer save is done yet.*`roamspace list`/u);
  health(`${minutesAgo(4)}\n\n`, 9);
  assert.match(news(), /disk for \/: 9 GB free\. .*du -xhd2 \/ .*\n.*disk for \/tmp: 9 GB free/u);
  assert.include(doctor(), "WARN  disk for /tmp: 9 GB free");
  health(`${minutesAgo(4)}\n\n`, 1);
  assert.include(doctor(), "FAIL  disk for /: 1 GB free");
  assert.strictEqual(run("doctor.sh").status, 1);
  // The copy of the storage, which another machine can make.
  health(`${minutesAgo(4)}\n\n`, 50);
  write("run/away/out/copy", "Second copy: 5 days old. home-pc: /mnt/disk is not there.\n");
  assert.match(news(), /^Something is wrong with this workspace\. .*Second copy: 5 days old\. home-pc: \/mnt\/disk is not there\. .*`roamspace status`.* tell the user in one line/u);
  assert.match(doctor(), /^WARN {2}the second copy of all saves\n {6}Second copy: 5 days old\./mu);
  write("run/away/out/copy", "\n");
  assert.strictEqual(news(), "");
});

it("asks one agent to tell the user what is wrong, and again after 4 hours, if it gets worse, or if it was well in between", () => {
  const saved = (minutes: number, problem = "The storage cannot be reached.") => `${minutesAgo(minutes)}\n${problem}\n`;
  const [asks, knows] = [/tell the user in one line, with what to do\.$/u, /The user knows this already\.$/u];
  const warned = at("state/home/.config/roamspace/warned");
  const later = (hours: number) => fs.writeFileSync(warned, fs.readFileSync(warned, "utf8").replace(/^\d+/gmu, (time) => `${Number(time) - hours * 3600}`));
  health(saved(4), 50);
  assert.match(newsFor(), asks);
  // Its numbers change, and it is still the same.
  health(saved(47), 50);
  assert.match(newsFor(), /work until 47 minutes ago\. The storage cannot be reached\. .*The user knows this already\.$/u);
  // Something else is wrong too.
  health(saved(47), 9);
  const [save, root, tmp] = newsFor().split("\n");
  assert.match(save!, knows);
  for (const one of [root!, tmp!]) assert.match(one, asks);
  health(saved(47), 1);
  for (const one of newsFor().split("\n").slice(1)) assert.match(one, asks);
  for (const one of newsFor().split("\n")) assert.match(one, knows);
  health(saved(47), 50);
  later(3);
  assert.match(newsFor(), knows);
  later(1);
  assert.match(newsFor(), asks);
  assert.match(newsFor(), knows);
  health(saved(4, ""), 50);
  assert.strictEqual(newsFor(), "");
  health(saved(4), 50);
  assert.match(newsFor(), asks);
});

it("keeps the news for a session that the user reads", () => {
  const codex = (name: string, from: string) => {
    write(name, `${JSON.stringify({ type: "session_meta", payload: { originator: "T3 Code", thread_source: from } })}\n{"type":"user","text":"\\"thread_source\\":\\"subagent\\""}\n`);
    return { transcript_path: at(name) };
  };
  health(`${minutesAgo(50)}\n\n`, 50);
  write("var/lib/dpkg/status", "");
  write(`${here}/waiting-chosen`, "3 packages");
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(at(here, "waiting-chosen"), later, later);
  write(`${here}/newest`, "99.0.0");
  write("run/away/out/version", "0.18.1");
  write("state/system-note", "Something is gone.");
  const others: ReadonlyArray<readonly [Record<string, string>, object]> = [
    [{ [T3.THREAD]: `${T3.DELEGATED}command%3Amcp%3Aone` }, {}],
    // The hook of Codex does not know the thread.
    [{}, codex("another agent.jsonl", T3.DELEGATED_CODEX)],
    // Claude Code writes a title for T3 Code.
    [{ CLAUDE_CODE_ENTRYPOINT: T3.CLAUDE }, {}],
  ];
  for (const [env, more] of others) {
    const text = newsFor(env, { source: "resume", session_id: `session-${Object.keys(env)}`, ...more });
    assert.match(text, /^This workspace restarted at .*\nSomething is wrong with this workspace\. the last save: [^\n]*`roamspace list`\.$/u);
  }
  const text = newsFor({ [T3.THREAD]: "mcp:00000000-0000", CLAUDE_CODE_ENTRYPOINT: T3.CLAUDE }, codex("mine.jsonl", "user"));
  for (const one of ["tell the user in one line, with what to do.", "Something is gone.", "3 packages", "roamspace 99.0.0 is out"]) assert.include(text, one);
});

it("gives Codex the current note at each start and in each round, and leaves what the user wrote around it as it is", () => {
  const current = fs.readFileSync("image/agents.md", "utf8");
  write("note", current);
  const script = scriptOf("upkeep.sh").replace("/etc/claude-code/CLAUDE.md", at("note"));
  const file = "state/codex/AGENTS.md";
  const start = () => {
    const { status, stderr } = spawnSync("bash", ["-c", script, "upkeep", "note"], { env: { ...settings(), CODEX_HOME: at("state/codex") }, encoding: "utf8" });
    assert.deepStrictEqual([status, stderr], [0, ""]);
    return fs.readFileSync(at(file), "utf8");
  };
  const doctor = () => run("doctor.sh").out;
  health(`${minutesAgo(4)}\n\n`, 50);
  fs.mkdirSync(at("state/codex"), { recursive: true });
  assert.strictEqual(start(), current);

  const old = "# This machine is a roamspace workspace\n\nDocker is off.\n\n- **Docker:** off\n- **About roamspace:** see\n  the README, and\n  `docs/`.\n";
  // What an update left behind up to 0.26.1: the copy is of another version than the note.
  write("state/codex/.roamspace-agents.md", "Another version\n");
  for (const [above, below] of [["", "\n# My rules\n\n- Be brief\n"], ["", "- Directly below, without a line break at the end"], ["My own first line\n\n", "\n\n  Indented\n"], ["", ""]] as const) {
    write(file, above + old + below);
    assert.strictEqual(start(), above + current + below);
    const { ino } = fs.statSync(at(file));
    assert.strictEqual(start(), above + current + below, "also at the next start");
    assert.strictEqual(fs.statSync(at(file)).ino, ino, "and it only writes what is new");
  }
  assert.isFalse(fs.existsSync(at("state/codex/.roamspace-agents.md")));
  assert.notInclude(doctor(), "Codex");

  // The user took the note out.
  write(file, "My own rules\n");
  assert.strictEqual(start(), "My own rules\n");
  assert.notInclude(doctor(), "Codex");
  const noEnd = "# This machine is a roamspace workspace\n\n- **Size:** small\nMy own rules\n";
  write(file, noEnd);
  assert.strictEqual(start(), noEnd);
  assert.match(doctor(), /^WARN {2}the note for Codex\n {6}.*\/state\/codex\/AGENTS\.md, put the text of/mu);

  // A link stays a link.
  write("rules.md", `${old}Mine\n`);
  fs.rmSync(at(file));
  fs.symlinkSync(at("rules.md"), at(file));
  assert.strictEqual(start(), `${current}Mine\n`);
  assert.isTrue(fs.lstatSync(at(file)).isSymbolicLink());
});

it("T3 Code restarts apart from the rest, also after it ended by itself, and a stop waits for it", async () => {
  const script = fs.readFileSync("image/start.sh", "utf8");
  // Only this part of it: the rest starts the workspace.
  const part = script.slice(script.indexOf("\nwhy='' SECONDS=0")).replace("/opt/roamspace/bin/start-workspace", at("again"));
  write("again", `#!/bin/bash\necho "again: $*" >> "${home}/did"`, 0o755);
  // It needs a moment to stop, as the real one does. Bash lets what runs in the background ignore the signals 2 and 3, also in what that starts.
  const goesOn = `[ $((0x$(sed -n 's/^SigIgn:\\t//p' /proc/self/status) & 6)) = 0 ] || exit 9; trap 'sleep 0.3; echo stopped >> "${home}/did"; exit 3' TERM; echo up >> "${home}/did"; while :; do sleep 0.05; done`;
  const did = () => (fs.existsSync(at("did")) ? fs.readFileSync(at("did"), "utf8").trim().split("\n") : []);
  const during = async (t3: string, signals: ReadonlyArray<NodeJS.Signals> = [], after = part) => {
    fs.rmSync(at("did"), { force: true });
    program("t3", t3);
    const child = spawn("bash", ["-c", `set -euo pipefail${after}`], { env: settings(), stdio: "inherit" });
    const code = new Promise((resolve) => child.on("close", resolve));
    if (signals.length > 0) while (!did().includes("up") && child.exitCode === null) await new Promise((resolve) => setTimeout(resolve, 20));
    for (const signal of signals) child.kill(signal);
    return [await code, ...did()];
  };
  assert.deepStrictEqual(await during(goesOn, ["SIGTERM"]), [3, "up", "stopped"]);
  assert.deepStrictEqual(await during(goesOn, ["SIGHUP"]), [0, "up", "stopped", "again: again"]);
  assert.deepStrictEqual(await during("exit 5"), [5], "within a minute, the service on the machine says what is wrong");
  assert.include(part, "-ge 60");
  assert.deepStrictEqual(await during("exit 5", [], part.replace("-ge 60", "-ge 0")), [0, "again: again"]);
});

it("T3 Code comes from the folder that the service names, or else from that of the workspace", () => {
  const script = fs.readFileSync("image/t3.sh", "utf8").replaceAll("/run/", at("run/")).replaceAll("/opt/roamspace/", at("opt/"));
  const [mine, other] = ["opt/t3/t3", "run/roamspace-programs/0123456789abcdef/t3/t3"];
  for (const file of [mine, other]) write(file, '#!/bin/bash\necho "$0 $*"', 0o755);
  const t3 = (told?: string) => {
    if (told !== undefined) write("run/away/out/t3", told);
    return spawnSync("bash", ["-c", script, "t3", "serve", "a b"], { encoding: "utf8" });
  };
  const from = (file: string) => ({ stdout: `${at(file)} serve a b\n`, stderr: "" });
  assert.deepInclude(t3(), from(mine));
  assert.deepInclude(t3("\n"), from(mine));
  assert.deepInclude(t3("0123456789abcdef\n"), from(other));
  assert.deepInclude(t3("fedcba9876543210\n"), from(mine));
});

it("tells the relay's reviewer nothing, and keeps the news for an agent", () => {
  health(`${minutesAgo(50)}\n\n`, 50);
  write("state/system-note", "Something is gone.");
  assert.strictEqual(run("news.sh", "").out.match(/Something is/gu)?.length, 2);
  write("state/system-note", "Something is gone.");
  const { stdout } = spawnSync("bash", ["-c", scriptOf("news.sh")], { env: { ...settings(), ROAMSPACE_REVIEWER: "1" }, encoding: "utf8", input: "" });
  assert.strictEqual(stdout, "");
  assert.isTrue(fs.existsSync(at("state/system-note")));
});

it("the doctor says whether the disk has direct I/O, if it is in a file", () => {
  health(undefined, 50);
  program("findmnt", '[ "$*" = "-nvo SOURCE /state" ] && echo /dev/loop7');
  assert.notInclude(run("doctor.sh").out, "direct I/O");
  write("block/loop7/loop/dio", "0\n");
  assert.match(run("doctor.sh").out, /^WARN {2}no direct I\/O for the disk\n {6}.*`roamspace doctor`/mu);
  write("block/loop7/loop/dio", "1\n");
  assert.match(run("doctor.sh").out, /^ok {4}direct I\/O for the disk$/mu);
});

it("says whether there is a GPU", () => {
  health(undefined, 50);
  assert.match(run("doctor.sh").out, /^- {5}A GPU is not there\. .*--devices`$/mu);
  write("dri/renderD128", "");
  assert.match(run("doctor.sh").out, /^ok {4}GPU$/mu);
  fs.rmSync(at("dri"), { recursive: true });
  write("nvidiactl", "");
  assert.match(run("doctor.sh").out, /^ok {4}GPU$/mu);
});

it("tells two weeks before that Tailscale wants a new sign-in, and the doctor which updates wait and what was ended", () => {
  const news = () => run("news.sh", "", [], '{"session_id":"00000000-0000-4000-8000-000000000001","source":"startup"}').out;
  const doctor = () => run("doctor.sh").out;
  /** A sign-in that ends after this many days. The user can also turn its end off. */
  const signedIn = (days?: number) => {
    const ends = days === undefined ? {} : { KeyExpiry: new Date(Date.now() + days * 86_400_000).toISOString().replace(/\.\d+/u, "") };
    program("tailscale", `[ "$*" = "status --json" ] && echo '${JSON.stringify({ Self: { Online: true, ...ends } })}'`);
    return ends.KeyExpiry?.slice(0, 10);
  };
  program("google-chrome", "echo '<p>opened</p>'");
  health(`${minutesAgo(4)}\n\n`, 50);
  write("cgroup/memory.events", "oom 0\noom_kill 0\n");
  signedIn(3);
  assert.strictEqual(news(), "", "it is not on Tailscale");
  write("state/tailscale/tailscaled.state", "");
  let ends = signedIn(15);
  assert.strictEqual(news(), "");
  assert.include(doctor(), `ok    Tailscale's sign-in: until ${ends}\n`);
  assert.match(doctor(), /^ok {4}Chrome opens a page$/mu);
  assert.notMatch(doctor(), /Updates wait|memory was full/u);
  ends = signedIn(13);
  assert.match(news(), new RegExp(`Tailscale's sign-in: until ${ends}\\. After that, .*Disable key expiry.*\`roamspace connect <workspace> --tailscale\`.* tell the user in one line`, "u"));
  signedIn();
  assert.strictEqual(news(), "");
  assert.notInclude(doctor(), "Tailscale's sign-in");

  write(`${here}/waiting`, "3 packages (`apt-get upgrade -y --with-new-pkgs`)");
  write("cgroup/memory.events", "oom 9\noom_kill 2\n");
  program("google-chrome", "echo 'no display' >&2; exit 1");
  assert.include(doctor(), "-     Updates wait: 3 packages (`apt-get upgrade -y --with-new-pkgs`)\n-     The memory was full: the system ended 2 programs");
  assert.match(doctor(), /^WARN {2}Chrome opens a page\n {6}Run `google-chrome /mu);
});

it("deletes what is old in /tmp and its caches only while the disk is almost full, and only as a whole and if nobody uses it", async () => {
  const cache = (...names: string[]) => at("tmp/cache", ...names);
  /** In seconds. What did not change since then is old. */
  let since = 0;
  /** Each folder that it deletes makes 4 GB free. */
  const tidy = () => {
    program("sync", `echo $(($(cat "${home}/free") + 4)) > "${home}/free"`);
    const text = scriptOf("upkeep.sh", "tidy").replace("$(date -d '1 day ago' +%s)", `${since}`);
    return spawnSync("bash", ["-c", text, "upkeep"], { env: settings(), encoding: "utf8" });
  };
  const left = () => fs.readdirSync(cache()).sort();
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  write("outside/work", "mine");
  write("tmp/cache/go-mod/module/file", "x");
  fs.chmodSync(cache("go-mod/module"), 0o500);
  fs.symlinkSync(at("outside"), cache("go-mod/link"));
  fs.symlinkSync(at("outside"), cache("a-link"));
  await pause(20);
  for (const name of ["open", "runs"]) write(`tmp/cache/${name}/file`, "x");
  fs.copyFileSync("/bin/bash", cache("runs/engine"));
  fs.chmodSync(cache("runs/engine"), 0o755);
  await pause(20);
  write("tmp/cache/npm one/file", "x");
  await pause(20);
  write("tmp/cache/pip/file", "x");
  const users = [
    spawn("bash", ["-c", `exec 7< "${cache("open/file")}"; echo here; read -r`], { stdio: ["pipe", "pipe", "ignore"] }),
    spawn(cache("runs/engine"), ["-c", "echo here; read -r"], { stdio: ["pipe", "pipe", "ignore"] }),
  ];
  await Promise.all(users.map((one) => new Promise((resolve) => one.stdout!.once("data", resolve))));
  await pause(20);
  write("tmp/scratch/file", "x");
  await pause(20);
  write("tmp/large.tgz", "x".repeat(3_000_000));
  // Of programs that run, which do not have them open.
  for (const name of [".X11-unix", "claude-1000/session"]) fs.mkdirSync(at("tmp", name), { recursive: true });
  fs.mkdirSync(at("tmp/tmux-1000"));
  spawnSync("python3", ["-c", `import socket; socket.socket(socket.AF_UNIX).bind("${at("tmp/tmux-1000/default")}")`]);
  write("tmp/.X101-lock", "123");
  await pause(1100);
  since = Math.floor(Date.now() / 1000);
  write("tmp/cache/fresh/file", "x");
  const all = ["a-link", "fresh", "go-mod", "npm one", "open", "pip", "runs"];

  health(undefined, 50);
  tidy();
  assert.deepStrictEqual(left(), all);
  const others = [".X101-lock", ".X11-unix", "cache", "claude-1000", "tmux-1000"];
  const besides = () => fs.readdirSync(at("tmp")).sort();
  // The oldest ones first, until there is room.
  health(undefined, 5);
  const { stdout } = tidy();
  assert.deepStrictEqual(left(), ["a-link", "fresh", "open", "pip", "runs"], stdout);
  assert.match(stdout, /so it goes: .*go-mod\n.*so it goes: .*npm one\n$/u);
  assert.deepStrictEqual(besides(), [...others, "large.tgz", "scratch"].sort());
  health(undefined, 0);
  tidy();
  assert.deepStrictEqual(left(), ["a-link", "fresh", "open", "runs"]);
  assert.deepStrictEqual(besides(), others);
  for (const one of users) one.stdin!.end();
  assert.strictEqual(fs.readFileSync(at("outside/work"), "utf8"), "mine");
});

it("begins each round of upkeep anew, so that it takes a newer one without a restart", () => {
  for (const [name, text] of [["note", "# This machine is a roamspace workspace\n\n- **About roamspace:** older\n"], ["state/no-updates", ""]] as const) write(name, text);
  fs.mkdirSync(at("state/codex"), { recursive: true });
  health(undefined, 50);
  write("lib/upkeep", scriptOf("upkeep.sh").replace("/etc/claude-code/CLAUDE.md", at("note")), 0o755);
  // An update comes during the first long pause with a newer note, and during the second one with a newer script.
  program("sleep", `echo "$1" >> "${home}/log"
case $(grep -c 3600 "${home}/log") in
  1) sed -i s/older/newer/ "${home}/note" ;;
  2) printf '#!/bin/bash\\necho "$@" >> "${home}/log"\\n' > "${home}/next" && chmod 755 "${home}/next" && mv "${home}/next" "${home}/lib/upkeep" ;;
esac`);
  spawnSync(at("lib/upkeep"), ["always"], { env: { ...settings(), CODEX_HOME: at("state/codex") }, timeout: 300_000 });
  // Only the first round waits for a workspace that just started.
  assert.strictEqual(fs.readFileSync(at("log"), "utf8"), "300\n3600\n3600\nalways again\n");
  assert.include(fs.readFileSync(at("state/codex/AGENTS.md"), "utf8"), "newer");
});

/** Tailscale's own programs, which only write down what they are asked. */
const tailscale = () => {
  for (const name of ["tailscale", "tailscaled"]) write(`tailscale/${name}`, `#!/bin/bash\necho "${name} $*" >> "${home}/tailscale/asked"\n`, 0o755);
  write("state/tailscale/tailscaled.state", "");
  return scriptOf("tailscale.sh").replaceAll("/opt/roamspace/tailscale", at("tailscale")).replaceAll("/tmp/tailscaled", at("tailscaled")).replaceAll("/state/tailscale ", at("state/tailscale "));
};
const asked = () => (fs.existsSync(at("tailscale/asked")) ? fs.readFileSync(at("tailscale/asked"), "utf8").trim().split("\n") : []);

it("keeps port 443 on Tailscale for T3 Code", () => {
  const script = tailscale();
  const call = (args: ReadonlyArray<string>) => spawnSync("bash", ["-c", script, "tailscale", ...args], { env: settings(), encoding: "utf8" });
  const words = (lines: string[]) => lines.map((line) => line.split(" "));
  for (const args of words(["serve 3000", "serve --bg 3000", "serve --bg --https=443 localhost:3000", "serve --bg --set-path=/app 3000", "serve reset", "serve --https=443 off", "funnel 3000", "funnel --bg 3773", "funnel --https 443 3773", "funnel reset"])) {
    const { status, stderr } = call(args);
    assert.strictEqual(status, 1, args.join(" "));
    assert.match(stderr, /^Port 443 is the address of T3 Code here, .*`tailscale (serve|funnel) --bg --https=8443 <port>`.*\n$/u);
  }
  assert.deepStrictEqual(asked(), []);
  const fine = [...T3.SERVES, ...words(["serve status", "serve status --json", "serve --help", "serve --bg 3773", "serve --bg --https=8443 3000", "serve --https 8443 off", "serve --tcp=5432 tcp://localhost:5432", "funnel --bg --https=8443 3000", "funnel status", "status --json"])];
  for (const args of fine) assert.strictEqual(call(args).status, 0, args.join(" "));
  assert.deepStrictEqual(asked(), fine.map((args) => `tailscale --socket=${at("tailscaled.sock")} ${args.join(" ")}`));
});

it("starts Tailscale again if it stopped, leaves it alone while it runs, and goes on with a newer script", async () => {
  write("lib/tailscale", tailscale(), 0o755);
  // It makes its socket, and answers for as long as the socket is there. A minute is short here.
  write("tailscale/tailscaled", `#!/bin/bash\necho "tailscaled $*" >> "${home}/tailscale/asked"\nexec python3 -c 'import socket; socket.socket(socket.AF_UNIX).bind("${home}/tailscaled.sock")'\n`, 0o755);
  program("sleep", 'exec /usr/bin/sleep 0.05');
  const starts = () => asked().filter((line) => line.startsWith("tailscaled ")).length;
  const looks = () => asked().length;
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 300_000; !done(); ) {
      assert.isBelow(Date.now(), end);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const keeps = spawn(at("lib/tailscale"), ["workspace-keep"], { env: settings(), stdio: "ignore" });
  const ended = new Promise((resolve) => keeps.once("exit", resolve));
  try {
    await until(() => starts() === 1 && looks() >= 5);
    assert.strictEqual(starts(), 1);
    fs.rmSync(at("tailscaled.sock"));
    await until(() => starts() === 2 && fs.existsSync(at("tailscaled.sock")));
    write("next", `#!/bin/bash\necho "newer $*" >> "${home}/tailscale/asked"\n`, 0o755);
    fs.renameSync(at("next"), at("lib/tailscale"));
    await until(() => asked().at(-1) === "newer workspace-keep");
  } finally {
    keeps.kill();
    await ended;
  }
}, 700_000);

it("tells an agent after a command that the memory was full or that the machine is overloaded, and does not repeat it", () => {
  const cpus = os.availableParallelism();
  /** How many programs were ended, GB free, how much of a minute work waited, and how much work there is. */
  const machine = (ended: number, free: number, waiting: number, load: number) => {
    write("cgroup/memory.events", `oom 9\noom_kill ${ended}\noom_group_kill 0\n`);
    write("proc/meminfo", `MemTotal: 33554432 kB\nMemFree: 1 kB\nMemAvailable: ${free * 1048576} kB\n`);
    write("proc/pressure/cpu", `some avg10=99.00 avg60=${waiting.toFixed(2)} avg300=99.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`);
    write("proc/loadavg", `${load.toFixed(2)} 1.00 1.00 1/2 3\n`);
  };
  const script = scriptOf("load.sh").replaceAll("/proc/", `${at("proc")}/`).replaceAll(`${home}${home}`, home);
  const here = `run/user/${os.userInfo().uid}`;
  fs.mkdirSync(at(here), { recursive: true });
  const hears = (event = "PostToolUse") => {
    const { stdout, stderr, status } = spawnSync("bash", ["-c", script, "load", event], { env: settings(), encoding: "utf8", input: '{"tool_name":"Bash"}' });
    assert.deepStrictEqual([stderr, status], ["", 0]);
    if (stdout === "") return "";
    const { hookEventName, additionalContext } = JSON.parse(stdout).hookSpecificOutput;
    assert.strictEqual(hookEventName, event);
    assert.match(additionalContext, / with `away` in front of them\. `away --status` shows which have room\.$/u);
    return String(additionalContext);
  };
  const later = () => {
    const past = new Date(Date.now() - 31 * 60_000);
    fs.utimesSync(at(here, "load-told"), past, past);
  };
  // Busy, but nothing waits long. And one program that waits, while most CPUs are free.
  machine(0, 8, 20, cpus * 2);
  assert.strictEqual(hears(), "");
  machine(0, 8, 90, cpus / 2);
  assert.strictEqual(hears(), "");
  // A build that was ended has failed. Claude Code has another event for that, and can run both.
  machine(1, 8, 0, 0);
  assert.match(hears("PostToolUseFailure"), /^The memory was full, so the system ended 1 of the programs in this workspace\. Run heavy/u);
  assert.strictEqual(hears(), "");
  // More than 3 GB of the 32 are not for workspaces.
  machine(3, 5, 0, 0);
  assert.match(hears(), /ended 2 of the programs in this workspace\. This machine has almost no memory left for its workspaces\. Run heavy/u);
  machine(3, 8, 40, cpus);
  assert.strictEqual(hears(), "");
  later();
  assert.match(hears(), /^This machine is overloaded, so everything here is slow now\. Run heavy/u);
  assert.strictEqual(hears(), "");
  // `away` just said it.
  later();
  write("tmp/cache/away-hint", "");
  assert.strictEqual(hears(), "");
});
