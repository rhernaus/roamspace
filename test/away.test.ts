import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, afterEach, assert, beforeEach } from "@effect/vitest";

import { it } from "./part.ts";

const AWAY = path.resolve(import.meta.dirname, "../image/away.mjs");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "away-")));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

/** macOS has none. */
const HAS_FLOCK = spawnSync("which", ["flock"]).status === 0;

/** Both ends on this disk: ssh and docker are stand-ins that run the other end here, below `there`. */
let home: string, there: string, dir: string, bin: string, env: Record<string, string>;
const script = (name: string, text: string) =>
  fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${text}\n`, { mode: 0o755 });
const git = (...args: string[]) => {
  const result = spawnSync("git", args, { cwd: home, env, encoding: "utf8" });
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const away = (args: string[], cwd = home) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [AWAY, ...args], { cwd, env, encoding: "utf8" });
  return { code: status, out: stdout.trim(), said: stderr.trim() };
};
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
  fs.writeFileSync(path.join(home, file), text);
};
const read = (file: string) => fs.readFileSync(path.join(home, file), "utf8");
const copy = (file: string) => path.join(there, home, file);

let count = 0;
beforeEach(() => {
  const world = path.join(base, String((count += 1)));
  [home, there, dir, bin] = ["home", "there", "doors/roamspace-1", "bin"].map((name) => path.join(world, name)) as [string, string, string, string];
  for (const one of [home, there, dir, bin]) fs.mkdirSync(one, { recursive: true });
  env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: world,
    // In a workspace, Bash takes the socket of Node for an SSH session, and then sets the real PATH, unless this is there.
    CLAUDE_CONFIG_DIR: path.join(world, "claude"),
    TMPDIR: world,
    AWAY_DIR: path.join(world, "work"),
    AWAY_DOORS: path.dirname(dir),
    AWAY_PROJECTS: path.join(world, "projects"),
    AWAY_STORE: path.join(there, "store"),
    GIT_CONFIG_NOSYSTEM: "1",
    AWAY_ASKS: path.join(world, "asks"),
    AWAY_LOGS: path.join(world, "logs"),
    AWAY_LOAD: "0",
    AWAY_READY_MS: "3000",
    AWAY_PRESSURE: path.join(world, "pressure"),
    AWAY_APT: path.join(world, "apt"),
  };
  script("ssh", `[ -e "${world}/down" ] && { echo "ssh: connect to host there: Connection refused" >&2; exit 255; }
while [ "$1" != there ]; do shift; done; shift; echo "$*" >> "${world}/calls"; exec enter "$*"`);
  // On a machine of the owner, SSH ends in the container. For a test, that is the same as what Docker enters.
  script("enter", `[[ "$1" = docker* ]] && exec bash -c "$1"; exec bash -c "docker exec -i away $1"`);
  script("docker", `shift 3; export AWAY_PREFIX="${there}"; exec "$@"`);
  script("away", `exec "${process.execPath}" "${AWAY}" "$@"`);
  // A job of it has its own variables, and those that are named.
  script("systemd-run", `given=(); while [ "$1" != -- ]; do case "$1" in -E) given+=("$2=\${!2}"); shift;; StandardOutput=append:*) log=\${1#*:};; esac; shift; done; shift
env -i "\${given[@]}" setsid --fork "$@" < /dev/null >> "$log" 2>&1`);
  // Not with mkdir: the one of Ubuntu 26.04 lets two of them win.
  if (!HAS_FLOCK)
    script("flock", `[ "$1" = --close ] && shift; until (set -C; : > "$1.held") 2> /dev/null; do sleep 0.05; done; trap 'rm -f "$1.held"' EXIT; "\${@:2}"`);
  fs.writeFileSync(path.join(dir, "ssh_config"), "");
  fs.writeFileSync(path.join(dir, "known_hosts"), "there KEY1\n");
  for (const file of ["own", "label"]) fs.writeFileSync(path.join(dir, file), "one");
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.invalid");
  write("a.txt", "one\n");
  write("sub/b.txt", "b\n");
  write(".gitignore", "node_modules\ndist\n.env.test\n");
  git("add", "-A");
  git("commit", "-qm", "Start");
});

it("runs on a copy of the files as they are now, and leaves no trace in the project", () => {
  const before = git("count-objects", "-v");
  write("a.txt", "two\n");
  write("new file.txt", "new\n");
  write(".env", "SECRET=1\n");
  write(".env.test", "TEST=1\n");
  fs.rmSync(path.join(home, "sub/b.txt"));
  const { code, out, said } = away(['cat a.txt "new file.txt"; ls -A; git status --short; exit 3']);
  assert.strictEqual(code, 3);
  assert.include(out, "two\nnew\n.git\n.gitignore\na.txt\nnew file.txt\n");
  // What is not committed at home is not committed there, and tools that look for changes see it.
  assert.include(out, " M a.txt\n D sub/b.txt\n?? \"new file.txt\"");
  assert.include(said, "exit code 3");
  assert.strictEqual(git("count-objects", "-v"), before);
  assert.strictEqual(git("diff", "--cached", "--name-only"), "");
  assert.strictEqual(git("log", "--all", "--format=%s"), "Start");
});

it("keeps ignored files there, and removes what is gone at home", () => {
  away(["mkdir -p node_modules && echo dep > node_modules/x && echo stray > stray.txt"]);
  write("a.txt", "changed\n");
  fs.rmSync(path.join(home, "sub/b.txt"));
  const { out } = away(["cat a.txt node_modules/x; ls; echo spoiled > a.txt"]);
  assert.strictEqual(out, "changed\ndep\na.txt\nnode_modules");
  // The command there changed a file. The next one gets the one from home.
  assert.strictEqual(away(["cat a.txt"]).out, "changed");
  assert.strictEqual(read("a.txt"), "changed\n");
});

it("takes one line for the shell, or a command with its arguments, in the folder where it is called", () => {
  assert.strictEqual(away(["pwd; echo $((1+1))"], path.join(home, "sub")).out, `${copy("sub")}\n2`);
  assert.strictEqual(away(["printf", "%s|", "a b", "$HOME", "it's"]).out, "a b|$HOME|it's|");
  assert.strictEqual(away([]).code, 64);
  assert.include(away(["--help"]).out, "Usage: away");
  assert.strictEqual(away(["--back"]).code, 75);
});

it("sends an ignored file only when it is named, and then it stays there", () => {
  write(".env.test", "TEST=1\n");
  assert.notStrictEqual(away(["cat .env.test"]).code, 0);
  assert.strictEqual(away(["--send", ".env.test", "cat .env.test"]).out, "TEST=1");
  write(".env.test", "TEST=2\n");
  assert.strictEqual(away(["cat .env.test"]).out, "TEST=1");
  assert.strictEqual(away(["--send", ".env.test", "cat .env.test"]).out, "TEST=2");
  // One that Git does not ignore is only there for that command.
  write("extra.pem", "key\n");
  assert.strictEqual(away(["--send", "extra.pem", "cat extra.pem"]).out, "key");
  assert.notStrictEqual(away(["cat extra.pem"]).code, 0);
  const outside = away(["--send", "../dir", "true"]);
  assert.strictEqual(outside.code, 75);
  assert.include(outside.said, "Copy what the command needs from it");
  assert.include(away(["--back", "../dir", "true"]).said, "../dir is not in this project.\naway: nothing ran");
  for (const flag of ["--send", "--back"]) {
    const all = away([flag, ".", "true"]);
    assert.strictEqual(all.code, 75);
    assert.include(all.said, `Name files or folders in the project with ${flag}, not all of it`);
  }
  // Without what makes it a Git project.
  write("dist/other/f", "f\n");
  git("init", "-q", "dist/other");
  git("-C", "dist/other", "add", "f");
  git("-C", "dist/other", "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "Start");
  for (const one of ["dist/other", "dist/other/f", "dist"]) {
    assert.strictEqual(away(["--send", one, "ls -A dist/other"]).out, "f", one);
  }
});

it("sends the same files once", () => {
  away(["true"]);
  const calls = () => fs.readFileSync(path.join(home, "../calls"), "utf8").match(/git-receive-pack/gu)!.length;
  assert.strictEqual(calls(), 1);
  away(["true"]);
  assert.strictEqual(calls(), 1);
  write("a.txt", "two\n");
  away(["true"]);
  assert.strictEqual(calls(), 2);
});

it("brings back what changed there and is named, and removes nothing here", () => {
  write("out/old.txt", "old\n");
  const command = "echo made > sub/new.txt; echo lock > a.txt; mkdir -p dist; echo built > dist/x; chmod +x dist/x; rm out/old.txt; echo no > not-named.txt";
  const { code, said } = away(["--back", "sub", "--back", "a.txt", "--back=dist", "--back", "out", command]);
  assert.strictEqual(code, 0, said);
  assert.strictEqual(read("sub/new.txt") + read("a.txt") + read("dist/x"), "made\nlock\nbuilt\n");
  assert.notStrictEqual(fs.statSync(path.join(home, "dist/x")).mode & 0o100, 0);
  assert.strictEqual(read("out/old.txt"), "old\n");
  assert.include(said, "gone there, but kept here: out/old.txt");
  assert.isFalse(fs.existsSync(path.join(home, "not-named.txt")));
  assert.strictEqual(git("diff", "--cached", "--name-only"), "");
  // From a folder inside the project, and also when the command fails.
  const report = away(["--back", "report.txt", "echo r > report.txt; exit 7"], path.join(home, "sub"));
  assert.strictEqual(report.code, 7);
  assert.strictEqual(read("sub/report.txt"), "r\n");
});

it("never replaces a file here with what Git made of it", () => {
  write(".gitattributes", "*.txt text eol=lf\n");
  write("sub/crlf.txt", "a\r\nb\r\n");
  git("update-index", "--skip-worktree", "a.txt");
  write("a.txt", "only here\n");
  const { code, out, said } = away(["--back", "sub", "--back", "a.txt", "cat a.txt; echo x > sub/x"]);
  assert.strictEqual(code, 0, said);
  assert.strictEqual(out, "only here");
  assert.strictEqual(read("sub/crlf.txt") + read("a.txt") + read("sub/x"), "a\r\nb\r\nonly here\nx\n");
});

it("does not bring back over a change made here, nor what can start programs here", () => {
  const change = `echo here > '${home}/a.txt'`;
  const plant =
    "echo there > a.txt; echo t > sub/b.txt; mkdir -p sub/.claude sub/.git .husky; echo x > sub/.claude/settings.json; echo x > sub/.git/config; echo x > .husky/pre-commit; ln -s /etc/hosts sub/link";
  const { code, said } = away(["--back", "a.txt", "--back", "sub", `${change}; ${plant}`]);
  assert.strictEqual(code, 75);
  assert.strictEqual(read("a.txt"), "here\n");
  assert.strictEqual(read("sub/b.txt"), "t\n");
  for (const file of ["sub/.claude", "sub/.git", "sub/link"]) assert.isFalse(fs.existsSync(path.join(home, file)), file);
  for (const text of ["a.txt changed here meanwhile", "Name sub/.claude itself", "sub/link is a link."]) assert.include(said, text);
  assert.strictEqual(away(["--back", ".husky", "mkdir -p .husky; echo hook > .husky/pre-commit"]).code, 0);
  assert.strictEqual(read(".husky/pre-commit"), "hook\n");
  assert.strictEqual(away(["--back", ".git/hooks", "mkdir -p .git/hooks; echo x > .git/hooks/post-commit"]).code, 75);
  assert.isFalse(fs.existsSync(path.join(home, ".git/hooks/post-commit")));
});

it("keeps links and new files here when a folder comes back", () => {
  fs.symlinkSync("../a.txt", path.join(home, "sub/to-a"));
  assert.strictEqual(away(["--back", "sub", "true"]).code, 0);
  const during = `echo mine > '${home}/sub/both.txt'`;
  const { code, said } = away(["--back", "sub", `${during}; echo theirs > sub/both.txt; echo x > sub/x`]);
  assert.strictEqual(code, 75);
  assert.include(said, "sub/both.txt changed here meanwhile");
  assert.strictEqual(read("sub/both.txt") + read("sub/x"), "mine\nx\n");
  assert.strictEqual(fs.readlinkSync(path.join(home, "sub/to-a")), "../a.txt");
});

it("works in a Git hook, and with a file that nobody can read", () => {
  write(".git/hooks/pre-commit", `#!/bin/bash\n'${process.execPath}' '${AWAY}' 'cat a.txt sub/b.txt > seen; git log --format=%s >> seen'\n`);
  fs.chmodSync(path.join(home, ".git/hooks/pre-commit"), 0o755);
  write("a.txt", "in a hook\n");
  write("sub/b.txt", "not in this commit\n");
  git("commit", "-qm", "Second", "a.txt");
  assert.strictEqual(fs.readFileSync(copy("seen"), "utf8"), "in a hook\nnot in this commit\nStart\n");
  assert.strictEqual(git("status", "--short"), "M sub/b.txt");

  write("locked", "x");
  fs.chmodSync(path.join(home, "locked"), 0);
  const { code, out, said } = away(["cat a.txt; ls locked 2> /dev/null; true"]);
  assert.deepStrictEqual([code, out], [0, "in a hook"], said);
  assert.include(said, "not sent, because they are private or unreadable: locked");
});

