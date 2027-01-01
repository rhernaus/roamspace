/** What `pkill` and `killall` stop in a workspace. All programs here have a name that nothing else on this machine has. */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, beforeEach, it } from "@effect/vitest";

// The system keeps 15 signs of a name.
let name = "";
let folder = "";
const started: number[] = [];
const at = (one: string) => path.join(folder, one);
beforeEach(() => {
  name = `x${randomBytes(6).toString("hex")}`;
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "pkill-"));
  // Not a copy of `sleep`: that of Ubuntu 26.04 does not work with another name. This waits without a program of its own.
  fs.writeFileSync(at(name), `#!/bin/bash\nread -t 300 <> "${at("wait")}"\n`, { mode: 0o755 });
  spawnSync("mkfifo", [at("wait")]);
  for (const one of ["pkill", "killall"]) fs.writeFileSync(at(one), fs.readFileSync("image/pkill.sh"), { mode: 0o755 });
});
afterEach(() => {
  for (const pid of started.splice(0)) if (isThere(pid)) process.kill(pid, "SIGKILL");
  fs.rmSync(folder, { recursive: true, force: true });
});
/** One that ended, and that nobody asked about yet, is gone too. */
const isThere = (pid: number) => {
  try {
    return !/\) [ZX] /u.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};
const until = async (isSo: () => boolean) => {
  for (const end = performance.now() + 300_000; !isSo(); await new Promise((resolve) => setTimeout(resolve, 20))) assert.isBelow(performance.now(), end);
};
/** Right after its start, nobody may read the environment of a program yet. */
const isReady = (pid: number) => {
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim() === name && fs.readFileSync(`/proc/${pid}/environ`).length > 0;
  } catch {
    return false;
  }
};
const envOf = (thread?: string) => {
  const { T3CODE_THREAD_ID: _, OPENCODE_SESSION_ID: __, ...env } = process.env;
  return { ...env, AWAY_ASKS: folder, ...(thread === undefined ? {} : { T3CODE_THREAD_ID: thread }) };
};
/** A program of this thread, or of none. `above` is the command line of what started it. Without that, whoever started it is gone. */
const start = async (thread?: string, above = "") => {
  const file = at(`pid-${randomBytes(4).toString("hex")}`);
  const script = `"${at(name)}" 300 & echo $! > "${file}.new"; mv "${file}.new" "${file}"${above === "" ? "" : "; wait"}`;
  const child = spawn("setsid", ["bash", "-c", script, ...(above === "" ? [] : [above])], { env: envOf(thread), stdio: "ignore" });
  if (above !== "") started.push(child.pid!);
  await until(() => fs.existsSync(file));
  const pid = Number(fs.readFileSync(file, "utf8"));
  started.push(pid);
  await until(() => isReady(pid));
  return pid;
};
const run = (thread: string | undefined, tool: string, ...args: string[]) => {
  const { stdout, stderr, status } = spawnSync(at(tool), args, { env: envOf(thread), encoding: "utf8" });
  return { out: stdout.trim(), errors: stderr.trim(), status };
};

it.each(["pkill", "killall"])("%s stops what its own thread started, and says what it left alone", async (tool) => {
  const [mine, other, t3, ours, nobody] = [
    await start("one"),
    await start("two"),
    await start(undefined, "/state/home/t3 serve --host 127.0.0.1 --port 3773"),
    await start(undefined, "/opt/roamspace/lib/upkeep always"),
    await start(),
  ];
  const { errors, status } = run("one", tool, name);
  assert.strictEqual(status, 0, errors);
  await until(() => !isThere(mine) && !isThere(nobody));
  assert.deepStrictEqual([other, t3, ours].map(isThere), [true, true, true]);
  for (const [pid, whose] of [[other, "another thread"], [t3, "T3 Code"], [ours, "roamspace"]]) assert.include(errors, `${name} (${pid}) of ${whose}`);
  assert.include(errors, "ask the user first, and then add --all");
  // Nothing of this thread is left.
  assert.strictEqual(run("one", tool, name).status, 1);
  assert.deepStrictEqual([other, t3, ours].map(isThere), [true, true, true]);
  // The ordinary one.
  assert.deepStrictEqual(run("one", tool, "--all", name), { out: "", errors: "", status: 0 });
  await until(() => ![other, t3, ours].some(isThere));
});

it("is the ordinary one for the service of the screens", async () => {
  const other = await start("two");
  const script = `"${at("pkill")}" ${name}; exit $?`;
  const { status, stderr } = spawnSync("bash", ["-c", script, "/opt/roamspace/bin/screens", "serve"], { env: envOf(), encoding: "utf8" });
  assert.deepStrictEqual([status, stderr], [0, ""]);
  await until(() => !isThere(other));
});

it("leaves the tools for the screen of the same agent alone", async () => {
  // The script has the command line that they have.
  const child = spawn("bash", ["-c", `exec -a "${name}" bash -c 'exec 3<> <(:); read -t 300 -u 3' /usr/local/bin/screens tools`], { env: envOf("one"), stdio: "ignore" });
  started.push(child.pid!);
  await until(() => fs.readFileSync(`/proc/${child.pid}/cmdline`, "utf8").startsWith(name));
  const { errors, status } = run("one", "pkill", "-f", `^${name}`);
  assert.strictEqual(status, 1);
  assert.include(errors, `(${child.pid}) of roamspace`);
  assert.isTrue(isThere(child.pid!));
});

