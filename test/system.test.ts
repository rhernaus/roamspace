/**
 * What a workspace does with its own software: which updates install themselves, what an agent hears about the others, and
 * what it hears about a command that is not there. With lists of packages that only pretend, and nothing is installed.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, beforeEach, it } from "@effect/vitest";

/** Apt itself decides here, so only where it is. */
const HAS_APT = spawnSync("sh", ["-c", "command -v apt-get dpkg jq"]).status === 0;
let home = "";
const at = (...names: string[]) => path.join(home, ...names);
const write = (file: string, text: string, mode = 0o644) => {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  fs.writeFileSync(at(file), text, { mode });
};
const program = (name: string, text: string) => write(`bin/${name}`, `#!/bin/bash\n${text}\n`, 0o755);
/** Runs one of the image's scripts with this folder in place of the workspace's. */
const run = (file: string, more = "", args: string[] = [], input = "") => {
  const text = fs
    .readFileSync(`image/${file}`, "utf8")
    .replace(/(?<![\w/])\/state\//gu, `${home}/state/`)
    .replaceAll("/var/lib/", `${home}/var/lib/`)
    .replaceAll("/usr/local/bin/", `${home}/image/`)
    .replaceAll("/opt/google", `${home}/google`)
    .replaceAll("/opt/roamspace/lib", `${home}/lib`)
    .replaceAll("/run/", `${home}/run/`);
  const { stdout, stderr, status } = spawnSync("bash", ["-c", more === "" ? text : `${text.slice(0, text.indexOf('\nmkdir -p "$here"'))}\nmkdir -p "$here"; ${more}`, file, ...args], {
    // Bash takes the socket of Node for an SSH session. In a workspace, it then gets the real settings, unless this is there.
    env: { CLAUDE_CONFIG_DIR: at("claude"), HOME: at("state/home"), PATH: `${at("bin")}:${at("image")}:${process.env.PATH}`, APT_CONFIG: at("apt.conf") },
    encoding: "utf8",
    input,
  });
  return { out: stdout.trim(), errors: stderr.trim(), status };
};

const pack = (name: string, version: string, more = "") =>
  `Package: ${name}\nVersion: ${version}\nArchitecture: amd64\nMaintainer: x\nDescription: x\n${more}`;
/** What `apt-get update` would have fetched. */
const source = (host: string, folder: string, origin: string, suite: string, packages: string[]) => {
  const list = `var/lib/apt/lists/${host}_${folder.replaceAll("/", "_")}_dists_${suite}`;
  write(`${list}_InRelease`, `Origin: ${origin}\nLabel: ${origin}\nSuite: ${suite}\nCodename: resolute\nArchitectures: amd64\nComponents: main\nDate: Sat, 26 Dec 2026 00:00:00 UTC\n`);
  write(`${list}_main_binary-amd64_Packages`, packages.map((one) => `${one}Filename: x.deb\nSize: 1\nSHA256: ${"0".repeat(64)}\n`).join("\n"));
  fs.appendFileSync(at("sources.list"), `deb [trusted=yes arch=amd64] http://${host}/${folder} ${suite} main\n`);
};
const here = "state/home/.local/state/roamspace";

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "system-"));
  for (const one of ["etc", "var/lib/apt/lists/partial", "cache/archives/partial", "state/home", "image"]) fs.mkdirSync(at(one), { recursive: true });
  // Each package is from the image, where it was the newest one then.
  const old = ["libfixed", "plain", "tool", "google-chrome-stable"].map((name) => pack(name, "1.0", "Status: install ok installed\n"));
  write("var/lib/dpkg/status", old.join("\n"));
  source("security.ubuntu.com", "ubuntu", "Ubuntu", "resolute-security", [pack("libfixed", "1.1", "Depends: libnew\n")]);
  source("archive.ubuntu.com", "ubuntu", "Ubuntu", "resolute-updates", [pack("libfixed", "1.2", "Depends: libnew\n"), pack("plain", "1.1"), pack("libnew", "1.0")]);
  source("dl.google.com", "linux", "Google LLC", "stable", [pack("google-chrome-stable", "2.0")]);
  source("example.org", "deb", "Someone", "main", [pack("tool", "3.0")]);
  write("apt.conf", `APT::Architecture "amd64"; APT::Architectures "amd64"; APT::Get::Simulate "true"; Debug::NoLocking "true";
Dir::Etc "${home}/etc"; Dir::Etc::sourcelist "${home}/sources.list"; Dir::State "${home}/var/lib/apt"; Dir::State::status "${home}/var/lib/dpkg/status"; Dir::Cache "${home}/cache"; Dir::Log "${home}/cache";\n`);
  program("sudo", '[ "$1" != -n ] || shift; exec "$@"');
  // Only what it is asked, and the answer of the real one.
  program("apt-get", `echo "$*" >> "${home}/asked"; for word; do [ "$word" != update ] || exit "$(cat "${home}/offline" 2> /dev/null || echo 0)"; done; exec /usr/bin/apt-get "$@"`);
  program("apt-mark", `echo "$*" >> "${home}/asked"`);
  program("curl", `exit "$(cat "${home}/offline" 2> /dev/null || echo 0)"`);
  program("mise", "exit 1");
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