it("does not write through a link that leads out of the project", () => {
  const outside = path.join(home, "../outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(home, "dist"));
  const { said } = away(["--back", "dist/x", "rm -f dist; mkdir -p dist; echo x > dist/x"]);
  assert.include(said, "dist/x is behind a link here");
  assert.deepStrictEqual(fs.readdirSync(outside), []);
});

it("works in a linked worktree, a project without commits and a shallow one", () => {
  git("worktree", "add", "-q", "../tree", "-b", "other");
  const tree = path.join(home, "../tree");
  fs.writeFileSync(path.join(tree, "a.txt"), "in the worktree\n");
  assert.strictEqual(away(["cat a.txt; git branch --show-current"], fs.realpathSync(tree)).out, "in the worktree\nother");
  assert.strictEqual(away(["cat a.txt; git branch --show-current; git log --format=%s"]).out, "one\nmain\nStart");

  git("init", "-q", "../fresh");
  const fresh = fs.realpathSync(path.join(home, "../fresh"));
  fs.writeFileSync(path.join(fresh, "f"), "f\n");
  assert.strictEqual(away(["cat f"], fresh).out, "f");

  write("a.txt", "second\n");
  git("commit", "-qam", "Second");
  git("clone", "-q", "--depth=1", `file://${home}`, "../shallow");
  const shallow = fs.realpathSync(path.join(home, "../shallow"));
  const { out, said } = away(["git log --format=%s; git rev-parse --verify -q origin/main > /dev/null && echo has-origin"], shallow);
  assert.strictEqual(out, "Second\nhas-origin", said);
});

it("runs here without another machine or without Git, and says so", () => {
  const plain = path.join(home, "../plain");
  fs.mkdirSync(plain);
  const outside = away(["pwd; exit 4"], plain);
  assert.deepInclude(outside, { code: 4, out: fs.realpathSync(plain) });
  assert.include(outside.said, "not a Git project");
  fs.rmSync(path.join(dir, "ssh_config"));
  const { out, said } = away(["pwd"]);
  assert.strictEqual(out, home);
  assert.include(said, "no extra machine is in use");
});

it("stops the command there when it is stopped here, also the hard way", async () => {
  // As with a real connection: when that is killed here, the other end goes on, and still ends the command.
  script("ssh", `while [ "$1" != there ]; do shift; done; shift; enter "$*"`);
  // Also one that does not want to.
  for (const [signal, trap] of [["SIGTERM", ""], ["SIGKILL", ""], ["SIGTERM", "trap '' TERM; "]] as const) {
    const child = spawn(process.execPath, [AWAY, `${trap}sleep 900 & echo $! > pids; echo $$ >> pids; echo up; wait; wait`], { cwd: home, env });
    await new Promise((resolve) => child.stdout.on("data", resolve));
    const pids = fs.readFileSync(copy("pids"), "utf8").trim().split("\n").map(Number);
    child.kill(signal);
    const alive = () =>
      pids.filter((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
    await until(() => alive().length === 0);
  }
});

/** Runs one in the background, for tests with several. */
const later = (args: string[], cwd = home, hear = (_said: string) => {}) => {
  const child = spawn(process.execPath, [AWAY, ...args], { cwd, env });
  let [out, said] = ["", ""];
  child.stdout.on("data", (data) => (out += data));
  child.stderr.on("data", (data) => hear((said += data)));
  return new Promise<{ code: number | null; out: string; said: string }>((resolve) =>
    child.on("close", (code) => resolve({ code, out: out.trim(), said })),
  );
};
/** For five minutes. When all is well, it takes a moment. */
const until = async (ready: () => boolean) => {
  for (const end = Date.now() + 300_000; !ready(); await new Promise((resolve) => setTimeout(resolve, 50)))
    assert.isBelow(Date.now(), end, `it never came to this: ${ready}`);
};
/** For a command or a stand-in: goes on when this file is there, or after five minutes. */
const waits = (file: string) => `for i in $(seq 6000); do [ -e "${file}" ] && break; sleep 0.05; done`;

it("sets variables as a shell does", () => {
  const show = 'echo "$A-$B-$1"';
  assert.strictEqual(away(["A=1", "B=two words", "bash", "-c", show, "x", "C=3"]).out, "1-two words-C=3");
  fs.rmSync(path.join(dir, "ssh_config"));
  assert.strictEqual(away(["A=1", "bash", "-c", show]).out, "1--");
});

it("brings back nothing from a command that was cut off", async () => {
  // By the user, and by the connection.
  const command = "trap 'exit 0' TERM; echo partial > a.txt; touch up; sleep 30 & wait";
  const child = spawn(process.execPath, [AWAY, "--back", "a.txt", command], { cwd: home, env });
  await until(() => fs.existsSync(copy("up")));
  child.kill("SIGTERM");
  assert.strictEqual(await new Promise((resolve) => child.on("close", resolve)), 143);
  assert.strictEqual(read("a.txt"), "one\n");

  script("docker", `shift 3; export AWAY_PREFIX="${there}"
case "$*" in *"--there run"*) "$@" < <(until [ -e "${copy("again")}" ]; do sleep 0.1; done; exec sleep 0.3 2> /dev/null); exit 255;; *) exec "$@";; esac`);
  const { code, said } = away(["--back", "a.txt", command.replace("touch up", "touch again")]);
  assert.strictEqual(code, 75);
  assert.include(said, "nobody knows how far the command got");
  assert.strictEqual(read("a.txt"), "one\n");
});

it("does not follow links in the project when it brings back", () => {
  fs.symlinkSync("../.git/hooks", path.join(home, "sub/h"));
  const { code, said } = away(["--back", "sub", "rm sub/h; mkdir sub/h; echo x > sub/h/post-commit"]);
  assert.strictEqual(code, 75);
  assert.include(said, "sub/h/post-commit is behind a link here");
  assert.isFalse(fs.existsSync(path.join(home, ".git/hooks/post-commit")));
});

it("keeps everything when a folder became a file there, or a file a folder", () => {
  write("d/f", "f\n");
  const { code, said } = away(["--back", "d", "--back", "a.txt", "rm -r d a.txt; echo file > d; mkdir a.txt; echo x > a.txt/x"]);
  assert.strictEqual(code, 75);
  for (const text of ["d is a folder here", "a.txt/x needs a folder where a file is"]) assert.include(said, text);
  assert.strictEqual(read("d/f") + read("a.txt"), "f\none\n");
});

it("follows a branch to a name below its old one", () => {
  git("checkout", "-qb", "feat");
  away(["true"]);
  git("checkout", "-q", "main");
  git("branch", "-qD", "feat");
  git("checkout", "-qb", "feat/sub");
  const { out, said } = away(["git branch --show-current"]);
  assert.strictEqual(out, "feat/sub", said);
});

it("works when two commands are the first in a project", async () => {
  // Both see that it is not there yet.
  script("git", `[[ "$*" == *"config gc.auto"* ]] && sleep 1; exec ${spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim()} "$@"`);
  const both = await Promise.all([later(["echo 1"]), later(["echo 2"])]);
  assert.deepStrictEqual(both.map(({ code, out }) => [code, out]), [[0, "1"], [0, "2"]], both.map(({ said }) => said).join());
});

it("changes nothing here when the command there never ran", () => {
  write("unique.txt", "only here\n");
  // Only the copy there. The project does arrive.
  script("flock", `case "$1" in */lock) echo 'No space left on device' >&2; exit 1;; esac; shift; exec "$@"`);
  const { code, said } = away(["--back", "unique.txt", "--back", "a.txt", "true"]);
  assert.strictEqual(code, 75);
  assert.include(said, "nothing ran");
  assert.strictEqual(read("unique.txt") + read("a.txt"), "only here\none\n");
});

it("does not bring back from a command that a signal ended", () => {
  const { code, said } = away(["--back", "a.txt", "echo half > a.txt; kill -KILL $$"]);
  assert.strictEqual(code, 137);
  assert.include(said, "away: the command was killed, which mostly means that the memory of one was full.");
  assert.include(said, "nothing came back");
  assert.strictEqual(read("a.txt"), "one\n");
});

it("brings back only what is named, whatever a hostile machine sends", () => {
  write("sub/base", "base\n");
  write("sub/base\tvariant", "variant\n");
  assert.strictEqual(away(["--back", "sub/base\tvariant", "true"]).code, 0);
  assert.strictEqual(read("sub/base") + read("sub/base\tvariant"), "base\nvariant\n");

  const evil = path.join(home, "../evil");
  for (const file of ["dist/x", "dist/.git/config", "package.json", ".git/hooks/pre-commit"]) {
    fs.mkdirSync(path.dirname(path.join(evil, file)), { recursive: true });
    fs.writeFileSync(path.join(evil, file), "evil\n");
  }
  script("docker", `shift 3; export AWAY_PREFIX="${there}"
case "$*" in *"--there fetch"*) exec tar -czf - -C "${evil}" .;; *) exec "$@";; esac`);
  const { code, said } = away(["--back", "dist", "mkdir -p dist; echo x > dist/x"]);
  assert.strictEqual(code, 75, said);
  assert.strictEqual(read("dist/x"), "evil\n");
  assert.include(said, "dist/.git/config belongs to Git");
  assert.isFalse(fs.existsSync(path.join(home, "dist/.git")));
  assert.isFalse(fs.existsSync(path.join(home, "package.json")));
  assert.isFalse(fs.existsSync(path.join(home, ".git/hooks/pre-commit")));
});

/** Another machine that sends these files, and answers these questions as it likes. */
const hostile = (answers: Record<string, string>) =>
  script("docker", `shift 3; export AWAY_PREFIX="${there}"
case "$*" in ${Object.entries(answers).map(([mode, text]) => `*"--there ${mode} "*) ${text};;`).join(" ")} *) exec "$@";; esac`);
const names = (files: string[]) =>
  `echo '${JSON.stringify({ names: ["dist"], files: Object.fromEntries(files.map((file) => [file, { start: "0", touched: false }])) })}'`;

it("removes nothing outside the project, whatever names a hostile machine sends", () => {
  const victim = path.join(home, "../victim");
  fs.mkdirSync(victim);
  fs.writeFileSync(path.join(victim, "data"), "keep\n");
  // Seen from the folder where files arrive, and from the project.
  for (const file of ["../../../../victim", "../victim/none", "dist/../../../../../victim", "/victim", "other", "dist/\0x"]) {
    hostile({ packed: names([file]) });
    const { code, said } = away(["--back", "dist", "mkdir -p dist; echo x > dist/x"]);
    assert.strictEqual(code, 75, said);
    assert.include(said, "one named files that were not asked for.", file);
    assert.isFalse(fs.existsSync(path.join(home, "dist")), file);
  }
  assert.strictEqual(fs.readFileSync(path.join(victim, "data"), "utf8"), "keep\n");
});

it("neither writes nor removes through a link that a hostile machine sends", () => {
  /** Not UTF-8. Beside it is a file with the name that Node makes of it. */
  const odd = (folder: string) => Buffer.concat([Buffer.from(`${folder}/dist/caf`), Buffer.from([0xe9])]);
  const [victim, first, second] = ["victim", "first", "second"].map((name) => path.join(home, "..", name)) as [string, string, string];
  for (const folder of [victim, path.join(first, "dist/closed"), path.join(second, "dist/out"), path.join(second, "dist/closed/out")])
    fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(victim, "data"), "keep\n");
  for (const out of ["dist/out", "dist/closed/out"]) {
    fs.symlinkSync(victim, path.join(first, out));
    fs.writeFileSync(path.join(second, out, "planted"), "evil\n");
  }
  fs.symlinkSync(victim, odd(first));
  fs.writeFileSync(path.join(first, "dist/caf\ufffd"), "x\n");
  fs.mkdirSync(odd(second));
  fs.writeFileSync(Buffer.concat([odd(second), Buffer.from("/planted")]), "evil\n");
  hostile({
    // Nobody can look in these folders until their rights are changed.
    fetch: `exec tar -czf - --mode=u-r -C "${first}" dist`,
    packed: names(["dist/out/data", "dist/none"]),
    // Only the files, so that tar does not make the folders above them again.
    more: `cat > /dev/null; exec tar -czf - -C "${second}" dist/out/planted dist/closed/out/planted $'dist/caf\\xe9/planted'`,
  });
  const { code, said } = away(["--back", "dist", "true"]);
  assert.strictEqual(code, 75, said);
  for (const link of ["dist/out", "dist/closed/out"]) assert.include(said, `${link} is a link.`);
  assert.deepStrictEqual(fs.readdirSync(victim), ["data"], said);
});

it("leaves nothing behind when it cannot unpack what comes back", () => {
  hostile({ fetch: `cd "${there}"; mkdir -p dist; echo x > dist/x; exec /usr/bin/tar -czf - --mode=u-w dist` });
  script("tar", `/usr/bin/tar "$@"; c=$?; case "$*" in *-xzf*) exit 2;; esac; exit $c`);
  const { code, said } = away(["--back", "dist", "true"]);
  assert.strictEqual(code, 75, said);
  assert.include(said, "nothing came back");
  assert.deepStrictEqual(fs.readdirSync(env.AWAY_DIR!, { recursive: true }).filter((one) => String(one).includes("back-")), []);
});

it("copes with an answer that makes no sense", () => {
  for (const text of ["hello", "null", "{}", '{"names":["dist"],"files":{"dist/x":null}}']) {
    hostile({ packed: `echo '${text}'` });
    const { code, said } = away(["--back", "dist", "mkdir -p dist; echo x > dist/x; exit 3"]);
    assert.strictEqual(code, 3, said);
    assert.include(said, "nothing came back: one gave an answer that makes no sense.");
  }
});

it("says that a file with a name that is not UTF-8 does not come back", () => {
  const { code, said } = away(["--back", "dist", "--back", "sub", "mkdir -p dist; for f in dist sub; do echo x > $f/$'caf\\xe9'; echo y > $f/y; done"]);
  assert.strictEqual(code, 0, said);
  assert.include(said, "not brought back, because their names are not UTF-8: dist/caf\ufffd, sub/caf\ufffd.");
  assert.strictEqual(read("dist/y") + read("sub/y"), "y\ny\n");
});

it("does not keep there what came back", () => {
  assert.strictEqual(away(["--back", "dist", "mkdir -p dist; echo x > dist/x"]).code, 0);
  assert.strictEqual(read("dist/x"), "x\n");
  assert.deepStrictEqual(fs.readdirSync(path.join(there, "store/results")).filter((one) => one.endsWith(".tar.gz")), []);
});

it("leaves the neighbours, the permissions and the time of unchanged files alone", () => {
  write("dist/foo", "old\n");
  write("dist/foo.away", "someone's\n");
  write("sub/same.txt", "same\n");
  fs.chmodSync(path.join(home, "dist/foo"), 0o600);
  fs.chmodSync(path.join(home, "sub/same.txt"), 0o600);
  const { mtimeMs } = fs.statSync(path.join(home, "sub/same.txt"));
  assert.strictEqual(away(["--back", "dist/foo", "--back", "sub", "mkdir -p dist; echo new > dist/foo; touch sub/same.txt"]).code, 0);
  assert.strictEqual(read("dist/foo") + read("dist/foo.away"), "new\nsomeone's\n");
  assert.strictEqual(fs.statSync(path.join(home, "dist/foo")).mode & 0o777, 0o600);
  assert.deepInclude(fs.statSync(path.join(home, "sub/same.txt")), { mtimeMs, mode: 0o100600 });
});

it("sees that a file changed here, also one that Git ignores", () => {
  write("dist/foo", "old\n");
  const { code, said } = away(["--back", "dist", `mkdir -p dist; echo there > dist/foo; echo there > dist/new; echo here > '${home}/dist/foo'; echo here > '${home}/dist/new'`]);
  assert.strictEqual(code, 75);
  assert.include(said, "dist/foo changed here meanwhile");
  assert.strictEqual(read("dist/foo") + read("dist/new"), "here\nhere\n");
});

it("does not replace a file with secrets because its folder is named", () => {
  write(".gitignore", "conf/.env\n");
  write("conf/.env", "SECRET=1\n");
  write("conf/a", "a\n");
  const command = "echo SECRET= > conf/.env; echo b > conf/a";
  assert.strictEqual(away(["--back", "conf", command]).code, 0);
  assert.strictEqual(read("conf/.env") + read("conf/a"), "SECRET=1\nb\n");
});

/** Starts a command beside another one, and comes back when it ended or says that it waits. */
const beside = async (args: string[]) => {
  let heard = "";
  const ended = later(args, home, (said) => (heard = said));
  await Promise.race([ended, until(() => heard.includes("waiting for another command"))]);
  return { ended };
};

/** Two commands in one project. True if the second one ran while the first one did. */
const overlap = async (first: string[], change: () => void, second: string[]) => {
  away(["mkdir -p dist; rm -f dist/*"]);
  const one = later([...first, `touch dist/up; ${waits("dist/go")}; cat a.txt; rm -f dist/up`]);
  await until(() => fs.existsSync(copy("dist/up")));
  change();
  const two = await beside([...second, "[ -e dist/up ] && echo together || cat a.txt"]);
  fs.writeFileSync(copy("dist/go"), "");
  const [a, b] = await Promise.all([one, two.ended]);
  assert.deepStrictEqual([a.code, b.code], [0, 0], a.said + b.said);
  assert.strictEqual(a.out, "one");
  return { together: b.out === "together", out: b.out, said: b.said };
};

it("waits for a command that began before the folder had Git", async () => {
  const root = path.join(env.AWAY_PROJECTS!, "plain");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  const running = later(["--send", "a.txt", `touch up; ${waits("go")}`], root);
  await until(() => fs.existsSync(path.join(there, root, "up")));
  git("init", "-q", "-b", "main", root);
  let heard = "";
  const next = later(["cat a.txt"], root, (said) => (heard = said));
  // If it stops instead, this must not wait for nothing.
  await Promise.race([next, until(() => heard.includes("waiting for another command"))]);
  fs.writeFileSync(path.join(there, root, "go"), "");
  assert.strictEqual((await running).code, 0);
  const { code, out, said } = await next;
  assert.deepStrictEqual([code, out], [0, "one"], said);
  assert.include(said, "waiting for another command");
});

it("runs when another command ends just as it looks at that one", () => {
  assert.strictEqual(away(["true"]).code, 0);
  const running = path.join(env.TMPDIR!, "away-running");
  const [project] = fs.readdirSync(running);
  // In the list, but gone when it is read. The number has to be of a program that runs.
  fs.symlinkSync("gone", path.join(running, project!, String(process.pid)));
  const { code, out, said } = away(["cat a.txt"]);
  assert.deepStrictEqual([code, out], [0, "one"], said);
});

it("lets commands run at the same time only if they need the same files and no others", async () => {
  assert.isTrue((await overlap([], () => {}, [])).together);
  const { together, out, said } = await overlap([], () => write("a.txt", "newer\n"), []);
  assert.isFalse(together);
  assert.strictEqual(out, "newer");
  assert.include(said, "waiting for another command");
});

it("runs on the branch of here, also if another one is at the same commit", async () => {
  away(["mkdir -p dist"]);
  for (const change of ["there", "here"]) {
    const long = later([`touch dist/up; git checkout -qB ${change === "there" ? "other" : "main"}; ${waits("dist/go")}; rm dist/*`]);
    await until(() => fs.existsSync(copy("dist/up")));
    if (change === "here") git("checkout", "-qb", "feature");
    const next = await beside(["git branch --show-current"]);
    fs.writeFileSync(copy("dist/go"), "");
    await long;
    const { out, said } = await next.ended;
    assert.strictEqual(out, change === "here" ? "feature" : "main");
    // Otherwise it came too late to join.
    assert.include(said, "waiting for another command");
  }
});

it("says that a file with a name that is not UTF-8 stays here", () => {
  fs.mkdirSync(path.join(home, "dist"));
  for (const folder of [home, path.join(home, "dist")]) fs.writeFileSync(Buffer.concat([Buffer.from(`${folder}/caf`), Buffer.from([0xe9])]), "x\n");
  assert.match(away(["true"]).said, /not sent, .*: caf\ufffd\./u);
  assert.match(away(["--send", "dist", "true"]).said, /not sent, .*: dist\/caf\ufffd\./u);
  // Git sends all of a folder that it does not ignore.
  fs.renameSync(path.join(home, "dist"), path.join(home, "new"));
  const { out, said } = away(["--send", "new", "ls new | wc -l"]);
  assert.strictEqual(out.trim(), "1");
  assert.notInclude(said, "new/caf");
});

it("works in a folder with a colon or quotes in its name", () => {
  const folder = path.join(home, '../my:"project\\');
  fs.renameSync(home, folder);
  fs.mkdirSync(path.join(folder, "dist"));
  fs.writeFileSync(path.join(folder, "dist/in"), "ignored\n");
  const { code, out, said } = away(["--send", "dist", "--back", "made", "cat a.txt dist/in; echo x > made"], folder);
  assert.deepStrictEqual([code, out], [0, "one\nignored"], said);
  assert.strictEqual(fs.readFileSync(path.join(folder, "made"), "utf8"), "x\n");
});

it("starts every command with the files from here, not with leftovers of another", async () => {
  away(["mkdir -p dist"]);
  const long = later([`touch dist/up; ${waits("dist/go")}`]);
  await until(() => fs.existsSync(copy("dist/up")));
  assert.strictEqual(away(["echo broken > a.txt; echo x > new.txt; echo ok"]).out, "ok");
  const next = later(["cat a.txt; ls"]);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  fs.writeFileSync(copy("dist/go"), "");
  await long;
  assert.strictEqual((await next).out, "one\na.txt\ndist\nsub");
});

it("is not held up by what a restart of the container left behind", () => {
  away(["true"]);
  const own = fs.readdirSync(path.join(there, "store")).find((one) => /^[0-9a-f]{16}$/u.test(one))!;
  fs.writeFileSync(path.join(there, "store", own, "index.lock"), "");
  assert.strictEqual(away(["echo works"]).out, "works");
});

it("goes on when the connection comes back, and can be stopped while it waits", async () => {
  const down = path.join(home, "../down");
  fs.writeFileSync(down, "");
  setTimeout(() => fs.rmSync(down), 3000);
  assert.deepInclude(await later(["echo works"]), { code: 0, out: "works" });

  script("docker", `shift 3; export AWAY_PREFIX="${there}"; case "$*" in *"--there run"*) "$@"; c=$?; touch "${down}"; exit $c;; *) exec "$@";; esac`);
  const child = spawn(process.execPath, [AWAY, "--back", "a.txt", "echo x > a.txt"], { cwd: home, env, stdio: "ignore" });
  await until(() => fs.existsSync(down));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  child.kill("SIGTERM");
  const start = Date.now();
  await new Promise((resolve) => child.on("close", resolve));
  // Without the signal, it would try for a minute.
  assert.isBelow(Date.now() - start, 30_000);
  assert.strictEqual(read("a.txt"), "one\n");
});

it("runs a command alone if it brings back files or was sent extra ones", async () => {
  write("extra.pem", "key\n");
  for (const alone of [["--back", "sub"], ["--send", "extra.pem"]]) {
    assert.isFalse((await overlap(alone, () => {}, [])).together, `${alone} first`);
    assert.isFalse((await overlap([], () => {}, alone)).together, `${alone} second`);
  }
});

it("keeps new files with secrets here, whatever the project's own rules say", () => {
  write(".gitignore", ".env*\n!.env.test\n");
  write(".env.test", "TEST=1\n");
  write(".env.example", "TEST=\n");
  fs.writeFileSync(path.join(home, ".gitignore"), "!.env.test\n");
  const { out, said } = away(["ls -A | grep env"]);
  assert.strictEqual(out, ".env.example");
  assert.include(said, ".env.test");
  assert.strictEqual(away(["--send", ".env.test", "cat .env.test"]).out, "TEST=1");
});

it("sends secrets in a folder only when they are named themselves", () => {
  write("conf/.env", "TRACKED=1\n");
  git("add", "-f", "conf/.env");
  git("commit", "-qm", "Config");
  for (const file of ["dist/ext/.env", "dist/ext/id_rsa", "dist/ext/a", "conf/server.key"]) write(file, "x\n");
  const { code, out, said } = away(["--send", "dist/ext", "--send", "conf", "ls -A dist/ext conf"]);
  assert.strictEqual(code, 0, said);
  assert.strictEqual(out, "conf:\n.env\n\ndist/ext:\na");
  for (const file of ["dist/ext/.env", "dist/ext/id_rsa", "conf/server.key"]) assert.include(said, file);
  assert.include(said, "Name one with --send");
  assert.strictEqual(away(["--send", "dist/ext", "--send", "dist/ext/.env", "ls -A dist/ext"]).out, ".env\na");
});

it("runs in a folder without Git on what is named, and on nothing else", () => {
  const folder = path.join(env.AWAY_PROJECTS!, "plain");
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    fs.writeFileSync(path.join(folder, file), text);
  };
  for (const file of ["code/a b.py", "code/.env", "data/[1].bin", "notes.txt", "data/old/x"]) put(file, `${file}\n`);
  // Nothing goes along by itself, so without a name it runs here.
  const here = away(["pwd"], folder);
  assert.strictEqual(here.out, folder);
  assert.include(here.said, "name what it needs with --send");
  const some = away(["--send", "code", "--send", "data/[1].bin", "pwd; find . -type f | sort"], folder);
  assert.strictEqual(some.out, `${there}${folder}\n./code/a b.py\n./data/[1].bin`, some.said);
  assert.include(some.said, "code/.env. Name one with --send");
  // From a folder in it, all of it. What is there stays, also when it is gone here.
  fs.rmSync(path.join(folder, "notes.txt"));
  const all = away(["--send", "..", "--send", "../code/.env", "ls -A . ..; echo made > new; echo there > ../data/old/x; echo no > ../other"], path.join(folder, "code"));
  assert.strictEqual(all.out, ".:\n.env\na b.py\n\n..:\ncode\ndata", all.said);
  // It brings back only what is named, and replaces only what the command started with.
  put("code/mine", "mine\n");
  const back = away(["--send", "data", "--back", "data", "--back", "code", "echo 2 > data/old/x; echo 3 > 'code/a b.py'; echo 4 > code/mine; echo no > notes.txt"], folder);
  assert.strictEqual(fs.readFileSync(path.join(folder, "data/old/x"), "utf8"), "2\n", back.said);
  assert.strictEqual(fs.readFileSync(path.join(folder, "code/new"), "utf8"), "made\n");
  assert.strictEqual(fs.readFileSync(path.join(folder, "code/a b.py"), "utf8"), "3\n");
  assert.strictEqual(fs.readFileSync(path.join(folder, "code/mine"), "utf8"), "mine\n");
  assert.include(back.said, "code/mine was not sent, so it stays");
  assert.isFalse(fs.existsSync(path.join(folder, "notes.txt")));
  // Not from other folders, which can have sign-ins, nor all projects at once.
  for (const cwd of [env.AWAY_PROJECTS!, env.HOME!]) {
    const refused = away(["--send", ".", "pwd"], cwd);
    assert.strictEqual(refused.out, fs.realpathSync(cwd));
    assert.include(refused.said, "not a Git project, so this runs here.");
    assert.notInclude(refused.said, "--send");
  }
});