it("knows the sessions of OpenCode, which have no ID of a thread", async () => {
  const sessionOf = async (session: string) => {
    const child = spawn(at(name), ["300"], { env: { ...envOf(), OPENCODE_SESSION_ID: session }, stdio: "ignore" });
    started.push(child.pid!);
    await until(() => isReady(child.pid!));
    return child.pid!;
  };
  const [mine, other, thread] = [await sessionOf("ses_1"), await sessionOf("ses_2"), await start("one")];
  const { stderr, status } = spawnSync(at("pkill"), [name], { env: { ...envOf(), OPENCODE_SESSION_ID: "ses_1" }, encoding: "utf8" });
  assert.strictEqual(status, 0, stderr);
  await until(() => !isThere(mine));
  assert.deepStrictEqual([other, thread].map(isThere), [true, true]);
});

it("a command that has the name in it does not end itself", async () => {
  const mine = await start("one");
  const script = `: ${name}; "${at("pkill")}" -f ${name}; echo "goes on: $?"`;
  const { stdout, stderr } = spawnSync("bash", ["-c", script], { env: envOf("one"), encoding: "utf8" });
  assert.strictEqual(stdout.trim(), "goes on: 0", stderr);
  await until(() => !isThere(mine));
});

it("is the ordinary one where there are no other agents, as on a machine that lends", async () => {
  const [other, ours] = [await start("two"), await start(undefined, "/opt/roamspace/bin/start-lent")];
  const { stderr, status } = spawnSync(at("pkill"), [name], { env: { ...envOf("one"), AWAY_ASKS: at("none") }, encoding: "utf8" });
  assert.deepStrictEqual([status, stderr], [0, ""]);
  await until(() => ![other, ours].some(isThere));
});

it("stops nothing of others, however a signal is written", async () => {
  const other = await start("two");
  for (const args of [["--"], ["-9", "--"], ["-9q"], ["-s9"], ["-sKILL"], ["-KILL"], ["-s", "KILL"], ["-9", "-q"]]) {
    run("one", "killall", ...args, name);
    assert.isTrue(isThere(other), args.join(" "));
  }
});

it("lets whoever logged in with SSH stop their own programs", async () => {
  const mine = await start(undefined, "/opt/roamspace/tailscale/tailscaled --tun=userspace-networking");
  const { status, errors } = run(undefined, "pkill", name);
  assert.deepStrictEqual([status, errors], [0, ""]);
  await until(() => !isThere(mine));
});

it("takes the options of the real ones", async () => {
  const begin = async () => {
    const child = spawn(at(name), ["300"], { env: envOf("one"), stdio: "ignore" });
    started.push(child.pid!);
    await until(() => isReady(child.pid!));
    return { pid: child.pid!, signal: new Promise((resolve) => child.on("exit", (_, signal) => resolve(signal))) };
  };
  for (const [tool, args, signal] of [
    ["pkill", ["-9", "-x", name], "SIGKILL"],
    ["pkill", ["-KILL", name], "SIGKILL"],
    ["pkill", ["--signal", "INT", "-f", `${name} 300`], "SIGINT"],
    ["pkill", ["--signal=SIGUSR1", "-u", String(process.getuid!()), name], "SIGUSR1"],
    ["pkill", ["-n", "-P", String(process.pid), name], "SIGTERM"],
    ["pkill", ["-kill", name], "SIGKILL"],
    ["pkill", ["-hup", "-fn", name], "SIGHUP"],
    ["killall", ["-s", "HUP", name], "SIGHUP"],
    ["killall", ["-sKILL", name], "SIGKILL"],
    ["killall", ["-s9", name], "SIGKILL"],
    ["killall", ["-9q", name], "SIGKILL"],
    ["killall", ["-qw", name], "SIGTERM"],
    ["killall", ["-9", "--", name], "SIGKILL"],
    ["pkill", ["-INT", "-f", "--", `${name} 300`], "SIGINT"],
    ["killall", ["-9", "-q", name], "SIGKILL"],
    ["killall", ["-w", name], "SIGTERM"],
  ] as const) {
    const one = await begin();
    const { status, errors } = run("one", tool, ...args);
    assert.deepStrictEqual([status, errors, await one.signal], [0, "", signal], `${tool} ${args.join(" ")}`);
  }
  const { pid, signal } = await begin();
  assert.strictEqual(run("one", "pkill", "-ef", `${name} 300`).out, `${name} killed (pid ${pid})`);
  assert.strictEqual(await signal, "SIGTERM");
  await begin();
  assert.strictEqual(run("one", "pkill", "-c", name).out, "1");
  // Nothing fits, and a mistake.
  await until(() => spawnSync("pgrep", [name]).status === 1);
  assert.deepStrictEqual(run("one", "pkill", name), { out: "", errors: "", status: 1 });
  assert.deepStrictEqual(run("one", "pkill", "-cx", name), { out: "0", errors: "", status: 1 });
  assert.include(run("one", "killall", name).errors, "no process found");
  assert.strictEqual(run("one", "pkill").status, 2);
  assert.match(run("one", "pkill", "--version").out, /procps/u);
});