it.skipIf(!HAS_APT)("installs security fixes and Google Chrome by itself each day, and no other update", () => {
  const { out } = run("upkeep.sh", "try system 'the system'");
  // A fix can need a new package, which comes from anywhere in Ubuntu.
  assert.deepStrictEqual([...out.matchAll(/^Inst (\S+) .*?\((\S+)/gmu)].map(([, name, version]) => `${name} ${version}`).sort(), ["google-chrome-stable 2.0", "libfixed 1.1", "libnew 1.0"]);
  assert.isFalse(fs.existsSync(at(here, "failed-system")));
  // Once a day.
  assert.notInclude(run("upkeep.sh", "try system 'the system'").out, "Inst");
  // Offline, it tries again in an hour, and the doctor hears since when.
  fs.rmSync(at(here, "updated"));
  write("offline", "1");
  run("upkeep.sh", "try system 'the system'");
  assert.strictEqual(fs.readFileSync(at(here, "failed-system"), "utf8"), "the system\n");
  assert.isFalse(fs.existsSync(at(here, "updated")));
});

it.skipIf(!HAS_APT)("tells an agent about the other updates, at most once a day, with how to install them", () => {
  for (const [name, version] of [["gh", "2.1.0"], ["glab", "1.9.0"], ["uv", "0.1.2"], ["node", "v24.1.0"]] as const) write(`image/${name}`, `#!/bin/bash\necho "${name} ${version} (2026)"\n`, 0o755);
  // One is the same, one is only younger by its letters, and one is not known.
  program("mise", `case "$*" in "latest gh") echo 2.10.0 ;; "latest glab") echo 1.10.0 ;; "latest uv") echo 0.1.2 ;; "latest node@24") echo 24.1.0 ;; *outdated*) echo '{"jq":{"name":"jq"}}' ;; *) exit 1 ;; esac`);
  run("upkeep.sh", "waiting");
  const news = () => run("news.sh", "", [], '{"session_id":"00000000-0000-4000-8000-000000000001","source":"startup"}').out;
  // The security fix too: this workspace did not install it yet.
  const text = news();
  assert.include(text, "4 packages (`apt-get upgrade -y --with-new-pkgs`), gh and glab (`mise use -g gh glab`), 1 tool of mise (`mise -C ~ upgrade`)");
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
  assert.include(news(), "4 packages");

  // Nothing waits.
  write("var/lib/dpkg/status", "");
  program("mise", '[ "$3" = outdated ] && echo "{}"');
  run("upkeep.sh", "waiting");
  fs.rmSync(told);
  assert.strictEqual(news(), "");
});

it("says how to get a command that is not there, and installs nothing", () => {
  write("lib/commands", "dot graphviz\ncargo cargo\ncargo rustup\ngo golang-go\n");
  program("mise", `[ "$1" = registry ] || { touch "${home}/installed"; exit; }; case $2 in go | rust | kubectl) ;; *) exit 1 ;; esac`);
  const missing = (name: string) => {
    const { errors, out, status } = run("missing.sh", "", [name, "--version"]);
    assert.deepStrictEqual([out, status], ["", 127]);
    return errors;
  };
  assert.strictEqual(missing("dot"), "dot: command not found\nInstall it with: apt-get install -y graphviz");
  assert.strictEqual(missing("kubectl"), "kubectl: command not found\nInstall it with: mise use -g kubectl");
  assert.strictEqual(missing("go"), "go: command not found\nInstall it with: apt-get install -y golang-go, or: mise use -g go");
  assert.strictEqual(missing("cargo"), "cargo: command not found\nIt is in these packages: cargo rustup. Install one with: apt-get install -y <package>, or: mise use -g rust");
  assert.include(missing("nosuchcommand"), "Neither Ubuntu nor mise has a command with this name");
  assert.isFalse(fs.existsSync(at("installed")));
});