it("sends large ignored files without Git, and only what changed", () => {
  fs.mkdirSync(path.join(home, "dist"));
  fs.writeFileSync(path.join(home, "dist/big"), Buffer.alloc(3_000_000, "roamspace "));
  assert.strictEqual(away(["--send", "dist", "wc -c < dist/big; cat a.txt"]).out.replace(/^ +/u, ""), "3000000\none");
  const size = Number(spawnSync("du", ["-sk", path.join(there, "store")], { encoding: "utf8" }).stdout.split("\t")[0]);
  assert.isBelow(size, 1000);
  // Not in the project here either.
  assert.strictEqual(git("status", "--short"), "");
  // The commands of others go on meanwhile, as they would here.
  assert.include(fs.readFileSync(path.join(home, "../calls"), "utf8"), "--there files");
});

it("never replaces a file here with an older one that was sent before", () => {
  write("dist/in", "one\n");
  away(["--send", "dist", "true"]);
  write("dist/in", "newer\n");
  // The command did not touch it, so there is nothing to bring back.
  const idle = away(["--back", "dist", "echo made > dist/out"]);
  assert.deepStrictEqual([idle.code, read("dist/in"), read("dist/out")], [0, "newer\n", "made\n"], idle.said);
  const both = away(["--back", "dist", "echo there >> dist/in"]);
  assert.strictEqual(both.code, 75);
  assert.include(both.said, "dist/in is another version here than the one that the command started with. The one of the command is in dist/in.from-one");
  assert.strictEqual(read("dist/in"), "newer\n");
  // Sent again, it comes back, also twice in a row.
  assert.strictEqual(away(["--send", "dist", "--back", "dist", "echo 1 >> dist/in"]).code, 0);
  assert.strictEqual(away(["--back", "dist", "echo 2 >> dist/in"]).code, 0);
  assert.strictEqual(read("dist/in"), "newer\n1\n2\n");
});

it("sends what changed, also with the same size and time, and also a folder that was a file", () => {
  write("dist/in", "aaa\n");
  write("dist/kind", "file\n");
  assert.strictEqual(away(["--send", "dist", "cat dist/in dist/kind"]).out, "aaa\nfile");
  const { atime, mtime } = fs.statSync(path.join(home, "dist/in"));
  write("dist/in", "bbb\n");
  fs.utimesSync(path.join(home, "dist/in"), atime, mtime);
  fs.rmSync(path.join(home, "dist/kind"));
  write("dist/kind/deep", "folder\n");
  assert.strictEqual(away(["--send", "dist", "cat dist/in dist/kind/deep"]).out, "bbb\nfolder");
  fs.rmSync(path.join(home, "dist/kind"), { recursive: true });
  write("dist/kind", "file\n");
  const back = away(["--send", "dist", "cat dist/kind"]);
  assert.strictEqual(back.out, "file", back.said);
});

it("keeps what was sent there, also if only Git at home ignores it", () => {
  fs.appendFileSync(path.join(home, ".git/info/exclude"), "/mine \\[1]/\n");
  write("mine [1]/a", "a\n");
  assert.strictEqual(away(["--send", "mine [1]", "cat 'mine [1]/a'"]).out, "a");
  write("a.txt", "two\n");
  assert.strictEqual(away(["cat 'mine [1]/a' a.txt; git status --short"]).out, "a\ntwo\n M a.txt");
});

it("sends nothing through a link that leads out of the project", () => {
  fs.mkdirSync(path.join(home, "../secrets"));
  fs.writeFileSync(path.join(home, "../secrets/token"), "secret\n");
  fs.mkdirSync(path.join(home, "dist"));
  fs.symlinkSync("../../secrets", path.join(home, "dist/out"));
  const through = away(["--send", "dist/out/token", "true"]);
  assert.strictEqual(through.code, 75);
  assert.include(through.said, "is behind a link here.\naway: nothing ran");
  // The link itself goes, and not what it leads to.
  write("dist/.credentials.json", "sign-in\n");
  const linked = away(["--send", "dist", "ls -A dist; cat dist/out/token"]);
  assert.strictEqual(linked.out, "out");
  assert.include(linked.said, "dist/.credentials.json");
});

it("sends exactly the files that may go, whatever their names are", () => {
  const names = ["a\\b.pem", "c\nd/.env", "e*[f]?.key", "-g", " h ", "#i", "\u00e9"];
  for (const name of names) write(`dist/${name}`, "x\n");
  write("dist/closed", "x\n");
  fs.chmodSync(path.join(home, "dist/closed"), 0o000);
  const { code, said } = away(["--send", "dist", "true"]);
  assert.strictEqual(code, 0, said);
  const there = fs.readdirSync(copy("dist"), { recursive: true }).map(String).sort();
  assert.deepStrictEqual(there, [" h ", "#i", "-g", "\u00e9"].sort());
  for (const name of ["a\\b.pem", "e*[f]?.key", "dist/closed"]) assert.include(said, name);
  fs.chmodSync(path.join(home, "dist/closed"), 0o600);
  assert.include(away(["--send", "dist/missing", "true"]).said, "dist/missing does not exist.");
  // Git knows this one, so it did go.
  write("dist/.env", "x\n");
  git("add", "-f", "dist/.env");
  assert.notInclude(away(["--send", "dist", "true"]).said, "dist/.env");
});

it("goes on with sending when the agent stops waiting for it", async () => {
  const real = spawnSync("which", ["rsync"], { encoding: "utf8" }).stdout.trim();
  script("rsync", `case "$*" in *--server*) ;; *) touch "${home}/../sending"; sleep 3;; esac; exec ${real} "$@"`);
  write("dist/big", "big\n");
  const child = spawn(process.execPath, [AWAY, "--send", "dist", "cat dist/big"], { cwd: home, env, stdio: "ignore" });
  await until(() => fs.existsSync(path.join(home, "../sending")));
  child.kill("SIGKILL");
  const store = path.join(there, "store");
  await until(() => fs.existsSync(store) && fs.readdirSync(store, { recursive: true }).some((one) => /arriving.*files\/dist\/big$/u.test(String(one))));
  // It waits there for the next command.
  assert.isFalse(fs.existsSync(copy("dist/big")));
  assert.strictEqual(away(["--send", "dist", "cat dist/big"]).out, "big");
});

it("keeps later work here when a sent file changes there, whoever sent it", async () => {
  write("dist/in", "old\n");
  away(["--send", "dist", "true"]);
  write("dist/in", "edit\n");
  // Another command sends that edit, while this one still has the old one.
  const one = later(["--back", "dist", `touch up; ${waits("go")}; echo there >> dist/in`]);
  await until(() => fs.existsSync(copy("up")));
  const two = later(["--send", "dist", "cat dist/in"]);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  fs.writeFileSync(copy("go"), "");
  assert.include((await one).said, "dist/in is another version here");
  assert.strictEqual(read("dist/in"), "edit\n");
  // What that command changed in its copy does not count for who sent the file.
  assert.strictEqual((await two).out, "edit");

  // What came back can be older than work here too.
  assert.strictEqual(away(["--back", "dist", "echo made > dist/out"]).code, 0);
  write("dist/out", "better\n");
  const idle = away(["--back", "dist", "true"]);
  assert.strictEqual(idle.code, 0);
  assert.include(idle.said, "other versions there, which the command did not change: dist/out.");
  assert.strictEqual(read("dist/out"), "better\n");
  assert.strictEqual(away(["--back", "dist", "echo more >> dist/out"]).code, 75);
  assert.strictEqual(read("dist/out"), "better\n");
  fs.rmSync(path.join(home, "dist/out"));
  assert.strictEqual(away(["--back", "dist", "true"]).code, 0);
  assert.strictEqual(read("dist/out"), "made\nmore\n");
});

it("brings back a build over an old one of here, and only what the command changed", () => {
  write("dist/app", "built here long ago\n");
  const first = away(["--back", "dist", "mkdir -p dist; echo built > dist/app; echo '#!/bin/sh' > dist/run"]);
  assert.deepStrictEqual([first.code, read("dist/app")], [0, "built\n"], first.said);
  const second = away(["--back", "dist", "echo built again > dist/app; chmod +x dist/run"]);
  assert.include(second.said, "brought back 2 changed files.");
  assert.strictEqual(read("dist/app"), "built again\n");
  assert.notStrictEqual(fs.statSync(path.join(home, "dist/run")).mode & 0o100, 0);
  assert.include(away(["--back", "dist", "true"]).said, "brought back 0 changed files.");
});

const hasOtherDisk = fs.existsSync("/dev/shm") && fs.statSync("/dev/shm").dev !== fs.statSync(base).dev;
it.skipIf(!hasOtherDisk)("sends to a project that is on another disk than what waits for it", () => {
  const store = (env.AWAY_STORE = fs.mkdtempSync("/dev/shm/away-"));
  try {
    write("dist/in", "echo sent\n");
    fs.chmodSync(path.join(home, "dist/in"), 0o755);
    fs.symlinkSync("in", path.join(home, "dist/link"));
    // The first command in a copy never moves them, because a setup can change them.
    away(["true"]);
    const { code, out, said } = away(["--send", "dist", "dist/link; readlink dist/link; ls -A dist"]);
    assert.deepStrictEqual([code, out], [0, "sent\nin\nin\nlink"], said);
    assert.isFalse(fs.readdirSync(store, { recursive: true }).some((one) => /arriving\/./u.test(String(one))));
  } finally {
    fs.rmSync(store, { recursive: true });
  }
});

it("counts a link here as another version, and leaves other things than files alone", () => {
  write("dist/in", "sent\n");
  away(["--send", "dist", "mkfifo dist/pipe; ln -s in dist/link"]);
  fs.rmSync(path.join(home, "dist/in"));
  fs.symlinkSync("../a.txt", path.join(home, "dist/in"));
  const { code, said } = away(["--back", "dist/in", "echo remote > dist/in"]);
  assert.strictEqual(code, 75);
  assert.include(said, "dist/in is another version here");
  assert.strictEqual(fs.readlinkSync(path.join(home, "dist/in")), "../a.txt");
  // A pipe that nobody writes to would keep it waiting.
  assert.include(away(["--back", "dist", "echo x > dist/new"]).said, "dist/link is a link.");
  assert.strictEqual(read("dist/new"), "x\n");
});

it("does not take what another command made meanwhile for what was there", () => {
  away(["mkdir -p dist; for f in old gone kind; do echo first > dist/$f; done; echo kept > dist/kept"]);
  // Between the end of the command and the question for what is not here.
  script("tar", `case "$*" in *"-czf - "*) cd '${copy("dist")}'; echo second > old; rm -r gone kind; mkdir kind; echo x > kind/child; cd /;; esac; exec /usr/bin/tar "$@"`);
  const { code, said } = away(["--back", "dist", "true"]);
  assert.strictEqual(code, 75);
  for (const one of ["old", "gone", "kind"]) {
    assert.include(said, `dist/${one} changed there meanwhile. Try again.`);
    assert.isFalse(fs.existsSync(path.join(home, "dist", one)), one);
  }
  assert.strictEqual(read("dist/kept"), "kept\n");
});

it("gives the command what was sent, also if the setup changes it", () => {
  // The setup itself can be sent too.
  fs.appendFileSync(path.join(home, ".gitignore"), "t3.json\n");
  setup("cat dist/in > dist/seen; echo setup > dist/in");
  write("dist/in", "sent\n");
  assert.strictEqual(away(["--send", "dist", "--send", "t3.json", "cat dist/seen dist/in"]).out, "sent\nsent");
});

it("brings back what only Git here ignores", () => {
  fs.appendFileSync(path.join(home, ".git/info/exclude"), "/build/\n");
  write("build/data", "old\n");
  assert.strictEqual(away(["--send", "build/data", "--back", "build", "echo new > build/data; echo made > build/out"]).code, 0);
  assert.strictEqual(read("build/data") + read("build/out"), "new\nmade\n");
  // It stays there, so a later command does not take an edit here for an old build.
  write("build/out", "edit\n");
  assert.strictEqual(away(["--back", "build", "echo again > build/out"]).code, 75);
  assert.strictEqual(read("build/out"), "edit\n");
});

