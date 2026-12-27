/** The parts of Docker in a workspace that need no container. With a real one, it is in disk.test.ts. */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { makeAsks } from "../src/asks.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import { HELPER_RECIPE } from "../src/image.ts";
import { placeIn } from "../src/Saves.ts";
import dockerfile from "../image/Dockerfile" with { type: "text" };

const root = fs.mkdtempSync(path.join(os.tmpdir(), "helper-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** Two folders: the volumes beside the images, as before 0.19.0, and those on the disk of the workspace. */
const place = (name: string) => {
  const [from, to] = [path.join(root, name, "images/volumes"), path.join(root, name, "disk")];
  fs.mkdirSync(from, { recursive: true });
  fs.mkdirSync(to);
  const add = (volume: string, text: string, where = from) => {
    fs.mkdirSync(path.join(where, volume, "_data/deep"), { recursive: true });
    fs.writeFileSync(path.join(where, volume, "_data/deep/file"), text, { mode: 0o640 });
    fs.symlinkSync("/etc/passwd", path.join(where, volume, "_data/link"));
    fs.linkSync(path.join(where, volume, "_data/deep/file"), path.join(where, volume, "_data/same"));
  };
  /** After `first`. No test can see what a real `sync` does, and that waits for all that others write. */
  const run = (first = "") => {
    const { signal, status, stdout } = spawnSync("bash", ["-c", `sync() { true; }\n${first}\n${WorkspaceContainers.takeAlong(from, to)}`], { encoding: "utf8" });
    return { signal, status, stdout };
  };
  /** Kills it before command number `at`. */
  const killed = (at: number) => run(`set -T; count=0; trap '[ $((count++)) != ${at} ] || kill -9 $$' DEBUG`).signal !== null;
  // Without the mark, which can stay on the disk after a stop.
  const list = (where = to) => spawnSync("find . -mindepth 1 ! -name .roamspace -printf '%p %y %m %n %T@ %l\\n' | grep -v '^[^ ]* d ' | sort; find . -name file | sort | xargs -d '\\n' cat", { cwd: where, shell: true, encoding: "utf8" }).stdout;
  const read = (...files: string[]) => files.map((file) => fs.readFileSync(path.join(to, file), "utf8"));
  return { from, to, add, run, killed, list, read };
};

it("takes volumes along once, and loses nothing if it is killed before any of its commands", { timeout: 300_000 }, () => {
  let at = 0;
  for (; ; at += 1) {
    const one = place(`kill-${at}`);
    one.add("db", "a database");
    // Docker makes none like this, but an agent can.
    one.add("-rf", "with a strange name");
    fs.writeFileSync(path.join(one.from, "metadata.db"), "labels");
    const before = one.list(one.from);
    const isKilled = one.killed(at);
    // The next start of the workspace, and all after it.
    for (const _ of [1, 2]) assert.strictEqual(one.run().status, 0, `command ${at}`);
    assert.strictEqual(one.list(), before, `command ${at}`);
    assert.deepStrictEqual(fs.readdirSync(one.from), ["metadata.db"], `command ${at}`);
    if (!isKilled) {
      assert.isFalse(fs.existsSync(path.join(one.to, "db/.roamspace")));
      break;
    }
  }
  assert.isAbove(at, 30);
});

it("keeps both volumes if another machine made one with the same name, also after a copy that stopped", { timeout: 300_000 }, () => {
  for (let at = 0; ; at += 1) {
    const one = place(`both-${at}`);
    one.add("db", "older");
    fs.writeFileSync(path.join(one.from, "metadata.db"), "older");
    const isKilled = one.killed(at);
    // The workspace went on elsewhere from an older save, and made one of its own there.
    fs.rmSync(one.to, { recursive: true });
    const isLeft = fs.existsSync(path.join(one.from, "db"));
    one.add("db", "newer", one.to);
    fs.writeFileSync(path.join(one.to, "metadata.db"), "newer");
    if (at % 2 === 1) one.killed(at);
    assert.strictEqual(one.run().status, 0);
    // If it was gone, the first disk had all of it.
    assert.deepStrictEqual(fs.readdirSync(one.to), ["db", ...(isLeft ? ["db.old-1"] : []), "metadata.db"], `command ${at}`);
    if (isLeft) assert.deepStrictEqual(one.read("db.old-1/_data/same"), ["older"]);
    assert.deepStrictEqual(one.read("db/_data/same", "metadata.db"), ["newer", "newer"], `command ${at}`);
    // With the labels of the other one, so nothing deletes it.
    assert.strictEqual(fs.readFileSync(path.join(one.from, "metadata.db"), "utf8"), "older");
    if (!isKilled) break;
  }
});

it("goes on with a copy that another machine changed since", () => {
  const one = place("same");
  one.add("db", "older");
  one.add("db", "newer", one.to);
  for (const where of [one.from, one.to]) fs.writeFileSync(path.join(where, "db/.roamspace"), "a mark\n");
  assert.strictEqual(one.run().status, 0);
  assert.deepStrictEqual([fs.readdirSync(one.from), fs.readdirSync(one.to), ...one.read("db/_data/same")], [[], ["db"], "newer"]);
});

it("deletes no volume before its copy is on the disk for sure", () => {
  const one = place("sync");
  one.add("db", "a database");
  // The first one that fails is that of the mark, then of the copy, then of its name.
  for (let good = 0; good < 5; good += 1) {
    const { status } = one.run(`good=${good}; sync() { [ $((good--)) -gt 0 ]; }`);
    if (status === 0) break;
    assert.strictEqual(fs.readFileSync(path.join(one.from, "db/_data/same"), "utf8"), "a database", `after ${good}`);
    // Also the next time.
    assert.strictEqual(one.run("sync() { return 1; }").status, 1);
    assert.strictEqual(fs.readFileSync(path.join(one.from, "db/_data/same"), "utf8"), "a database", `after ${good}`);
  }
  assert.strictEqual(one.run().status, 0);
  assert.deepStrictEqual([fs.readdirSync(one.from), fs.readdirSync(one.to)], [[], ["db"]]);
});

it("leaves room for the other workspaces, and what it could not copy takes none", () => {
  const one = place("full");
  one.add("db", "a database");
  const never = "cp() { case $* in *--reflink=always*) return 1 ;; *) echo copied; command cp \"$@\" ;; esac; }";
  const only = (free: number) => `df() { printf 'Avail\\n${free}\\n'; }`;
  const small = one.run(`${never}; ${only(1024 * 1024)}`);
  assert.strictEqual(small.status, 1);
  assert.match(small.stdout, /^The volume db from before 0\.19\.0 needs \d+ MB .*only 1024 MB/u);
  assert.notInclude(small.stdout, "copied");
  // Others can fill the disk meanwhile.
  const { status, stdout } = one.run('cp() { case $* in *--reflink=always*) return 1 ;; esac; command cp "$@"; echo "No space left on device" >&2; return 1; }');
  assert.strictEqual(status, 1);
  assert.include(stdout, "The volume db from before 0.19.0 cannot be copied");
  assert.deepStrictEqual(fs.readdirSync(one.to), []);
  assert.strictEqual(fs.readFileSync(path.join(one.from, "db/_data/same"), "utf8"), "a database");
  // On the same file system, the copy shares its room.
  assert.strictEqual(one.run(`cp() { [ "$1" != --reflink=always ] || shift; command cp "$@"; }; ${only(1)}`).status, 0);
  assert.deepStrictEqual(one.read("db/_data/same"), ["a database"]);
});

it("follows no link that an agent left, and stops if it cannot get there", () => {
  const outside = path.join(root, "outside");
  fs.mkdirSync(path.join(outside, "db/_data"), { recursive: true });
  const linked = place("linked");
  fs.rmdirSync(linked.from);
  fs.symlinkSync(outside, linked.from);
  assert.strictEqual(linked.run().status, 0);
  const inner = place("inner");
  fs.symlinkSync(path.join(outside, "db"), path.join(inner.from, "db"));
  assert.strictEqual(inner.run().status, 0);
  assert.deepStrictEqual([...fs.readdirSync(linked.to), ...fs.readdirSync(inner.to)], []);
  assert.deepStrictEqual(fs.readdirSync(outside), ["db"]);
  for (const command of ["cd", "rm"]) {
    const one = place(`no-${command}`);
    one.add("db", "a database");
    assert.strictEqual(one.run(`${command}() { return 1; }`).status, 1);
    assert.deepStrictEqual([fs.readdirSync(one.from), fs.readdirSync(one.to)], [["db"], []]);
  }
});

it.effect("says what a machine misses for Docker, without trying each time, and looks again later", () =>
  Effect.gen(function* () {
    const machine = path.join(root, "machine");
    fs.mkdirSync(path.join(machine, "dev/net"), { recursive: true });
    const [asked, known] = [[] as string[], { runtime: "runc", helper: "absent", log: "" }];
    const runner = Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (one: ProcessRunner.ProcessInput) =>
        Effect.sync(() => {
          const line = one.args!.join(" ");
          asked.push(line);
          const stdout = line.startsWith("info") ? known.runtime : line.startsWith("ps") ? `roamspace-x\trunning\n${known.helper === "absent" ? "" : `roamspace-x-docker\t${known.helper}`}` : line.startsWith("logs") ? known.log : "";
          if (line.startsWith("rm")) known.helper = "absent";
          if (line.startsWith("run -d")) known.helper = "running";
          return { code: 0, stdout, stderr: "" };
        }),
    } as unknown as ProcessRunner.ProcessRunner["Service"]);
    const built = yield* Layer.build(
      WorkspaceContainers.layer({
        ...{ engine: ["podman"], dns: [], loginFile: "", asks: makeAsks(path.join(machine, "asks")), user: "1000:1000", root: machine },
        ...{ buildDir: path.join(machine, "image"), helperDir: path.join(machine, "docker"), programsDir: machine },
      }).pipe(Layer.provide(runner)),
    );
    const containers = Context.get(built, WorkspaceContainers.WorkspaceContainers);
    assert.include((yield* Effect.flip(containers.prepareDocker)).message, "sudo apt-get install crun");
    const count = asked.length;
    known.runtime = "crun";
    assert.include((yield* Effect.flip(containers.prepareDocker)).message, "crun");
    assert.lengthOf(asked, count, "it does not look every ten seconds");
    yield* TestClock.adjust("5 minutes");
    assert.include((yield* Effect.flip(containers.prepareDocker)).message, "sudo modprobe tun");
    fs.writeFileSync(path.join(machine, "dev/net/tun"), "");
    yield* TestClock.adjust("5 minutes");
    yield* containers.prepareDocker;

    // One that runs and never gets ready is told too, but not stopped: it can still be copying.
    const [slow, slowTmp] = [path.join(machine, "slow"), path.join(machine, "slow-tmp")];
    fs.mkdirSync(slowTmp);
    const attachSlow = containers.attachDocker({ id: "x", directory: slow, tmp: slowTmp });
    assert.deepStrictEqual([yield* attachSlow, yield* attachSlow], ["starting", "starting"]);
    yield* TestClock.adjust("5 minutes");
    assert.include((yield* Effect.flip(attachSlow)).message, "not ready after five minutes");
    assert.strictEqual(known.helper, "running");
    fs.writeFileSync(path.join(slowTmp, "docker.sock"), "");
    assert.strictEqual(yield* attachSlow, "ready");
    known.helper = "absent";

    // One that ends again and again is started less and less often, and its problem stays known.
    const [directory, tmp] = [path.join(machine, "disk"), path.join(machine, "tmp")];
    fs.mkdirSync(tmp);
    const attach = containers.attachDocker({ id: "x", directory, tmp });
    assert.strictEqual(yield* attach, "starting");
    assert.isTrue(fs.existsSync(path.join(directory, "volumes")));
    let starts = 0;
    for (let step = 0; step < 60; step += 1, yield* TestClock.adjust("10 seconds")) {
      if (known.helper === "running") [known.helper, known.log, starts] = ["exited", "no room", starts + 1];
      assert.include((yield* Effect.flip(attach)).message, "no room");
    }
    assert.isAtLeast(starts, 3);
    assert.isAtMost(starts, 8);
    yield* TestClock.adjust("5 minutes");
    yield* Effect.exit(attach);
    fs.writeFileSync(path.join(tmp, "docker.sock"), "");
    assert.strictEqual(yield* attach, "ready");
    // Never the one with its images.
    assert.isTrue(asked.filter((line) => line.startsWith("rm")).every((line) => line === "rm -f -v roamspace-x-docker" || line.startsWith("rm -v")));
    assert.isFalse(asked.some((line) => line.startsWith("volume rm")));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("`docker` in a workspace waits for the engine, or says what is wrong", async () => {
  const at = (name: string) => path.join(root, name);
  const script = fs.readFileSync("image/docker.sh", "utf8").replace("/opt/roamspace/docker/docker", at("real")).replace("/tmp/docker.sock", at("docker.sock")).replace("/run/away/out/docker", at("state"));
  fs.writeFileSync(at("docker"), script, { mode: 0o755 });
  fs.writeFileSync(at("real"), '#!/bin/sh\necho "real $*"\n', { mode: 0o755 });
  const run = (state: string | null, ...args: string[]) => {
    if (state === null) fs.rmSync(at("state"), { force: true });
    else fs.writeFileSync(at("state"), `${state}\n`);
    const { stdout, stderr, status } = spawnSync(at("docker"), args, { encoding: "utf8", env: { ...process.env, DOCKER_HOST: `unix://${at("docker.sock")}` } });
    return [status, `${stdout}${stderr}`.trim()];
  };
  assert.deepStrictEqual(run("off", "--version"), [0, "real --version"]);
  // Such as in a container on a machine that lends.
  assert.deepStrictEqual(run(null, "ps", "-a"), [0, "real ps -a"]);
  assert.include(String(run("off", "ps")[1]), "Docker is off in this workspace");
  assert.deepStrictEqual(run("Docker does not work in this workspace. It needs crun.", "ps"), [1, "Docker does not work in this workspace. It needs crun."]);
  // It becomes ready while it waits.
  const later = spawnSync("bash", ["-c", `echo starting > "$1"; (sleep 1; python3 -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$2") & "$3" ps; wait`, "sh", at("state"), at("docker.sock"), at("docker")], { encoding: "utf8", env: { ...process.env, DOCKER_HOST: `unix://${at("docker.sock")}` } });
  assert.strictEqual(later.stdout, "real ps\n");
});

it("has the same version of Docker inside and beside a workspace", () => {
  const [inside, beside] = [dockerfile, HELPER_RECIPE.Dockerfile].map((text) => /docker:([\d.]+)-/u.exec(text)?.[1]);
  assert.isDefined(inside);
  assert.strictEqual(inside, beside);
});

it("finds the files of a volume in a save, under the name that Docker gives them", () => {
  assert.strictEqual(placeIn({ whole: true }, "/images/volumes/db/_data/x"), "/volumes/db/_data/x");
  assert.strictEqual(placeIn({ whole: true }, "/images/volumes-of-mine"), "/system/images/volumes-of-mine");
  assert.isUndefined(placeIn({ whole: false }, "/images/volumes/db"));
});