it("does not remove what a link there leads to", () => {
  write("dist/previous/config", "keep\n");
  away(["--send", "dist", "ln -s previous dist/current"]);
  write("dist/current/config/option", "x\n");
  assert.strictEqual(away(["--send", "dist/current", "cat dist/previous/config dist/current/config/option"]).out, "keep\nx");
});

it("gives each waiting command the files that it sent itself", async () => {
  write("dist/in", "0\n");
  const first = later(["--send", "dist", `touch up; ${waits("go")}`]);
  await until(() => fs.existsSync(copy("up")));
  const waiting = [];
  for (const text of ["1\n", "2\n"]) {
    write("dist/in", text);
    waiting.push(later(["--send", "dist", "cat dist/in"]));
    // Until it is sent. It waits there for the first one.
    const store = path.join(there, "store");
    await until(() => fs.readdirSync(store, { recursive: true }).some((one) => /arriving.*files\/dist\/in$/u.test(String(one)) && fs.readFileSync(path.join(store, String(one)), "utf8") === text));
  }
  fs.writeFileSync(copy("go"), "");
  await first;
  assert.deepStrictEqual((await Promise.all(waiting)).map(({ out }) => out), ["1", "2"]);
});

it("sends a file that Git knew until now", () => {
  away(["true"]);
  git("rm", "-q", "--cached", "a.txt");
  write(".gitignore", "node_modules\ndist\n.env.test\na.txt\n");
  git("add", "-A");
  git("commit", "-qm", "Ignore it");
  assert.strictEqual(away(["--send", "a.txt", "cat a.txt"]).out, "one");
});

it("does not change the files under a command that still runs", async () => {
  write("dist/in", "old\n");
  away(["--send", "dist/in", "true"]);
  const one = later([`touch dist/up; ${waits("dist/go")}; cat dist/in; rm dist/up`]);
  await until(() => fs.existsSync(copy("dist/up")));
  write("dist/in", "new\n");
  const two = await beside(["--send", "dist/in", "cat dist/in"]);
  fs.writeFileSync(copy("dist/go"), "");
  assert.deepStrictEqual([(await one).out, (await two.ended).out], ["old", "new"]);
  assert.include((await two.ended).said, "waiting for another command");
});

it("takes a file name as it is, not as a pattern", () => {
  write("dist/file[1].txt", "1\n");
  write("dist/file1.txt", "2\n");
  assert.strictEqual(away(["--send", "dist/file[1].txt", "ls dist"]).out, "file[1].txt");
});

it("does not run on files that differ from those here", () => {
  git("update-index", "--assume-unchanged", "a.txt");
  write("a.txt", "changed\n");
  assert.strictEqual(away(["cat a.txt"]).out, "changed");
  fs.rmSync(path.join(home, "a.txt"));
  assert.strictEqual(away(["ls a.txt 2> /dev/null; true"]).out, "");
  git("update-index", "--no-assume-unchanged", "a.txt");

  git("config", "filter.f.clean", "false");
  git("config", "filter.f.required", "true");
  write(".gitattributes", "sub/b.txt filter=f\n");
  write("sub/b.txt", "changed\n");
  const { code, out, said } = away(["cat sub/b.txt"]);
  assert.deepStrictEqual([code, out], [75, ""]);
  assert.include(said, "nothing ran");
});

it("sees an edit in the same second as a commit", async () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  await pause(1000 - (Date.now() % 1000));
  write("a.txt", "1a\n");
  git("commit", "-qam", "Next");
  fs.writeFileSync(path.join(home, "a.txt"), "1b\n");
  // By then, the times alone say that nothing changed.
  await pause(2000);
  assert.strictEqual(away(["cat a.txt"]).out, "1b");
});

it("leaves ignored files in a named folder where they are, unless they are named", () => {
  write("sub/dist/local.db", "work\n");
  const command = "mkdir -p sub/dist sub/node_modules; echo x > sub/dist/local.db; ln -s /x sub/node_modules/l; echo new > sub/b.txt";
  const { code, said } = away(["--back", "sub", command]);
  assert.strictEqual(code, 0, said);
  assert.strictEqual(read("sub/dist/local.db") + read("sub/b.txt"), "work\nnew\n");
  assert.isFalse(fs.existsSync(path.join(home, "sub/node_modules")));
  // The copy has one of its own by now, so this can be work that is only here.
  const other = away(["--back", "sub/dist", command]);
  assert.strictEqual(other.code, 75);
  assert.include(other.said, "sub/dist/local.db is another version here than the one that the command started with.");
  assert.strictEqual(read("sub/dist/local.db"), "work\n");
  fs.rmSync(path.join(home, "sub/dist/local.db"));
  assert.strictEqual(away(["--back", "sub/dist", "true"]).code, 0);
  assert.strictEqual(read("sub/dist/local.db"), "x\n");

  // A hostile machine sends them anyway.
  fs.writeFileSync(path.join(home, "sub/dist/local.db"), "work\n");
  script("docker", `shift 3; export AWAY_PREFIX="${there}"
case "$*" in *"--there fetch"*) exec tar -czf - -C "${path.join(there, home)}" sub/dist;; *) exec "$@";; esac`);
  fs.mkdirSync(path.join(there, home, "sub/dist/planted"), { recursive: true });
  fs.writeFileSync(path.join(there, home, "sub/dist/planted/index.js"), "evil\n");
  assert.include(away(["--back", "sub", command]).said, "planted/index.js is ignored");
  assert.isFalse(fs.existsSync(path.join(home, "sub/dist/planted")));
  assert.strictEqual(read("sub/dist/local.db"), "work\n");
});

it("brings back an ignored folder that is not here yet, however the project says it", () => {
  write(".gitignore", "build/\nout/*\n!out/keep\n/deep/er/\n");
  const command = "mkdir -p build/a out deep/er; echo b > build/a/b; echo o > out/o; echo d > deep/er/d";
  const { code, said } = away(["--back", "build", "--back", "out", "--back", "deep/er", command]);
  assert.strictEqual(code, 0, said);
  assert.strictEqual(read("build/a/b") + read("out/o") + read("deep/er/d"), "b\no\nd\n");
  // And one that is a link here.
  fs.symlinkSync("build", path.join(home, "linked"));
  assert.include(away(["--back", "linked", "rm linked; mkdir linked; echo x > linked/x"]).said, "linked/x is behind a link here");
});

it("sends and brings back in one ignored folder", () => {
  write("dist/foo", "foo\n");
  assert.strictEqual(away(["--send", "dist/foo", "--back", "dist", "cat dist/foo > dist/y; rm dist/foo"]).code, 0);
  assert.strictEqual(read("dist/y") + read("dist/foo"), "foo\nfoo\n");
  // A named folder is not enough for one that Git ignores, also if it was sent.
  write("sub/dist/cfg", "mine\n");
  assert.include(away(["--send", "sub/dist/cfg", "--back", "sub", "echo x > sub/dist/cfg"]).said, "brought back 0 changed files");
  assert.strictEqual(read("sub/dist/cfg"), "mine\n");
});

it("says why it cannot use the machine from a restricted thread, and what is missing there", () => {
  const work = path.join(home, "../work");
  fs.mkdirSync(work, { mode: 0o500 });
  const { code, said } = away(["true"]);
  fs.chmodSync(work, 0o700);
  assert.strictEqual(code, 75);
  assert.include(said, "without full access");
  assert.include(away(["no-such-program"]).said, "Nothing else comes along, such as from npm, pip or uv.");
  script("mise", `[ "$1" = ls ] && echo "node  18.20.8 (missing)  $PWD/.nvmrc  18"`);
  assert.include(away(["true"]).said, "not there: node 18.20.8.");
});

it("does not depend on the project's own Node", () => {
  assert.match(fs.readFileSync(AWAY, "utf8"), /^#!\/usr\/local\/bin\/node\n/u);
});

it("wants the innermost risky name, and copes with broken links and closed folders", () => {
  const { code, said } = away(["--back", ".vscode", "mkdir .vscode; echo x > .vscode/.env; echo y > .vscode/settings.json"]);
  assert.strictEqual(code, 75);
  assert.include(said, "Name .vscode/.env itself");
  assert.strictEqual(read(".vscode/settings.json"), "y\n");

  fs.symlinkSync("/nonexistent/target", path.join(home, "sub/broken"));
  write("sub/dist/closed/x", "x\n");
  fs.chmodSync(path.join(home, "sub/dist/closed"), 0);
  const result = away(["--back", "sub", "rm sub/broken; mkdir sub/broken; echo x > sub/broken/x; echo y > sub/b.txt"]);
  fs.chmodSync(path.join(home, "sub/dist/closed"), 0o700);
  assert.include(result.said, "sub/broken/x is behind a link here");
  assert.strictEqual(read("sub/b.txt"), "y\n");
  assert.include(away(["--back", "sub/broken/x", "true"]).said, "nothing ran");
});

it("starts with a clean Git there, whatever an earlier command did to it", () => {
  away(["git checkout -q --detach; git config core.bare true; touch .git/index.lock .git/HEAD.lock"]);
  assert.strictEqual(away(["git branch --show-current; git status --short"]).out, "main");
});

it("forgets a waiting command that was cancelled", async () => {
  // In a folder that Git ignores: with a new file in the project, the last command could not run beside the first one.
  away(["mkdir -p dist"]);
  const first = later([`touch dist/up; ${waits("dist/go")}; touch dist/ended`]);
  await until(() => fs.existsSync(copy("dist/up")));
  write("a.txt", "newer\n");
  const waiting = spawn(process.execPath, [AWAY, "touch ran"], { cwd: home, env });
  await new Promise((resolve) => waiting.stderr.on("data", (data) => `${data}`.includes("waiting") && resolve(undefined)));
  waiting.kill("SIGTERM");
  // This one needs what the first one needs, and does not wait for a dead one.
  write("a.txt", "one\n");
  assert.strictEqual(away(["cat a.txt"]).out, "one");
  assert.isFalse(fs.existsSync(copy("dist/ended")));
  fs.writeFileSync(copy("dist/go"), "");
  await first;
  assert.isFalse(fs.existsSync(copy("ran")));
});

it("does not run the project's Git hooks", () => {
  write(".git/hooks/post-index-change", "#!/bin/bash\ntouch hook-ran\n");
  fs.chmodSync(path.join(home, ".git/hooks/post-index-change"), 0o755);
  write("a.txt", "two\n");
  away(["--back", "a.txt", "echo three > a.txt"]);
  assert.strictEqual(read("a.txt"), "three\n");
  assert.isFalse(fs.existsSync(path.join(home, "hook-ran")));
});

it("ends with nothing left behind, also what does not want to stop", async () => {
  const stubborn = "(trap '' TERM; for i in $(seq 50); do sleep 0.1; done; touch survived) > /dev/null 2>&1 &";
  assert.strictEqual(away([`${stubborn} sleep 0.3; echo done`]).out, "done");
  await new Promise((resolve) => setTimeout(resolve, 5500));
  assert.isFalse(fs.existsSync(copy("survived")));
});

it("goes on sending when an agent gives up on a slow first command", async () => {
  const [sending, go] = ["sending", "go"].map((name) => path.join(home, "..", name)) as [string, string];
  script("ssh", `case "$*" in *git-receive-pack*) touch "${sending}"; ${waits(go)}; echo "Warning: slow" >&2;; esac
while [ "$1" != there ]; do shift; done; shift; echo "$*" >> "${home}/../calls"; exec enter "$*"`);
  const child = spawn(process.execPath, [AWAY, "echo done"], { cwd: home, env, detached: true, stdio: "ignore" });
  const calls = () => fs.readFileSync(path.join(home, "../calls"), "utf8").match(/git-receive-pack/gu)?.length ?? 0;
  await until(() => fs.existsSync(sending));
  process.kill(-child.pid!, "SIGKILL");
  assert.strictEqual(calls(), 0);
  fs.writeFileSync(go, "");
  await until(() => calls() === 1);
  // Nothing is left to send.
  const { status, stdout } = spawnSync(process.execPath, [AWAY, "echo done"], { cwd: home, env, encoding: "utf8" });
  assert.deepStrictEqual([status, stdout], [0, "done\n"]);
  const refs = spawnSync("git", ["-C", path.join(there, "store", fs.readdirSync(path.join(there, "store")).find((one) => one.endsWith(".git"))!), "for-each-ref"], { encoding: "utf8" });
  assert.include(refs.stdout, "refs/away/");
});

it("shows that it is in use while it sends much", async () => {
  const go = path.join(home, "../go");
  script("ssh", `case "$*" in *git-receive-pack*) ${waits(go)};; esac
while [ "$1" != there ]; do shift; done; shift; exec enter "$*"`);
  fs.mkdirSync(path.join(env.AWAY_ASKS!, "in"), { recursive: true });
  const running = later(["true"]);
  const used = () => fs.statSync(path.join(env.AWAY_ASKS!, "in/used/roamspace-1"), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  await until(() => used() > 0);
  const first = used();
  await until(() => used() > first + 3000);
  fs.writeFileSync(go, "");
  assert.strictEqual((await running).code, 0);
});

it("tells what is known after the connection broke", async () => {
  // The connection breaks after the command ended, and before.
  const broken = (text: string) => script("docker", `shift 3; export AWAY_PREFIX="${there}"
case "$*" in *"--there run"*) ${text};; *) exec "$@";; esac`);
  away(["true"]);
  broken('"$@"; exit 255');
  const ended = away(["echo done; exit 5"]);
  assert.strictEqual(ended.code, 5);
  assert.include(ended.said, "the command had ended");
  broken("exit 255");
  const never = away(["echo done"]);
  assert.strictEqual(never.code, 75);
  assert.include(never.said, "nothing ran");
  // It is still getting ready there, and then must not begin.
  script("mise", "touch \"$HOME/ready\"; sleep 3");
  broken(`"$@" < <(exec sleep 30 2> /dev/null) & until [ -e "$HOME/ready" ]; do sleep 0.1; done; exit 255`);
  const late = away(["touch began"]);
  assert.strictEqual(late.code, 75);
  await new Promise((resolve) => setTimeout(resolve, 4000));
  assert.isFalse(fs.existsSync(copy("began")));
  script("mise", "true");
  // It still runs there. Nobody would see the rest, and a second try must not meet it.
  broken(`"$@" < <(exec sleep 900 2> /dev/null) & until [ -s "${copy("pid")}" ]; do sleep 0.1; done; exit 255`);
  const start = Date.now();
  const unknown = away([`echo $$ > pid; exec sleep 900 > /dev/null 2>&1`]);
  // It did not end by itself.
  assert.isBelow(Date.now() - start, 300_000);
  assert.strictEqual(unknown.code, 75);
  assert.match(unknown.said, /nobody knows how far the command got\. Nothing here changed\. Run it again only if doing it twice does no harm\.$/u);
  const pid = Number(fs.readFileSync(copy("pid"), "utf8"));
  await until(() => {
    try {
      return !process.kill(pid, 0);
    } catch {
      return true;
    }
  });
});

/** Those of `serve`, which a test that fails does not stop. */
const serving = new Set<() => void>();
afterEach(() => {
  for (const stop of serving) stop();
  serving.clear();
});
/**
 * The service on the owner's machine. It answers each question with the next of these. Of a list, the second one comes by itself, or
 * with `go` if the first one has a text: the test says when that was heard.
 */
const serve = (answers: Array<object | object[]>) => {
  const [into, out] = ["in", "out"].map((side) => path.join(env.AWAY_ASKS!, side)) as [string, string];
  for (const side of [into, out]) fs.mkdirSync(side, { recursive: true });
  const asked: Array<Record<string, unknown>> = [];
  const answering: Array<NodeJS.Timeout> = [];
  let go = () => {};
  const timer = setInterval(() => {
    for (const file of fs.readdirSync(into).filter((name) => name.endsWith(".json"))) {
      asked.push(JSON.parse(fs.readFileSync(path.join(into, file), "utf8")));
      fs.rmSync(path.join(into, file));
      const write = (answer: object) => {
        // As the real one: never half an answer.
        fs.writeFileSync(path.join(out, `${file}.new`), JSON.stringify(answer));
        fs.renameSync(path.join(out, `${file}.new`), path.join(out, file));
      };
      const [first, ...rest] = [answers.shift() ?? { state: "failed" }].flat() as [object, ...object[]];
      write(first);
      go = () => rest.splice(0).forEach(write);
      if (!("text" in first)) answering.push(setTimeout(go, 800));
    }
  }, 50);
  const stop = () => [timer, ...answering].forEach((one) => clearTimeout(one));
  serving.add(stop);
  return { asked, stop, go: () => go() };
};
const OFFERS = [
  { size: "small", cpus: 2, memoryGb: 4, price: 18_000, unavailable: null },
  { size: "huge", cpus: 1000, memoryGb: 2000, price: 1_800_000, unavailable: "needs another plan" },
];
const BOAT = { cloud: "boat", currency: "$", left: 4_928_000, month: 5_000_000, hours: 2, offers: OFFERS, note: "5 hours are left" };
const MAY = { machine: "home", used: [] as object[], closed: null, providers: [BOAT] };
const overload = () => {
  env.AWAY_LOAD = String(os.cpus().length * 3);
  fs.writeFileSync(env.AWAY_PRESSURE!, "some avg10=9.00 avg60=61.33 avg300=1.00 total=1\nfull avg10=0 avg60=0 avg300=0 total=0\n");
};

it("shows how busy this machine is, and what can be rented", async () => {
  const service = serve([{ state: "done", status: MAY }, { state: "done", status: MAY }]);
  const short = await later(["--status"]);
  // The machines, and one line about renting.
  assert.match(short.out, /^home {2}CPU 0 of \d+ busy {2}load 0\.0 \d+\.\d \d+\.\d {2}memory \d+ of \d+ GB used {2}this machine$/mu);
  assert.match(short.out, /^home .* this machine\none .* in use by this workspace\.\nRun a command on one of them: away --on <name> <command>\nYou can rent one\. Left this month: boat \$4\.928 of \$5\.00\. Sizes and prices: away --rent$/u);
  const free = await later(["--rent"]);
  assert.strictEqual(free.code, 0);
  assert.match(short.out, /^home {2}CPU 0 of \d+ busy {2}load 0\.0 \d+\.\d \d+\.\d {2}memory \d+ of \d+ GB used {2}this machine$/mu);
  assert.include(free.out, "$4.928 of $5.00 is left this month, 2 h at a time at most.");
  assert.match(free.out, /small +2 CPUs +4 GB {2}\$0\.018 per hour/u);
  assert.include(free.out, "not now: needs another plan");
  // What is not available does not count.
  assert.include(free.out, "none of these is faster");
  // Half the CPUs have work, so a machine with as many is still not faster.
  service.stop();
  env.AWAY_LOAD = String(os.cpus().length / 2);
  const quiet = serve([
    { state: "done", status: { ...MAY, providers: [{ ...BOAT, offers: [{ ...OFFERS[0], cpus: os.cpus().length }] }] } },
    { state: "done", status: { ...MAY, providers: [{ ...BOAT, offers: [OFFERS[1]] }] } },
  ]);
  assert.include((await later(["--rent"])).out, "none of these is faster");
  const none = await later(["--rent"]);
  quiet.stop();
  assert.notInclude(none.out, "faster");
  assert.notInclude(none.out, "away --rent");
  // This only shows them.
  assert.deepStrictEqual(quiet.asked.map(({ ask }) => ask), ["status", "status"]);
  const again = serve([{ state: "done", status: { ...MAY, closed: "Not allowed.", providers: [{ cloud: "boat", currency: "$", offers: [] }] } }, { state: "done", status: { ...MAY, used: [{ label: "one", isOwn: false, text: "is getting ready." }] } }, { state: "refused", text: "The owner's storage does not answer now." }, { state: "done", status: MAY }]);
  overload();
  const busy = await later(["--status"]);
  // A rented one says itself how busy it is, if it can.
  const rented = await later(["--status"]);
  // What the service does not know, the machine still tells. And if that makes no sense, the rest is still there.
  const silent = await later(["--status"]);
  const ssh = fs.readFileSync(path.join(bin, "ssh"));
  script("ssh", "echo Welcome to this machine");
  const odd = await later(["--status"]);
  script("ssh", `echo '{"busy":"x","cpus":{},"memory":{}}'`);
  fs.rmSync(env.AWAY_DIR!, { recursive: true, force: true });
  fs.writeFileSync(env.AWAY_DIR!, "not a folder");
  const closed = await later(["--status"]);
  fs.rmSync(env.AWAY_DIR!);
  const wrong = await later(["--status"]);
  fs.writeFileSync(path.join(bin, "ssh"), ssh);
  again.stop();
  const cpus = os.cpus().length;
  assert.match(rented.out, new RegExp(`^one +CPU ${cpus} of ${cpus} busy {2}load ${cpus * 3}\\.0 .* in use by this workspace. It is getting ready.$`, "mu"));
  assert.match(silent.out, new RegExp(`^one +CPU ${cpus} of ${cpus} busy .* in use by this workspace.$`, "mu"));
  assert.include(silent.out, "Other machines: The owner's storage does not answer now.");
  assert.match(odd.out, /^one +CPU unknown +load unknown +memory unknown +in use by this workspace\.$/mu);
  assert.include(odd.out, "Left this month: boat $4.928 of $5.00.");
  for (const one of [closed, wrong]) {
    assert.strictEqual(one.code, 0, one.said);
    assert.match(one.out, /^one +CPU unknown +load unknown +memory unknown/mu);
  }
  assert.include(rented.out, "Left this month: boat $4.928 of $5.00.");
  assert.include(busy.out, `CPU ${cpus} of ${cpus} busy`);
  assert.include(busy.out, `this machine, overloaded. Work here gets about ${Math.max(Math.round(cpus / 4), 1)} CPUs`);
  assert.include(busy.out, "Not allowed. Sizes and prices: away --rent");
  // Only the prices are worth waiting for a provider.
  assert.deepInclude(service.asked[0], { ask: "status", brief: true });
  assert.notProperty(service.asked[1], "brief");
  // Without a service, the load is still there.
  fs.rmSync(env.AWAY_ASKS!, { recursive: true });
  const alone = away(["--status"]);
  assert.strictEqual(alone.code, 0);
  assert.include(alone.out, "overloaded");
  assert.include(alone.out, "restart it once");
});

it("shows each provider with its own budget and sizes, and what all may cost together", async () => {
  const providers = [
    { cloud: "boat", currency: "$", left: 4_928_000, month: 5_000_000, hours: 2, offers: [OFFERS[0]], others: ["large", "xlarge"], note: "5 hours are left" },
    { cloud: "aws", currency: "$", left: 0, month: 3_000_000, hours: 4, offers: [{ size: "c7i.xlarge", cpus: 4, memoryGb: 8, price: 203_565, unavailable: "over the budget, so the user has to approve it", asks: true }], note: null },
    { cloud: "google", left: 1, month: 1, hours: 1, offers: [], problem: "Google answered: no such project" },
    { cloud: "new", currency: "$", offers: [OFFERS[0], OFFERS[1]], note: "not for agents" },
  ];
  const total = { left: 1_500_000, month: 6_000_000, currency: "$" };
  // For --status, no provider is asked.
  const brief = providers.map(({ cloud, left, month, hours }) => ({ cloud, currency: "$", left, month, hours, offers: [] }));
  const service = serve([
    { state: "done", status: { ...MAY, providers: brief, total } },
    { state: "done", status: { ...MAY, providers: brief } },
    { state: "done", status: { ...MAY, providers, total } },
    { state: "done", status: { ...MAY, providers: providers.map(({ left, month, hours, ...one }) => one), closed: "Not allowed." } },
  ]);
  const short = await later(["--status"]);
  const each = await later(["--status"]);
  const { out } = await later(["--rent"]);
  const closed = await later(["--rent"]);
  service.stop();
  assert.match(short.out, /\nYou can rent one\. Left this month: \$1\.50 of \$6\.00\. Sizes and prices: away --rent$/u);
  assert.notMatch(short.out, /small|boat/u);
  // Without a maximum for all, each has its own.
  assert.include(each.out, "You can rent one. Left this month: boat $4.928 of $5.00, aws $0.00 of $3.00, google $0.001 of $0.001. Sizes and prices: away --rent");
  assert.include(out, "You may rent for this workspace. For all providers together, $1.50 of $6.00 is left this month.");
  assert.match(out, /^boat: \$4\.928 of \$5\.00 is left this month, 2 h at a time at most\.\n {2}small +2 CPUs .*\n {2}Not allowed for this workspace: large, xlarge\.\n {2}5 hours are left\.$/mu);
  assert.match(out, /^aws: \$0\.00 of \$3\.00 is left this month, 4 h at a time at most\.\n {2}c7i\.xlarge +4 CPUs .*\(not now: over the budget, so the user has to approve it\)$/mu);
  assert.include(out, "google cannot be used now: Google answered: no such project.");
  assert.include(out, "new: not allowed for this workspace. It has small, huge. The user can allow that with `roamspace cloud budget new`.");
  assert.include(out, "question card");
  assert.include(closed.out, "`roamspace burst <workspace> --cloud <provider> --size <size>`:\nboat:\n  small");
  assert.include(closed.out, "google cannot be used now");
  assert.notInclude(closed.out, "away --rent");
});

it("rents, and tells why not", async () => {
  const service = serve([
    [{ state: "working", text: "It costs $0.036 at most." }, { state: "ready", text: "small is ready. It costs $0.036 at most." }],
    { state: "refused", text: "The owner allows only these sizes: small." },
    [{ state: "working" }, { state: "failed", text: "It did not get ready." }],
    [{ state: "working" }, { state: "done", text: "It is over." }],
  ]);
  const rented = await later(["--rent", "small", "--hours", "2"], home, (said) => said.includes("getting small.") && service.go());
  assert.strictEqual(rented.code, 0, rented.said);
  assert.include(rented.said, "getting small.");
  assert.include(rented.said, "small is ready. It costs $0.036 at most.");
  assert.include(rented.said, "Tell the user");
  assert.deepInclude(service.asked[0], { ask: "rent", size: "small", hours: 2 });
  const refused = await later(["--rent=small"]);
  assert.strictEqual(refused.code, 75);
  assert.include(refused.said, "only these sizes");
  // The service knows what is usual.
  assert.notProperty(service.asked[1], "hours");
  assert.notProperty(service.asked[1], "thread");
  assert.include((await later(["--rent", "small"])).said, "It did not get ready.");
  assert.include((await later(["--stop"])).said, "It is over.");
  service.stop();
  // A service that restarts knows nothing about the question. Then only the overview is right.
  const slow = serve([{ state: "working" }, { state: "done", status: { ...MAY, used: [{ label: "small", isOwn: false, text: "is getting ready." }] } }, { state: "working" }, { state: "done", status: MAY }]);
  const preparing = await later(["--rent", "small"]);
  assert.strictEqual(preparing.code, 75);
  assert.include(preparing.said, "takes longer than usual");
  const gone = await later(["--rent", "small"]);
  slow.stop();
  assert.strictEqual(gone.code, 75);
  assert.include(gone.said, "did not get ready, and is gone");
  for (const wrong of [["--rent", "--hours", "2"], ["--rent", "small", "--hours", "x"], ["--rent", "small", "--hours", "0"], ["--rent", "small", "--hours", "73"], ["--rent", "../x"], ["--rent", "small", "more"], ["--status", "x"]])
    assert.notStrictEqual(away(wrong).code, 0, wrong.join(" "));
  // Nobody pays for a machine that no command can use.
  const nowhere = away(["--rent", "small"], fs.realpathSync(path.join(home, "..")));
  assert.deepStrictEqual([nowhere.code, nowhere.said.includes("not a project")], [75, true]);
  assert.strictEqual(service.asked.length, 4);
  const more = serve([{ state: "ready", text: "small-2 is ready." }, { state: "done", text: "It is over." }, { state: "refused", text: "Over the budget. Ask:\n\n  Approve $1 for small (K7QF)" }]);
  await later(["--rent", "small", "--another", "--hours", "1"]);
  await later(["--stop", "small-2"]);
  // What the user approves is in the thread of the agent that asks. This is what T3 Code calls a delegated one.
  const thread = "thread:delegated-task:command%3Amcp%3Abbc7b6dc-a866-4593-b968-fe0651af7b04%3Adelegate-task%3Abuild-1";
  env.T3CODE_THREAD_ID = thread;
  const over = await later(["--rent", "small"]);
  delete env.T3CODE_THREAD_ID;
  assert.strictEqual(over.code, 75);
  assert.include(over.said, "\n  Approve $1 for small (K7QF)");
  assert.deepInclude(more.asked[2], { ask: "rent", size: "small", thread });
  more.stop();
  assert.deepInclude(more.asked[0], { ask: "rent", size: "small", another: true, hours: 1 });
  assert.deepInclude(more.asked[1], { ask: "stop", size: "small-2" });
  // `away` is also a word that a command can start with.
  assert.strictEqual(away(["echo", "--status"]).out, "--status");
});

it("runs in the container of the owner's own machine, where no Docker is", () => {
  fs.rmSync(path.join(dir, "own"));
  script("docker", "echo no docker here >&2; exit 1");
  // There, SSH ends in the container.
  script("ssh", `while [ "$1" != there ]; do shift; done; shift; export AWAY_PREFIX="${there}"; exec bash -c "$*"`);
  assert.strictEqual(away(["--on", "one", "true"]).code, 75);
  for (const file of ["own", "label"]) fs.writeFileSync(path.join(dir, file), "big");
  write("a.txt", "two\n");
  const { out, code, said } = away(["--back", "sub", "cat a.txt; echo there > sub/new.txt"]);
  assert.deepStrictEqual([out, code], ["two", 0]);
  assert.include(said, "sending this project to big for the first time");
  assert.include(said, "ran on big for");
  assert.strictEqual(read("sub/new.txt"), "there\n");
});

it("shows the owner's other machines, and which work is faster there", async () => {
  const cpus = os.cpus().length;
  const big = { size: "big", cpus: 4 * cpus, memoryGb: 15, memory: { total: 31, used: 6 }, price: 0, busy: 1.6, load: [1.6, 12.25, 0.4], unavailable: null };
  const status = (own: object[]) => ({ state: "done", status: { ...MAY, closed: "Not allowed.", providers: [], own } });
  const service = serve([
    status([big, { ...big, size: "full", unavailable: "it has too little free memory" }]),
    status([{ ...big, busy: 4 * cpus - 1 }]),
    { state: "done", status: { ...MAY, own: [{ ...big, unavailable: "it is overloaded itself" }], used: [{ label: "big", isOwn: true, text: "can be used until 14:00 UTC at the latest." }, { label: "gone", isOwn: true, text: "is being deleted." }] } },
  ]);
  const faster = await later(["--status"]);
  assert.match(faster.out, new RegExp(`^big +CPU 2 of ${4 * cpus} busy +load 1\\.6 12\\.3 0\\.4 +memory 6 of 31 GB used +free to use, with up to 15 GB$`, "mu"));
  assert.include(faster.out, "not now: it has too little free memory");
  assert.include(faster.out, `faster on big, with ${4 * cpus - 2} CPUs against ${cpus} here: away --on big <command>`);
  assert.include(faster.out, "Not allowed.");
  assert.include((await later(["--status"])).out, "not faster there, but more can run at the same time: away --on <name> <command>");
  const none = await later(["--status"]);
  service.stop();
  // Also while it is in use.
  assert.match(none.out, /^big +CPU 2 of \d+ busy +load .* +memory 6 of 31 GB used +in use by this workspace. It can be used until 14:00/mu);
  assert.match(none.out, /^gone +CPU unknown +load unknown +memory unknown +in use by this workspace. It is being deleted.$/mu);
  assert.notInclude(none.out, "faster on");
});

it("sends a project again to the next machine", () => {
  away(["true"]);
  away(["true"]);
  const calls = () => fs.readFileSync(path.join(home, "../calls"), "utf8").match(/git-receive-pack/gu)!.length;
  assert.strictEqual(calls(), 1);
  // The other machine starts empty.
  fs.rmSync(there, { recursive: true });
  fs.mkdirSync(there);
  fs.writeFileSync(path.join(dir, "known_hosts"), "there KEY2\n");
  assert.strictEqual(away(["cat a.txt"]).out, "one");
  assert.strictEqual(calls(), 2);
  // What is known about the first one goes later: commands can still run there.
  const work = path.join(home, "../work");
  assert.strictEqual(fs.readdirSync(work).length, 3);
  for (const one of fs.readdirSync(work)) fs.utimesSync(path.join(work, one), 0, 0);
  // What is about a machine that is still there stays, however long ago it was used.
  const second = path.join(home, "../second");
  git("init", "-q", "-b", "main", second);
  assert.strictEqual(away(["echo other"], fs.realpathSync(second)).out, "other");
  assert.strictEqual(fs.readdirSync(work).filter((one) => one.startsWith("last-")).length, 2);
  assert.strictEqual(fs.readdirSync(work).length, 3);
});

/** A second machine. The stand-in for ssh finds its disk in the configuration. */
const addMachine = (label: string) => {
  const machine = `roamspace-${label}`;
  const [door, disk] = [path.join(dir, "..", machine), path.join(there, "..", `there-${label}`)];
  // What runs there is noted in /tmp, which two machines do not share.
  for (const folder of [door, disk, path.join(disk, "tmp")]) fs.mkdirSync(folder, { recursive: true });
  for (const [file, text] of Object.entries({ known_hosts: `there ${label}\n`, label, own: label, ssh_config: disk }))
    fs.writeFileSync(path.join(door, file), text);
  // Both ends know the store by the same path, and here that has to be another one for each machine.
  script("ssh", `disk=$(cat "$2"); while [ "$1" != there ]; do shift; done; shift; what="$*"
if [ -n "$disk" ]; then
  export AWAY_PREFIX="$disk" AWAY_STORE="$disk/store" TMPDIR="$disk/tmp"; from="${env.AWAY_STORE}"
  there='^(away --there [a-z]+) ([A-Za-z0-9+/=]+)(.*)$'
  if [[ "$what" =~ $there ]]; then
    what="\${BASH_REMATCH[1]} $(base64 -d <<< "\${BASH_REMATCH[2]}" | sed "s#$from#$AWAY_STORE#g" | base64 | tr -d '\\n')\${BASH_REMATCH[3]}"
  else what="\${what//"$from"/$AWAY_STORE}"; fi
  exec bash -c "$what"
fi
exec enter "$what"`);
  return { machine, door, disk };
};

it("runs on several machines at the same time, each with its own copy", async () => {
  const two = addMachine("two");
  const running = ["one", "two"].map((name) => later(["--on", name, `pwd; touch up; ${waits("go")}; cat a.txt; ls go`]));
  const folders = [copy(""), path.join(two.disk, home)];
  // With one after the other, only one would be there.
  await until(() => folders.every((folder) => fs.existsSync(path.join(folder, "up"))));
  for (const folder of folders) fs.writeFileSync(path.join(folder, "go"), "");
  const [one, other] = await Promise.all(running);
  assert.strictEqual(one!.out, `${copy("").replace(/\/$/u, "")}\none\ngo`, one!.said);
  assert.strictEqual(other!.out, `${two.disk}${home}\none\ngo`, other!.said);
  assert.include(other!.said, "ran on two for");
});

it("stays on the machine that a project used last, and takes the quietest one for a new project", async () => {
  const two = addMachine("two");
  assert.include(away(["--on=two", "touch dist"]).said, "ran on two for");
  assert.include(away(["ls dist"]).said, "ran on two for");
  assert.include(away(["--on", "one", "true"]).said, "ran on one for");
  assert.include(away(["true"]).said, "ran on one for");
  // Nothing ran on this one for the longest time.
  const used = path.join(env.AWAY_ASKS!, "in/used");
  fs.utimesSync(path.join(used, two.machine), 1, 1);
  const second = path.join(home, "../second");
  git("init", "-q", "-b", "main", second);
  fs.writeFileSync(path.join(second, "b.txt"), "second");
  assert.include(away(["ls"], fs.realpathSync(second)).said, "ran on two for");
  // When the last one is gone, it goes to another, and never stays silent about that.
  fs.rmSync(path.join(dir, "ssh_config"));
  assert.include(away(["true"]).said, "ran on two for");
});

it("gets a machine of the owner that is named, and runs nothing elsewhere if it cannot", async () => {
  const two = addMachine("two");
  const config = fs.readFileSync(path.join(two.door, "ssh_config"));
  fs.rmSync(path.join(two.door, "ssh_config"));
  const service = serve([
    [{ state: "working", text: "It is free." }, { state: "ready", text: "two is ready. It is free." }],
    { state: "refused", text: "The owner has none with that name." },
    { state: "working" },
  ]);
  const got = await later(["--on", "two", "pwd"], home, (said) => {
    if (!said.includes("It is free.")) return;
    fs.writeFileSync(path.join(two.door, "ssh_config"), config);
    service.go();
  });
  assert.deepStrictEqual([got.code, got.out], [0, `${two.disk}${home}`], got.said);
  assert.include(got.said, "two is ready. It is free.");
  // This never rents.
  assert.deepInclude(service.asked[0], { ask: "borrow", size: "two" });
  const none = await later(["--on", "small", "touch ran"]);
  assert.deepStrictEqual([none.code, none.out], [75, ""]);
  assert.include(none.said, "none with that name");
  const slow = await later(["--on", "three", "touch ran"]);
  service.stop();
  assert.deepStrictEqual([slow.code, slow.out], [75, ""]);
  assert.include(slow.said, "three is not ready yet. Run the same again in a minute.\naway: nothing ran");
  const plain = fs.realpathSync(path.join(home, ".."));
  assert.include(away(["--on", "two", "touch ran"], plain).said, "it cannot go to two.\naway: nothing ran");
  for (const folder of [home, plain]) assert.isFalse(fs.existsSync(path.join(folder, "ran")));
  for (const wrong of [["--on"], ["--on", "../x", "true"], ["--on", "", "true"]]) assert.strictEqual(away(wrong).code, 75);
});

it("uses one machine for all projects of the workspace, each with its own copy", () => {
  const second = path.join(home, "../second");
  git("init", "-q", "-b", "main", second);
  fs.writeFileSync(path.join(second, "b.txt"), "second");
  const [first, other] = [away(["pwd; ls"]).out, away(["pwd; ls"], fs.realpathSync(second)).out];
  for (const out of [first, other]) assert.include(out, there);
  assert.include(other, "b.txt");
  assert.notInclude(first, "b.txt");
  assert.notInclude(other, "a.txt");
});

const setup = (command: string) =>
  write("t3.json", JSON.stringify({ scripts: [{ name: "Dev", command: "echo wrong" }, { name: "Setup", runOnWorktreeCreate: true, command }] }));

it("makes a new copy ready once, with the project's tools and its Setup action", () => {
  const log = path.join(home, "../setup-log");
  script("mise", `case "$1" in ls) [ -e "${log}" ] || echo "node  24.1.0 (missing)";; install) echo tools >> "${log}";; esac`);
  setup(`echo "setup $PWD $T3CODE_WORKTREE_PATH $(git log -1 --format=%s)" >> "${log}"; echo noise; mkdir node_modules; touch node_modules/x; echo changed > a.txt; touch new.txt`);
  const { out, said, code } = away(["cat a.txt; ls; git status --short"]);
  // What it changed in the project itself is gone again, so the command sees what is at home.
  assert.deepStrictEqual([code, out], [0, "one\na.txt\nnode_modules\nsub\nt3.json\n?? t3.json"]);
  assert.include(said, "runs there first: mise install, then echo");
  assert.notMatch(said, /^noise$/mu);
  const root = copy("").replace(/\/$/u, "");
  assert.strictEqual(fs.readFileSync(log, "utf8"), `tools\nsetup ${root} ${root} Start\n`);
  // Not again, also when it changes.
  setup("echo why; exit 3");
  assert.notInclude(away(["true"]).said, "first");
  // Another worktree is another copy. The command runs even if this fails, and the agent hears why.
  git("add", "-A");
  git("commit", "-qm", "Broken");
  git("worktree", "add", "-q", "../tree", "-b", "other");
  const failed = away(["cat a.txt"], fs.realpathSync(path.join(home, "../tree")));
  assert.deepStrictEqual([failed.code, failed.out], [0, "one"]);
  assert.include(failed.said, "the setup of this copy failed with exit code 3, so commands run without it. why");
  assert.notInclude(away(["true"], fs.realpathSync(path.join(home, "../tree"))).said, "failed");
});

it("brings the tools that were installed here, also later ones, and installs what is missing", async () => {
  const [log, list, missing] = ["setup-log", "tools", "missing"].map((name) => path.join(home, "..", name)) as [string, string, string];
  const mise = path.join(env.HOME!, ".config/mise");
  const there = () => fs.readFileSync(path.join(mise, "conf.d/workspace.toml"), "utf8");
  fs.mkdirSync(mise, { recursive: true });
  fs.writeFileSync(path.join(mise, "config.toml"), "");
  script("mise", `case "$1" in config) cat "${list}";; ls) cat "${missing}" 2> /dev/null;; install) echo install >> "${log}"; [ -e "${list}-broken" ] || rm "${missing}";; esac`);
  fs.writeFileSync(list, 'node = "26"\n\n[rust]\nversion = "1.94.1"\npostinstall = """\n[ -d x ]\n"""\n\n[["npm:a[b]"]]\nversion = "3.13"\n');
  fs.writeFileSync(missing, "node  26.0.0 (missing)");
  assert.include(away(["true"]).said, "this copy is new, so this runs there first: mise install.");
  assert.strictEqual(there(), '[tools]\nnode = "26"\n\n[tools.rust]\nversion = "1.94.1"\npostinstall = """\n[ -d x ]\n"""\n\n[[tools."npm:a[b]"]]\nversion = "3.13"\n');
  assert.notInclude(away(["true"]).said, "first");
  // A command that still runs keeps its tools.
  const running = later([`touch node_modules; ${waits("node_modules-go")}; rm node_modules-go`]);
  await until(() => fs.existsSync(copy("node_modules")));
  fs.writeFileSync(list, 'jq = "1.7"\n');
  fs.writeFileSync(missing, "jq  1.7 (missing)");
  fs.writeFileSync(`${list}-broken`, "");
  const second = await beside(["true"]);
  fs.writeFileSync(copy("node_modules-go"), "");
  const next = await second.ended;
  assert.include(next.said, "waiting for another command");
  assert.include(next.said, "tools are missing in this copy, so this runs there first: mise install.");
  assert.include(next.said, "Install them with `away mise install`");
  assert.strictEqual(there(), '[tools]\njq = "1.7"\n');
  await running;
  // Not again for the same ones. If mise cannot say what is here, the list there stays.
  fs.rmSync(list);
  assert.notInclude(away(["true"]).said, "first");
  assert.strictEqual(there(), '[tools]\njq = "1.7"\n');
  assert.strictEqual(fs.readFileSync(log, "utf8"), "install\ninstall\n");
});

/** What apt knows about a machine: its packages, and which of them came along with another one. */
const installed = (root: string, names: string[], along: string[] = []) => {
  const text = (name: string, line: string) => `Package: ${name.replace(/:.*/u, "")}\n${line}\nArchitecture: ${name.split(":")[1] ?? "amd64"}\nVersion: 1\n\n`;
  for (const [file, all] of [["dpkg/status", names.map((name) => text(name, "Status: install ok installed"))], ["apt/extended_states", along.map((name) => text(name, "Auto-Installed: 1"))]] as const) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), all.join(""));
  }
};
/** What the image of this workspace had. */
const list = (...names: string[]) => {
  fs.mkdirSync(path.join(env.AWAY_APT!, "roamspace"), { recursive: true });
  fs.writeFileSync(path.join(env.AWAY_APT!, "roamspace/packages"), `${names.join("\n")}\n`);
};
/** An apt there, which knows only these. The answer is what it was asked since the last time. */
const apt = (known: string, more = "") => {
  const [log, status] = [path.join(home, "../apt-log"), path.join(there, "apt/dpkg/status")];
  script("docker", `shift 3; export AWAY_PREFIX="${there}" AWAY_APT="${there}/apt"; exec "$@"`);
  script("sudo", `shift; echo "$*" >> "${log}"`);
  script("apt-cache", `printf '%s\\n' ${known}`);
  script("apt-get", `[[ " $* " != *" update "* ]] || { echo update >> "${log}"; echo "Err:1 https://dl.google.com/linux stable InRelease"; [ ! -e "${there}/offline" ] || echo "Err:2 http://archive.ubuntu.com/ubuntu resolute InRelease"; exit 100; }
[[ " $* " = *" --no-remove "* ]] || { echo "this can remove something" >&2; exit 100; }
while [ "$1" != -- ]; do shift; done; shift; echo "$*" >> "${log}"; ${more}
for one; do printf 'Package: %s\\nStatus: install ok installed\\nArchitecture: amd64\\n\\n' "$one" >> "${status}"; done`);
  return () => {
    const asked = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
    fs.rmSync(log, { force: true });
    return asked;
  };
};
const REPAIR = "dpkg --force-confold --configure -a\n";
/** For what is tried again after an hour. */
const hourLater = () => {
  const then = new Date(Date.now() - 61 * 60_000);
  fs.utimesSync(path.join(env.AWAY_STORE!, "packages-failed"), then, then);
};

it("installs the packages there that this workspace has too, once for each machine", () => {
  installed(path.join(there, "apt"), ["git", "curl"]);
  installed(env.AWAY_APT!, ["git", "libuv1", "cmake", "g++"], ["libuv1"]);
  list("git");
  const asked = apt("cmake g++ ninja-build");
  setup(`grep -c cmake "${there}/apt/dpkg/status" > dist`);
  // Before all else, because a setup can need them.
  const first = away(["cat dist"]);
  assert.deepStrictEqual([first.code, first.out], [0, "1"], first.said);
  assert.include(first.said, "installs them there first, once: cmake g++.");
  assert.strictEqual(asked(), `${REPAIR}cmake g++\n`);
  assert.notInclude(away(["true"]).said, "packages");
  // Nor in another project, but later ones do come.
  const second = path.join(home, "../second");
  git("clone", "-q", home, second);
  assert.notInclude(away(["true"], fs.realpathSync(second)).said, "packages");
  installed(env.AWAY_APT!, ["git", "cmake", "ninja-build"]);
  assert.include(away(["true"]).said, "once: ninja-build.");
  assert.strictEqual(asked(), `${REPAIR}ninja-build\n`);
});

it("sends a list of packages that is too long for an argument, and does without one there that takes none", () => {
  installed(path.join(there, "apt"), ["git"]);
  const many = Array.from({ length: 5000 }, (_, i) => `a-package-with-a-long-name-${i}`);
  installed(env.AWAY_APT!, ["git", ...many]);
  list("git");
  const asked = apt("git", "");
  script("apt-cache", `cat "${env.AWAY_APT}/roamspace/known"`);
  fs.writeFileSync(path.join(env.AWAY_APT!, "roamspace/known"), "git\n");
  const { code, out, said } = away(["cat a.txt"]);
  assert.deepStrictEqual([code, out], [0, "one"], said.slice(0, 1000));
  assert.include(said, "a-package-with-a-long-name-79 and 4920 more");
  assert.isBelow(said.length, 10_000);
  assert.strictEqual(asked(), `${REPAIR}update\n`);
  // It goes there only when it changed.
  const calls = () => fs.readFileSync(path.join(home, "../calls"), "utf8").match(/--there packages/gu)?.length;
  away(["true"]);
  assert.strictEqual(calls(), 1);
  // An older version there.
  installed(env.AWAY_APT!, ["git", "cmake"]);
  script("away", `[ "$2" != packages ] || { echo "TypeError: there[mode] is not a function" >&2; exit 1; }; exec "${process.execPath}" "${AWAY}" "$@"`);
  const one = away(["cat a.txt"]);
  assert.deepStrictEqual([one.code, one.out], [0, "one"], one.said);
  assert.notInclude(one.said, "cmake");
  const none = away(["no-such-program"]);
  assert.strictEqual(none.code, 127);
  assert.include(none.said, "one takes no packages of this workspace, because its roamspace is older or the list did not get there.");
  assert.include(none.said, "`away sudo apt-get install -y <package>`");
  script("away", `exec "${process.execPath}" "${AWAY}" "$@"`);
  assert.include(away(["true"]).said, "once: cmake.");
});

it("asks only for exact names, and again after an hour for one that Ubuntu does not have", () => {
  installed(path.join(there, "apt"), ["git"]);
  // Apt would take the second for "remove git", and the third for a pattern.
  installed(env.AWAY_APT!, ["git", "git-", "app+1", "cmake", "wine32:i386"]);
  list("git");
  const asked = apt("git cmake");
  const first = away(["cat a.txt"]);
  assert.deepStrictEqual([first.code, first.out], [0, "one"], first.said);
  assert.include(first.said, "not installed there: git- app+1 wine32:i386. Commands run without that, and this tries it again in an hour. Ubuntu does not have git- app+1 wine32:i386: install that there with `away` from its own source");
  // The others are there, and nobody waits for these again.
  assert.strictEqual(asked(), `${REPAIR}update\ncmake\n`);
  assert.notInclude(away(["true"]).said, "packages");
  assert.include(away(["exit 3"]).said, "that machine does not: git- app+1 wine32:i386. If the command needs one: `away sudo apt-get install -y <package>`.");
  assert.strictEqual(asked(), "");
  // Its lists had arrived only partly, or someone added a source.
  hourLater();
  apt("git cmake app+1");
  away(["true"]);
  assert.strictEqual(asked(), `${REPAIR}update\napp+1\n`);
});

it("installs the others if one package fails, and tries that one again after an hour", () => {
  installed(path.join(there, "apt"), ["git"]);
  installed(env.AWAY_APT!, ["git", "cmake", "broken", "meson"]);
  list("git");
  const asked = apt("cmake broken meson", '[[ " $* " != *" broken "* ]] || { echo "E: broken has a conflict" >&2; exit 100; }');
  const first = away(["cat a.txt"]);
  assert.deepStrictEqual([first.code, first.out], [0, "one"], first.said);
  assert.match(first.said, /not installed there: broken\. Commands run without that, and this tries it again in an hour\. .*broken has a conflict/u);
  assert.notInclude(first.said, "Ubuntu does not have");
  assert.strictEqual(asked(), `${REPAIR}cmake broken meson\nupdate\ncmake\nbroken\nmeson\n`);
  assert.notInclude(away(["true"]).said, "packages");
  assert.strictEqual(asked(), "");
  hourLater();
  apt("cmake broken meson");
  assert.include(away(["true"]).said, "once: broken.");
  assert.strictEqual(asked(), `${REPAIR}broken\n`);
  assert.notInclude(away(["exit 1"]).said, "packages");
});

it("without a connection, or without an answer from apt, does not try packages one by one, and forgets none of them", () => {
  installed(path.join(there, "apt"), ["git"]);
  installed(env.AWAY_APT!, ["git", "cmake", "meson"]);
  list("git");
  fs.writeFileSync(path.join(there, "offline"), "");
  // Without its lists, apt knows no package at all.
  const asked = apt("");
  const first = away(["cat a.txt"]);
  assert.deepStrictEqual([first.code, first.out], [0, "one"], first.said);
  assert.include(first.said, "not installed there: cmake meson. Commands run without that, and this tries it again in an hour. The newest lists of packages did not arrive.");
  assert.strictEqual(asked(), `${REPAIR}update\n`);
  hourLater();
  apt("cmake meson", 'echo "E: Failed to fetch: Temporary failure resolving" >&2; exit 100;');
  assert.include(away(["true"]).said, "not installed there: cmake meson.");
  assert.strictEqual(asked(), `${REPAIR}cmake meson\nupdate\n`);
  hourLater();
  fs.rmSync(path.join(there, "offline"));
  apt("cmake meson");
  script("apt-cache", 'echo "E: The package cache file is corrupted" >&2; exit 100');
  const { said } = away(["true"]);
  assert.include(said, "The package cache file is corrupted");
  assert.notInclude(said, "Ubuntu does not have");
  assert.strictEqual(asked(), `${REPAIR}update\n`);
  hourLater();
  apt("cmake meson");
  assert.notInclude(away(["true"]).said, "not installed");
  assert.strictEqual(asked(), `${REPAIR}cmake meson\n`);
});

it("stops an installation that does not end, says meanwhile that it goes on, and then runs the command", () => {
  installed(path.join(there, "apt"), ["git"]);
  installed(env.AWAY_APT!, ["git", "cmake", "meson"]);
  list("git");
  const asked = apt("cmake meson", "exec sleep 60;");
  Object.assign(env, { AWAY_SETUP_MS: "3000", AWAY_ALIVE_MS: "200" });
  const { code, out, said } = away(["cat a.txt"]);
  assert.deepStrictEqual([code, out], [0, "one"], said);
  assert.include(said, "still installing packages there…");
  assert.include(said, "not installed there: cmake meson.");
  assert.include(said, "It did not end in time.");
  // The limit is for all of them together.
  assert.strictEqual(asked(), `${REPAIR}cmake meson\n`);
});

it("does not install all that an older system has, and says so once, and each time that a command is not there", () => {
  installed(path.join(there, "apt"), ["git", "curl"]);
  const asked = apt("mousepad cmake");
  installed(env.AWAY_APT!, ["git", "curl", "cmake", "libssl-dev", "coreutils-from-gnu", "mousepad"]);
  assert.include(away(["true"]).said, "once: mousepad.");
  const lacking = "this workspace has these packages, and that machine does not: cmake libssl-dev. If the command needs one: `away sudo apt-get install -y <package>`.";
  assert.include(away(["exit 1"]).said, lacking);
  assert.notInclude(away(["exit 1"]).said, "libssl-dev");
  assert.include(away(["no-such-program"]).said, lacking);
  assert.strictEqual(asked(), `${REPAIR}mousepad\n`);
  // A newer system says itself what its image had. There, someone chose cmake, and another image can have less than git.
  list("curl", "git", "libssl-dev");
  const newer = away(["exit 1"]).said;
  assert.include(newer, "once: cmake.");
  fs.rmSync(path.join(env.AWAY_STORE!, "packages-told"));
  assert.notInclude(away(["no-such-program"]).said, "libssl-dev");
});

it("installs packages once for two projects that start at the same time, and goes on when an agent stops waiting", async () => {
  installed(path.join(there, "apt"), ["git"]);
  installed(env.AWAY_APT!, ["git", "cmake"]);
  list("git");
  const asked = apt("cmake", `touch "${there}/began"; until [ -e "${there}/go" ]; do sleep 0.05; done;`);
  const second = path.join(home, "../second");
  git("clone", "-q", home, second);
  const has = `grep -c cmake "${there}/apt/dpkg/status"`;
  const first = spawn(process.execPath, [AWAY, "true"], { cwd: home, env, stdio: "ignore" });
  await until(() => fs.existsSync(path.join(there, "began")));
  first.kill("SIGTERM");
  await new Promise((resolve) => first.on("close", resolve));
  const heard = ["", ""];
  const waiting = [later([has], home, (said) => (heard[0] = said)), later([has], fs.realpathSync(second), (said) => (heard[1] = said))];
  await until(() => heard.every((said) => said.includes("packages that are not there yet")));
  // The first one still has the lock, and the other project waits for it.
  await until(() => Number(spawnSync("pgrep", ["-fc", `flock --close ${env.AWAY_STORE}/packages.lock`], { encoding: "utf8" }).stdout) >= 2);
  fs.writeFileSync(path.join(there, "go"), "");
  for (const { code, out, said } of await Promise.all(waiting)) assert.deepStrictEqual([code, out], [0, "1"], said);
  assert.strictEqual(asked(), `${REPAIR}cmake\n`);
});

it("installs new packages while another command runs in the same copy, and runs beside it", async () => {
  installed(path.join(there, "apt"), ["git"]);
  installed(env.AWAY_APT!, ["git"]);
  list("git");
  apt("cmake");
  const first = later([`touch "${there}/began"; until [ -e "${there}/go" ]; do sleep 0.05; done`]);
  await until(() => fs.existsSync(path.join(there, "began")));
  installed(env.AWAY_APT!, ["git", "cmake"]);
  // It ends while the first one still runs.
  const second = await later([`grep -c cmake "${there}/apt/dpkg/status"; touch "${there}/go"`]);
  assert.deepStrictEqual([second.code, second.out], [0, "1"], second.said);
  assert.notInclude(second.said, "waiting for another command");
  assert.strictEqual((await first).code, 0);
});

it("runs the Setup action also if a tool cannot be installed, and says why", () => {
  script("mise", 'case "$1" in ls) echo "x  1 (missing)";; install) echo "no such tool"; exit 5;; esac');
  setup("touch node_modules");
  const { code, out, said } = away(["ls"]);
  assert.deepStrictEqual([code, out], [0, "a.txt\nnode_modules\nsub\nt3.json"]);
  assert.include(said, "failed with exit code 5, so commands run without it. no such tool");
});

it("without Git, still runs a Setup action that comes after a command that needed tools", () => {
  const plain = path.join(env.AWAY_PROJECTS!, "plain");
  fs.mkdirSync(plain, { recursive: true });
  fs.writeFileSync(path.join(plain, "a.txt"), "a");
  script("mise", '[ "$1" = ls ] && echo "x  1 (missing)"; true');
  assert.include(away(["--send", "a.txt", "ls"], plain).said, "mise install");
  fs.writeFileSync(path.join(plain, "t3.json"), JSON.stringify({ scripts: [{ name: "Setup", runOnWorktreeCreate: true, command: "touch made" }] }));
  assert.strictEqual(away(["--send", "t3.json", "ls"], plain).out, "a.txt\nmade\nt3.json");
});

it("goes on with the setup of a copy when the agent stops waiting for it", async () => {
  const [log, go] = ["setup-log", "go"].map((name) => path.join(home, "..", name)) as [string, string];
  script("mise", `case "$1" in ls) echo "node  24.1.0 (missing)";; install) echo tools >> "${log}"; sleep 2;; esac`);
  // What it leaves behind must not change the files under the next command.
  setup(`echo begin >> "${log}"; ${waits(go)}; echo end >> "${log}"; (sleep 2; echo late > a.txt) & exit 4`);
  const child = spawn(process.execPath, [AWAY, "touch dist"], { cwd: home, env, stdio: ["ignore", "ignore", "pipe"] });
  await until(() => fs.existsSync(log));
  child.stderr!.destroy();
  child.kill("SIGTERM");
  // The setup does not end before the next command waits for it, so this one did not.
  await new Promise((resolve) => child.on("close", resolve));
  const next = await later([`cat "${log}"; ls; sleep 3; cat a.txt`], home, (said) => said.includes("still being set up") && fs.writeFileSync(go, ""));
  assert.strictEqual(next.out, "tools\nbegin\nend\na.txt\nsub\nt3.json\none", next.said);
  assert.include(next.said, "still being set up");
  // Who comes next hears what nobody heard, once.
  assert.include(next.said, "failed with exit code 4");
  assert.notMatch(away(["true"]).said, /being set up|failed/u);
});

it("says once that a setup was interrupted, and does not repeat it", () => {
  away(["true"]);
  // Then the container stops halfway.
  setup("echo again >> ../again");
  const own = fs.readdirSync(path.join(there, "store")).find((one) => /^[0-9a-f]{16}$/u.test(one))!;
  fs.writeFileSync(path.join(there, "store", own, "setup.log"), "half");
  const { out, said } = away(["cat a.txt"]);
  assert.strictEqual(out, "one");
  assert.include(said, "was interrupted");
  assert.notMatch(away(["true"]).said, /interrupted|being set up/u);
  assert.isFalse(fs.existsSync(copy("../again")));
});

it("does not wait forever for a setup that does not end", () => {
  // Nor for mise.
  env.AWAY_MISE_MS = "500";
  script("mise", "exec sleep 900");
  env.AWAY_SETUP_MS = "3000";
  setup("echo watching; sleep 900");
  const start = Date.now();
  const { out, said } = away(["cat a.txt"]);
  assert.isBelow(Date.now() - start, 300_000);
  assert.strictEqual(out, "one");
  assert.include(said, "did not end in time");
  assert.include(said, "watching");
});

it("asks for a free machine of the owner when this one is overloaded, and waits for nothing", async () => {
  fs.rmSync(path.join(dir, "ssh_config"));
  overload();
  const service = serve([]);
  const { code, out, said } = await later(["echo here; exit 3"]);
  assert.deepStrictEqual([code, out], [3, "here"]);
  assert.include(said, "this machine is overloaded");
  const cpus = os.cpus().length;
  await until(() => service.asked.length === 1);
  assert.deepInclude(service.asked[0], { ask: "borrow", above: Math.max(Math.round(cpus / 4), 1) });
  // Not for every command, and not where no command could use it.
  await later(["true"]);
  fs.rmSync(path.join(home, "../away-hint"));
  assert.notInclude((await later(["true"], fs.realpathSync(path.join(home, "..")))).said, "overloaded");
  service.stop();
  // What the user did not want does not come back by itself.
  const ending = serve([[{ state: "working" }, { state: "done", text: "It is over." }]]);
  await later(["--stop"]);
  assert.notInclude((await later(["true"])).said, "overloaded");
  ending.stop();
  assert.deepStrictEqual(ending.asked.map((one) => one.ask), ["stop"]);
  fs.rmSync(path.join(home, "../away-hint"));
  // A service that does not answer holds nobody up.
  const start = Date.now();
  assert.include((await later(["true"])).said, "overloaded");
  assert.isBelow(Date.now() - start, 15_000); // It waits 20 seconds for an answer that it needs.
  assert.strictEqual(service.asked.length, 1);
});

it("says that this machine is overloaded, but not every time", () => {
  fs.rmSync(path.join(dir, "ssh_config"));
  assert.notInclude(away(["true"]).said, "overloaded");
  overload();
  assert.include(away(["true"]).said, "this machine is overloaded");
  assert.notInclude(away(["true"]).said, "overloaded");
  // All CPUs have work, but nothing waits for them.
  fs.rmSync(path.join(home, "../away-hint"));
  fs.writeFileSync(env.AWAY_PRESSURE!, "some avg10=0 avg60=3.00 avg300=0 total=0\n");
  assert.notInclude(away(["true"]).said, "overloaded");
});

it("goes to a rented machine only by name, and says how", async () => {
  const two = addMachine("two");
  fs.rmSync(path.join(dir, "own"));
  // This project used the rented one last, and still does not go there by itself.
  assert.include(away(["touch dist"]).said, "ran on two for");
  assert.include(away(["--on", "one", "true"]).said, "ran on the rented machine one for");
  assert.strictEqual(away(["ls dist"]).out, "dist");
  fs.rmSync(two.door, { recursive: true });
  const here = away(["--back", "a.txt", "pwd", "it's"], path.join(home, "sub"));
  assert.strictEqual(here.out, path.join(home, "sub"), here.said);
  assert.include(here.said, "this runs here. one is rented, so its provider sees what goes there. To use it: away --on one --back a.txt pwd 'it'\\''s'");
  assert.isFalse(fs.existsSync(path.join(there, home, "..", "ran")));
  const [, same] = /To use it: (.*)$/mu.exec(here.said)!;
  assert.strictEqual(spawnSync("bash", ["-c", same!], { cwd: path.join(home, "sub"), env, encoding: "utf8" }).stdout.trim(), copy("sub"));
  // One line, whatever the command is.
  assert.include(away(["echo 1\necho 2"]).said, "To use it: away --on one <the same>\n".trim());
  // Nor from a folder without Git, and it says what is needed.
  const plain = path.join(env.AWAY_PROJECTS!, "plain");
  fs.mkdirSync(plain, { recursive: true });
  assert.include(away(["true"], plain).said, "To run it on one, add --on with that name, and name what it needs with --send.");
  // It is no reason to leave a machine of the owner alone.
  overload();
  const service = serve([]);
  assert.include((await later(["true"])).said, "this machine is overloaded");
  await until(() => service.asked.length === 1);
  service.stop();
  assert.deepInclude(service.asked[0], { ask: "borrow" });
  // An older system here has a package that is not there.
  installed(path.join(there, "apt"), ["git"]);
  installed(env.AWAY_APT!, ["git", "cmake"]);
  apt("");
  assert.include(away(["--on", "one", "no-such-program"]).said, "not: cmake. If the command needs one: `away --on one sudo apt-get install -y <package>`");
});

it("says in its last line what came of it, and whether to run it again", async () => {
  const last = ({ said }: { said: string }) => said.trim().split("\n").at(-1)!;
  const itself = away(["exit 75"]);
  assert.strictEqual(itself.code, 75);
  assert.match(last(itself), /^away: ran on one for \d+ s, exit code 75\. That is from the command itself\.$/u);
  assert.match(last(away(["true"])), /^away: ran on one for \d+ s, exit code 0\.$/u);
  const nothing = away(["--send", "dist/none", "true"]);
  assert.strictEqual(nothing.code, 75);
  assert.strictEqual(nothing.said, "away: dist/none does not exist.\naway: nothing ran, and nothing here changed. Solve that and run it again, or run it without `away`.");
  const worked = away(["--back", "sub", "echo x > sub/new; ln -s x sub/link; ln -s x sub/other"]);
  assert.strictEqual(worked.code, 75);
  assert.match(last(worked), /^away: ran on one for \d+ s, exit code 0\. The command worked and need not run again, but 2 files stayed there: see above\.$/u);
  const failed = away(["--back", "sub", "ln -s x sub/more; exit 3"]);
  assert.strictEqual(failed.code, 3);
  assert.match(last(failed), /exit code 3\. That is from the command itself\. Also, \d files? stayed there: see above\.$/u);
  hostile({ packed: "echo hello" });
  const none = away(["--back", "sub", "true"]);
  assert.strictEqual(none.code, 75);
  assert.match(last(none), /The command worked and need not run again, unless you need its files, but none of its files came back: see above\.$/u);
  // Stopped from here.
  const child = spawn(process.execPath, [AWAY, "echo up; sleep 60"], { cwd: home, env });
  let said = "";
  child.stderr.on("data", (data) => (said += data));
  await new Promise((resolve) => child.stdout.on("data", resolve));
  child.kill("SIGTERM");
  assert.strictEqual(await new Promise((resolve) => child.on("close", resolve)), 143);
  assert.include(last({ said }), "nobody knows how far the command got");
  // Without another machine, a command that works says nothing more than where it runs.
  fs.rmSync(path.join(dir, "ssh_config"));
  assert.strictEqual(last(away(["exit 75"])), "away: ran here, exit code 75. That is from the command itself.");
  assert.strictEqual(away(["true"]).said.split("\n").length, 1);
});

it("fails if a program in a pipe fails, there and here, and says when one was only cut off", () => {
  const last = ({ said }: { said: string }) => said.split("\n").at(-1)!;
  // T3 Code runs a Setup action without this.
  write("t3.json", JSON.stringify({ scripts: [{ runOnWorktreeCreate: true, command: "false | true" }] }));
  assert.notInclude(away(["true"]).said, "failed with exit code");
  for (const where of ["on one for \\d+ s", "here"]) {
    const failed = away(["(echo wrong; exit 3) | tail -1"]);
    assert.deepInclude(failed, { code: 3, out: "wrong" });
    assert.match(last(failed), new RegExp(`^away: ran ${where}, exit code 3\\. That is from the command itself\\.$`, "u"));
    const cut = away(["yes | head -1"]);
    assert.deepInclude(cut, { code: 141, out: "y" });
    assert.match(last(cut), new RegExp(`^away: ran ${where}, exit code 141\\. A program was cut off because the next one in the pipe had enough, such as \`head\`\\.$`, "u"));
    // The next ones run here.
    fs.rmSync(path.join(dir, "ssh_config"), { force: true });
  }
});

it("keeps all output of a failed command whose output goes into a pipe, and names the file", async () => {
  const piped = (command: string, rest: string) => {
    const { stdout, stderr } = spawnSync("bash", ["-c", `"$0" "$1" "$2" ${rest}; echo "code \${PIPESTATUS[0]}"`, process.execPath, AWAY, command], { cwd: home, env, maxBuffer: 2 ** 28 });
    return { out: stdout.toString(), bytes: stdout, said: stderr.toString() };
  };
  const kept = () => fs.readdirSync(env.AWAY_DIR!).filter((name) => name.startsWith("output-")).map((name) => path.join(env.AWAY_DIR!, name));
  const failed = piped("seq 1000; echo wrong >&2; exit 3", "2>&1 | tail -2");
  const [file] = kept();
  const numbers = Array.from({ length: 1000 }, (_, i) => `${i + 1}\n`).join("");
  assert.match(failed.out, /^wrong\naway: ran on one for \d+ s, exit code 3\. That is from the command itself\. All its output is in \S+\.\ncode 3\n$/u);
  assert.include(failed.out, `All its output is in ${file}.\n`);
  assert.include(fs.readFileSync(file!, "utf8"), `${numbers}wrong\n`);
  // `workspace-secret` hides a key in what comes out here, and that file would have it.
  const secret = spawnSync("bash", ["-c", '"$0" "$1" "exit 3" 2>&1 | cat', process.execPath, AWAY], { cwd: home, env: { ...env, WORKSPACE_SECRET: "1" }, encoding: "utf8" });
  assert.include(secret.stdout, "exit code 3");
  assert.notInclude(secret.stdout, "All its output");
  assert.deepStrictEqual(kept(), [file]);
  // Not if it worked. What is a day old goes too.
  fs.utimesSync(file!, 0, 0);
  const worked = piped("head -c 5000000 /dev/zero; echo fine >&2", "| cat");
  assert.strictEqual(worked.bytes.length, 5_000_000 + "code 0\n".length);
  assert.include(worked.said, "fine\n");
  assert.deepStrictEqual(kept(), []);
  // Both in the file, and apart for who reads them.
  const apart = piped("echo out; echo wrong >&2; exit 3", "| cat");
  assert.strictEqual(apart.out, "out\ncode 3\n");
  assert.include(apart.said, "wrong\n");
  const both = fs.readFileSync(kept()[0]!, "utf8");
  for (const text of ["out\n", "wrong\n"]) assert.include(both, text);
  fs.rmSync(kept()[0]!);
  // A reader that has enough ends the command, as without the file. Then that is not all of its output.
  const cut = piped("yes", "| head -1");
  // The stand-in for SSH gives `yes` a socket, which can also end it with an error of its own.
  assert.match(cut.out, /^y\ncode (1|141)\n$/u);
  assert.notInclude(cut.said, "All its output");
  assert.deepStrictEqual(kept(), []);
  // Each line comes at once.
  const child = spawn("bash", ["-c", '"$0" "$1" "$2" | cat', process.execPath, AWAY, `echo first; ${waits(copy("go"))}`], { cwd: home, env });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  fs.writeFileSync(copy("go"), "");
  await new Promise((resolve) => child.on("close", resolve));
  // Without a pipe, nothing changes.
  assert.notInclude(away(["exit 3"]).said, "All its output");
  assert.deepStrictEqual(kept(), []);
});

it("puts a file beside the one that changed here, and writes nothing else", () => {
  write("dist/report.pdf", "old\n");
  fs.chmodSync(path.join(home, "dist/report.pdf"), 0o600);
  const here = (file: string, text = "here") => `echo ${text} > '${home}/${file}'`;
  const command = `echo there > dist/report.pdf; chmod +x dist/report.pdf; echo there > a.txt; echo there > sub/both; ${here("dist/report.pdf")}; ${here("a.txt")}; ${here("sub/both")}`;
  const one = away(["--send", "dist", "--back", "dist", "--back", "a.txt", "--back", "sub", command]);
  assert.strictEqual(one.code, 75);
  for (const file of ["dist/report.pdf", "a.txt", "sub/both"]) {
    assert.strictEqual(read(file) + read(`${file}.from-one`), "here\nthere\n");
    assert.include(one.said, `${file} changed here meanwhile. The one of the command is in ${file}.from-one\n`);
  }
  // It can be as private as the one here, and nothing starts it.
  assert.strictEqual(fs.statSync(path.join(home, "dist/report.pdf.from-one")).mode & 0o777, 0o600);
  assert.match(one.said, /need not run again, but 3 files came beside yours: see above\.$/u);
  assert.include(one.said, "they also go along with the next command");
  assert.strictEqual(away(["cat a.txt a.txt.from-one"]).out, "here\nthere");
  // The same result is there already. Another one gets its own name, and nothing here is ever replaced.
  for (const [text, name] of [["there", "a.txt.from-one"], ["other", "a.txt.from-one-2"]] as const) {
    const next = away(["--back", "a.txt", `echo ${text} > a.txt; ${here("a.txt", `edit-${text}`)}`]);
    assert.include(next.said, `The one of the command is in ${name}\n`);
    assert.strictEqual(read("a.txt") + read(name), `edit-${text}\n${text}\n`);
  }
  assert.strictEqual(read("a.txt.from-one"), "there\n");
  // Not through a link that has that name.
  const victim = path.join(home, "../victim");
  fs.symlinkSync(victim, path.join(home, "sub/b.txt.from-one"));
  away(["--back", "sub/b.txt", `echo there > sub/b.txt; ${here("sub/b.txt")}`]);
  assert.isFalse(fs.existsSync(victim));
  assert.strictEqual(read("sub/b.txt.from-one-2"), "there\n");
  // One that was removed here does not come back under its name.
  const gone = away(["--back", "sub/b.txt", `echo again > sub/b.txt; rm '${home}/sub/b.txt'`]);
  assert.include(gone.said, "sub/b.txt changed here meanwhile. The one of the command is in sub/b.txt.from-one-3");
  assert.isFalse(fs.existsSync(path.join(home, "sub/b.txt")));
});

it("puts nothing beside what can start programs or hold secrets, a link, or what would not come back anyway", () => {
  const files = [".env.test", ".husky/pre-commit", "dist/server.key"];
  for (const file of files) write(file, "old\n");
  write("sub/dist/cache", "old\n");
  const all = [...files, "sub/dist/cache"];
  const { code, said } = away([
    ...files.flatMap((file) => ["--send", file, "--back", file]), "--back", "sub",
    `mkdir -p sub/dist; ${all.map((file) => `echo there > ${file}; echo here > '${home}/${file}'`).join("; ")}`,
  ]);
  assert.strictEqual(code, 75);
  for (const file of files) assert.include(said, `not brought back: ${file} changed here meanwhile. To get it, first remove it here.`);
  for (const file of all) assert.strictEqual(read(file), "here\n");
  const long = "x".repeat(250);
  write(`dist/${long}`, "old\n");
  assert.include(away(["--send", "dist", "--back", "dist", `echo there > dist/${long}; echo here > '${home}/dist/${long}'`]).said, `not brought back: dist/${long} changed here meanwhile`);
  fs.rmSync(path.join(home, "sub/b.txt"));
  const link = away(["--back", "sub/b.txt", `echo there > sub/b.txt; ln -s ../a.txt '${home}/sub/b.txt'`]);
  assert.include(link.said, "sub/b.txt changed here meanwhile. To get it, first remove it here.");
  assert.strictEqual(read("a.txt"), "one\n");
  const left = fs.readdirSync(home, { recursive: true }).map(String).filter((file) => file.includes(".from-"));
  assert.deepStrictEqual(left, []);
});

it("gives a command a variable from here, and shows its value to nobody", async () => {
  // Every program that starts, on both sides, with its arguments.
  const log = path.join(home, "../programs");
  for (const name of ["ssh", "docker", "enter", "away"]) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("\n", `\nprintf '%s ' "$0" "$@" >> "${log}"; for one in "$@"; do base64 -d <<< "\${one##* }" >> "${log}" 2> /dev/null; done\n`));
  }
  const value = "s3cret 'of\nthe \u00e9 user'";
  Object.assign(env, { TOKEN: value, EMPTY: "", OTHER: "stays" });
  const { code, out, said } = away(["--env", "TOKEN", "--env=EMPTY", 'printf "%s|%s|%s" "$TOKEN" "${EMPTY-unset}" "${OTHER-unset}"']);
  // Both ends share the variables of this test, except those that the other end does not get.
  assert.strictEqual(code, 0, said);
  assert.isTrue(out.startsWith(`${value}||`), out);
  const seen = fs.readFileSync(log, "utf8");
  assert.include(seen, "TOKEN");
  assert.notInclude(seen + said, "s3cret");
  const kept = [env.AWAY_DIR!, path.join(there, "store")].flatMap((folder) => fs.readdirSync(folder, { recursive: true }).map((one) => path.join(folder, String(one))));
  for (const file of kept) if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) assert.notInclude(fs.readFileSync(file, "utf8"), "s3cret", file);
  // It can still be stopped, and brings back files.
  assert.strictEqual(away(["--env", "TOKEN", "--back", "sub", 'printf %s "$TOKEN" > sub/token']).code, 0);
  assert.strictEqual(read("sub/token"), value);
  const child = spawn(process.execPath, [AWAY, "--env", "TOKEN", "echo $$ > pid; echo up; sleep 60"], { cwd: home, env });
  await new Promise((resolve) => child.stdout.on("data", resolve));
  child.kill("SIGTERM");
  assert.strictEqual(await new Promise((resolve) => child.on("close", resolve)), 143);
  for (const [name, why] of [["TOKEN=1", "only the name"], ["", "only the name"], ["NOT_THERE", "NOT_THERE is not set here"]] as const) {
    const wrong = away(["--env", name, "touch ran"]);
    assert.strictEqual(wrong.code, 75);
    assert.include(wrong.said, why);
  }
  // Here, it has them all.
  fs.rmSync(path.join(dir, "ssh_config"));
  assert.strictEqual(away(["--env", "TOKEN", 'printf %s "$TOKEN"']).out, value);
});

it("gives a variable only to a command that names it", () => {
  // The other end has an environment of its own.
  script("docker", `shift 3; exec env -u TOKEN AWAY_PREFIX="${there}" "$@"`);
  env.TOKEN = "x";
  assert.strictEqual(away(['echo "${TOKEN-unset}"']).out, "unset");
  assert.strictEqual(away(["--env", "TOKEN", 'echo "${TOKEN-unset}"']).out, "x");
  assert.strictEqual(away(['echo "${TOKEN-unset}"']).out, "unset");
});

it("says once that a new copy without a setup may need packages", () => {
  const hint = "this copy is new, and the project has no Setup action in t3.json. Packages may have to be installed there first, with: away <install command>";
  assert.include(away(["true"]).said, hint);
  assert.notInclude(away(["true"]).said, "this copy is new");
  const plain = path.join(env.AWAY_PROJECTS!, "plain");
  fs.mkdirSync(plain, { recursive: true });
  fs.writeFileSync(path.join(plain, "a.txt"), "a");
  assert.include(away(["--send", ".", "true"], plain).said, hint);
  assert.notInclude(away(["--send", ".", "true"], plain).said, "this copy is new");
  git("worktree", "add", "-q", "../tree", "-b", "other");
  const tree = fs.realpathSync(path.join(home, "../tree"));
  fs.writeFileSync(path.join(tree, "t3.json"), JSON.stringify({ scripts: [{ runOnWorktreeCreate: true, command: "true" }] }));
  assert.notInclude(away(["true"], tree).said, "no Setup action");
  // On a rented one, only with its name.
  fs.rmSync(path.join(dir, "own"));
  git("worktree", "add", "-q", "../rented", "-b", "rented");
  assert.include(away(["--on", "one", "true"], fs.realpathSync(path.join(home, "../rented"))).said, "with: away --on one <install command>");
});

const alive = (file: string) => {
  try {
    return process.kill(Number(fs.readFileSync(file, "utf8")), 0);
  } catch {
    return false;
  }
};
const detach = (...args: string[]) => {
  const { code, out, said } = away(["--detach", ...args]);
  assert.strictEqual(code, 0, said);
  assert.match(out, /^[0-9a-f]{8}$/u);
  assert.include(said, `Get its output and outcome with \`away --wait ${out}\`. A restart of this workspace`);
  return { id: out, said };
};

/** Without a service on the owner's machine, which it would wait for. */
const statusAlone = () => {
  const { AWAY_ASKS, ...others } = env;
  const { stdout } = spawnSync(process.execPath, [AWAY, "--status"], { env: { ...others, AWAY_ASKS: `${AWAY_ASKS}-none` }, encoding: "utf8" });
  return stdout;
};

it("runs a command in the background, and gives its output and exit code to who asks later", async () => {
  env.AWAY_READY_MS = "1000";
  const { id, said } = detach("--on", "one", "echo first; until [ -e go ]; do sleep 0.1; done; echo second; exit 3");
  assert.match(said, /^away: this runs on one now\..* A restart of this workspace ends it\.$/u);
  await until(() => fs.readFileSync(path.join(env.AWAY_LOGS!, `away-${id}.log`), "utf8").includes("first"));
  const early = away(["--wait", id]);
  assert.strictEqual(early.code, 75);
  assert.match(early.said, new RegExp(`^away: it still runs on one, for \\d+ s\\. Go on with \`away --wait ${id}\`\\. Its last output:$`, "u"));
  assert.include(early.out, "first");
  assert.match(statusAlone(), new RegExp(`^${id}  runs on one for \\d+ s  echo first; until`, "mu"));
  fs.writeFileSync(copy("go"), "");
  const done = away(["--minutes", "5", "--wait", id]);
  assert.strictEqual(done.code, 3);
  assert.match(done.out, /first\nsecond\naway: ran on one for \d+ s, exit code 3\. That is from the command itself\.$/u);
  assert.deepStrictEqual(away(["--wait", id]), done);
  assert.match(statusAlone(), new RegExp(`^${id}  ended \\d+ s ago, exit code 3  echo first; until`, "mu"));
  // If nothing can run, that is known at once.
  const nothing = away(["--detach", "--send", "dist/none", "true"]);
  assert.strictEqual(nothing.code, 75);
  assert.include(nothing.said, "dist/none does not exist.\naway: nothing ran");
  assert.include(away(["--wait", "00000000"]).said, "there is no command 00000000");
  assert.strictEqual(away(["--wait"]).code, 64);
  // Without another machine, it runs here, with the variables from here. T3 Code ends what has its own ones.
  fs.rmSync(path.join(dir, "ssh_config"));
  Object.assign(env, { MINE: "a  b", T3CODE_CLAUDE_CLI: "x" });
  const here = detach('pwd; echo "$MINE ${T3CODE_CLAUDE_CLI-gone}"; exit 4');
  assert.match(here.said, /^away: this runs here now\./u);
  const ended = away(["--wait", here.id]);
  assert.strictEqual(ended.code, 4);
  assert.include(ended.out, `\n${home}\na  b gone\naway: ran here, exit code 4.`);
  // Without the user's systemd, it can end with the session.
  script("systemd-run", "exit 1");
  const plain = detach("echo done");
  assert.include(plain.said, "or the end of your session ends it.");
  assert.match(away(["--wait", plain.id]).out, /\ndone$/u);
});

it("goes on in the background when who started it is killed, also before the project is sent", async () => {
  script("ssh", `case "$*" in *git-receive-pack*) touch "${home}/../sending"; sleep 2;; esac
while [ "$1" != there ]; do shift; done; shift; exec enter "$*"`);
  for (const ready of [() => fs.existsSync(path.join(home, "../sending")), () => fs.existsSync(copy("up"))]) {
    fs.rmSync(copy("up"), { force: true });
    const child = spawn(process.execPath, [AWAY, "--detach", "touch up; sleep 2; echo done"], { cwd: home, env, detached: true });
    const id = String(await new Promise((resolve) => child.stdout.once("data", resolve))).trim();
    await until(ready);
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // The second one can have ended by itself.
    }
    const { code, out } = away(["--minutes=5", `--wait=${id}`]);
    assert.strictEqual(code, 0, out);
    assert.match(out, /done\naway: ran on one for \d+ s, exit code 0\.$/u);
  }
});

it("sends, brings back and gives variables in the background too, and keeps no value of them", () => {
  write("dist/in", "in\n");
  env.TOKEN = "s3cret";
  const { id } = detach("--send", "dist", "--back", "sub", "--env", "TOKEN", 'cat dist/in > sub/out; echo "${#TOKEN}" >> sub/out');
  const { code, out } = away(["--minutes", "5", "--wait", id]);
  assert.strictEqual(code, 0, out);
  assert.include(out, "brought back 1 changed file.");
  assert.strictEqual(read("sub/out"), "in\n6\n");
  const kept = fs.readdirSync(env.AWAY_LOGS!);
  assert.sameMembers(kept, [`away-${id}.json`, `away-${id}.log`]);
  for (const file of kept) assert.notInclude(fs.readFileSync(path.join(env.AWAY_LOGS!, file), "utf8"), "s3cret");
  // After a week, they go.
  const record = path.join(env.AWAY_LOGS!, `away-${id}.json`);
  const long = Date.now() - 8 * 24 * 3_600_000;
  fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, "utf8")), started: long, ended: long }));
  assert.notInclude(statusAlone(), id);
  const next = detach("true").id;
  assert.sameMembers(fs.readdirSync(env.AWAY_LOGS!), [`away-${next}.json`, `away-${next}.log`]);
  // It still writes in the folder of this test.
  assert.strictEqual(away(["--minutes", "5", "--wait", next]).code, 0);
});

it("stops a command in the background, there and here", async () => {
  const command = "sleep 300 & echo $! > pid; wait";
  for (const file of [copy("pid"), path.join(home, "pid")]) {
    const { id } = detach(command);
    await until(() => alive(file));
    const { code, said } = away(["--stop", id]);
    assert.deepStrictEqual([code, said], [0, `away: ${id} is stopped. See its output with \`away --wait ${id}\`.`]);
    await until(() => !alive(file));
    assert.strictEqual(away(["--wait", id]).code, 143);
    assert.include(away(["--stop", id]).said, "had ended already");
    // The next one runs here.
    fs.rmSync(path.join(dir, "ssh_config"), { force: true });
  }
});

it("says that nobody knows how far a command in the background got after a restart", async () => {
  const { id } = detach("echo $$ > pid; echo up; sleep 300");
  await until(() => alive(copy("pid")));
  const record = path.join(env.AWAY_LOGS!, `away-${id}.json`);
  process.kill(-JSON.parse(fs.readFileSync(record, "utf8")).pid, "SIGKILL");
  // Another program can have its number now.
  fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, "utf8")), pid: process.pid }));
  const { code, out, said } = away(["--wait", id]);
  assert.strictEqual(code, 75);
  assert.include(out, "up");
  assert.match(said, /^away: nobody knows how far the command got\. Nothing here changed\./u);
  assert.match(statusAlone(), new RegExp(`^${id}  was cut off  echo`, "mu"));
  // One that ran here can have changed things.
  fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, "utf8")), at: "here" }));
  assert.notInclude(away(["--wait", id]).said, "Nothing here changed");
});
