/** The parts of Docker in a workspace that need no container. With a real one, it is in disk.test.ts. */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
  const run = (first = "", shell = "sh") => {
    const { signal, status, stdout } = spawnSync(shell, ["-c", `sync() { true; }\n${first}\n${WorkspaceContainers.takeAlong(from, to)}`], { encoding: "utf8" });
    return { signal, status, stdout };
  };
  /** Kills it before command number `at`. */
  const killed = (at: number) => run(`set -T; count=0; trap '[ $((count++)) != ${at} ] || kill -9 $$' DEBUG`, "bash").signal !== null;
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
  // The first one that fails is that of the mark, then of the copy, then of its name.
  for (const good of [0, 1, 2]) {
    const one = place(`sync-${good}`);
    one.add("db", "a database");
    assert.strictEqual(one.run(`good=${good}; sync() { good=$((good - 1)); [ $good -ge 0 ]; }`).status, 1);
    assert.strictEqual(fs.readFileSync(path.join(one.from, "db/_data/same"), "utf8"), "a database", `after ${good}`);
    // Also the next time.
    assert.strictEqual(one.run("sync() { return 1; }").status, 1);
    assert.strictEqual(fs.readFileSync(path.join(one.from, "db/_data/same"), "utf8"), "a database", `after ${good}`);
    assert.strictEqual(one.run().status, 0);
    assert.deepStrictEqual([fs.readdirSync(one.from), fs.readdirSync(one.to)], [[], ["db"]]);
  }

  // Only a loss of power would show it if one of these was missing, or came later.
  const order = place("order");
  order.add("db", "a database");
  fs.writeFileSync(path.join(order.from, "metadata.db"), "labels");
  const told = path.join(root, "order/log");
  const tell = `tell() { echo "$*" >> ${told}; }; sync() { tell sync "$@"; }; mv() { tell mv "$@"; command mv "$@"; }; rm() { tell rm "$@"; command rm "$@"; }`;
  assert.strictEqual(order.run(tell).status, 0);
  const log = fs.readFileSync(told, "utf8").replaceAll(order.to, "disk").trim().split("\n");
  assert.deepStrictEqual(log.filter((line) => !/^rm .*\.(?:next|try)$/u.test(line)), [
    // First the list with the labels, because without volumes nobody would miss it.
    "sync -f disk/.next",
    "mv -T disk/.next disk/metadata.db",
    // The mark, before there is a copy.
    "mv -T ./db/.new ./db/.roamspace",
    "sync -f .",
    // The copy, and then its name.
    "sync -f disk/.next",
    "mv -T disk/.next disk/db",
    "sync -f disk",
    // Only then the old one goes, and that is sure before the copy loses its mark.
    "mv -T ./db .gone",
    "sync -f .",
    "rm -rf .gone disk/db/.roamspace",
  ]);
});

it("leaves room for the other workspaces, and what it could not copy takes none", () => {
  const one = place("full");
  one.add("db", "a database");
  const never = "cp() { case $* in *--reflink=always*) return 1 ;; *) echo copied; command cp \"$@\" ;; esac; }";
  const only = (free: number) => `df() { printf 'Avail\\n${free}\\n'; }`;
  const small = one.run(`${never}; ${only(1024 * 1024)}`);
  assert.strictEqual(small.status, 1);
  assert.match(small.stdout, /^The volume db from before 0\.19\.0 needs 1 MB on the disk of the workspace, and all that are left need 1 MB\. .*only 1024 MB/u);
  assert.notInclude(small.stdout, "copied");
  // Others can fill the disk meanwhile.
  const { status, stdout } = one.run('cp() { case $* in *--reflink=always*) return 1 ;; esac; command cp "$@"; echo "No space left on device" >&2; return 1; }');
  assert.strictEqual(status, 1);
  assert.include(stdout, "The volume db from before 0.19.0 cannot be copied");
  assert.deepStrictEqual(fs.readdirSync(one.to), []);
  assert.strictEqual(fs.readFileSync(path.join(one.from, "db/_data/same"), "utf8"), "a database");
  // On the same file system, the copy shares its room.
  assert.strictEqual(one.run(`cp() { case "$1 $2" in "--reflink=always "*) shift ;; "-a --reflink=always") shift 2; set -- -a "$@" ;; esac; command cp "$@"; }; ${only(1)}`).status, 0);
  assert.deepStrictEqual(one.read("db/_data/same"), ["a database"]);

  // The list with the labels is small, and Docker starts without old volumes, however full the disk is.
  const list = place("list");
  fs.writeFileSync(path.join(list.from, "metadata.db"), "labels");
  assert.strictEqual(list.run(`${never}; ${only(5)}`).status, 0);
  assert.deepStrictEqual(list.read("metadata.db"), ["labels"]);
  // It is there before the volumes, so a stop between them cannot leave it behind.
  list.add("db", "a database");
  fs.rmSync(path.join(list.to, "metadata.db"));
  assert.strictEqual(list.run(`${never}; ${only(5)}`).status, 1);
  assert.deepStrictEqual(fs.readdirSync(list.to), ["metadata.db"]);

  // An agent can give a folder any name, and what cannot be measured is not small.
  const odd = place("odd");
  odd.add("a\n5 b", "a database");
  assert.strictEqual(odd.run(`${never}; ${only(1024 * 1024 + 900)}`).status, 0);
  assert.deepStrictEqual(odd.read("a\n5 b/_data/same"), ["a database"]);
  const unknown = place("unknown");
  unknown.add("db", "a database");
  const { status: failed, stdout: why } = unknown.run(`${never}; du() { return 1; }`);
  assert.strictEqual(failed, 1);
  assert.include(why, "cannot be measured");
  assert.deepStrictEqual([fs.readdirSync(unknown.from), fs.readdirSync(unknown.to)], [["db"], []]);

  // One small file can share its room, and the volume not. Then it is a copy as any other.
  const partly = place("partly");
  partly.add("db", "a database");
  const some = 'cp() { case "$*" in *.try*) shift ;; *--reflink=always*) command cp -a "$3" "$4"; return 1 ;; esac; command cp "$@"; }';
  assert.strictEqual(partly.run(`${some}; ${only(5)}`).status, 1);
  assert.deepStrictEqual(fs.readdirSync(partly.to), []);
  assert.strictEqual(partly.run(some).status, 0);
  assert.deepStrictEqual(partly.read("db/_data/same"), ["a database"]);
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

/** Lets everything go on until it is so. What is really read and written needs moments that no clock here has. */
const step = Effect.fnUntraced(function* (isSo: () => boolean, by: Duration.Input = 0) {
  for (let count = 0; count < 2000 && !isSo(); count += 1) {
    yield* TestClock.adjust(by);
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 2)));
  }
  assert.isTrue(isSo());
});

/** A machine with a pretend engine. Each `containers` is another process on it. */
const withMachine = <A, E>(
  name: string,
  use: (it: {
    readonly containers: WorkspaceContainers.WorkspaceContainers["Service"];
    readonly another: WorkspaceContainers.WorkspaceContainers["Service"];
    /** What the engine was asked. */
    readonly asked: string[];
    readonly known: { runtime: string; store: string; image: boolean; workspace: string; helper: string; log: string; run: number; says: string; volume: string; during: Effect.Effect<unknown> };
    readonly file: (...names: string[]) => string;
    /** Docker in this workspace, for one start of it. */
    readonly attach: (claim?: string) => Effect.Effect<string>;
    readonly open: Effect.Effect<void>;
    readonly close: Effect.Effect<void>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const file = (...names: string[]) => path.join(root, name, ...names);
    fs.mkdirSync(file("tmp"), { recursive: true });
    fs.mkdirSync(file("dev/net"), { recursive: true });
    fs.writeFileSync(file("dev/net/tun"), "");
    const asked: string[] = [];
    const known = { runtime: "crun", store: "", image: true, workspace: "running", helper: "absent", log: "", run: 0, says: "copying", volume: "", during: Effect.void as Effect.Effect<unknown> };
    const runner = Layer.succeed(ProcessRunner.ProcessRunner, {
      run: ({ args }: ProcessRunner.ProcessInput) =>
        Effect.gen(function* () {
          const line = args.join(" ");
          asked.push(line);
          const answer = (stdout: string, code = 0) => ({ code, stdout, stderr: code === 0 ? "" : "no such image" });
          if (line.startsWith("info")) return answer(`${known.runtime}\t${known.store}`);
          if (line.startsWith("ps")) return answer([["roamspace-x", known.workspace, "1"], ["roamspace-x-docker", known.helper, `h${known.run}`]].filter(([, state]) => state !== "absent").map((one) => one.join("\t")).join("\n"));
          if (line.startsWith("logs")) return answer(known.log);
          if (line.startsWith("exec")) return answer(known.says);
          if (line.startsWith("image inspect")) return answer("", known.image ? 0 : 1);
          if (line.startsWith("volume ls")) return answer(known.volume);
          if (line.startsWith("unshare sh")) return answer(spawnSync("sh", args.slice(2), { encoding: "utf8" }).stdout);
          if (/^(?:build|run -d)/u.test(line)) yield* known.during;
          if (line.startsWith("build")) known.image = true;
          if (line.startsWith("rm")) known.helper = "absent";
          if (line.startsWith("run -d") && !known.image) return answer("", 125);
          if (line.startsWith("run -d")) Object.assign(known, { helper: "running", says: "copying", run: known.run + 1 });
          return answer("");
        }),
    } as unknown as ProcessRunner.ProcessRunner["Service"]);
    const process = Effect.map(
      Layer.build(
        WorkspaceContainers.layer({
          ...{ engine: ["podman"], dns: [], loginFile: "", asks: makeAsks(file("asks")), user: "1000:1000", root: file() },
          ...{ buildDir: file("image"), helperDir: file("docker"), programsDir: file() },
        }).pipe(Layer.provide(runner)),
      ),
      Context.get(WorkspaceContainers.WorkspaceContainers),
    );
    const containers = yield* process;
    const socket = net.createServer();
    return yield* use({
      containers,
      another: yield* process,
      ...{ asked, known, file },
      attach: (claim = "first") => Effect.match(containers.attachDocker({ id: "x", claim, directory: file("disk"), tmp: file("tmp") }), { onSuccess: (how) => how, onFailure: ({ message }) => message }),
      open: Effect.promise(() => new Promise<void>((resolve) => void socket.listen(file("tmp/docker.sock"), resolve))),
      close: Effect.promise(() => new Promise<void>((resolve) => void socket.close(() => resolve()))),
    }).pipe(Effect.ensuring(Effect.sync(() => void socket.close())));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("says what a machine misses for Docker, without trying each time, and looks again later", () =>
  withMachine("misses", ({ containers, known, asked, file }) =>
    Effect.gen(function* () {
      const problem = Effect.map(Effect.flip(containers.prepareDocker), ({ message }) => message);
      known.runtime = "runc";
      fs.rmSync(file("dev/net/tun"));
      assert.include(yield* problem, "sudo apt-get install crun");
      const count = asked.length;
      known.runtime = "crun";
      assert.include(yield* problem, "crun");
      assert.lengthOf(asked, count, "it does not look every ten seconds");
      yield* TestClock.adjust("5 minutes");
      assert.include(yield* problem, "sudo modprobe tun");
      fs.writeFileSync(file("dev/net/tun"), "");
      // Nothing is free there.
      Object.assign(known, { image: false, store: "/proc" });
      yield* TestClock.adjust("5 minutes");
      assert.include(yield* problem, "needs 2 GB on the disk of Podman, and /proc has only 0 MB free");
      assert.isFalse(asked.some((line) => line.startsWith("build")), "nothing is downloaded in vain");
      known.store = root;
      yield* TestClock.adjust("5 minutes");
      // Someone cleared its lock meanwhile.
      known.during = Effect.sync(() => fs.rmSync(file("docker.lock"), { recursive: true }));
      yield* containers.prepareDocker;
      assert.isTrue(known.image);
    }),
  ),
);

it.effect("two processes get Docker once, and leave alone what containers have as their own files", () =>
  withMachine("two", ({ containers, another, known, asked, file }) =>
    Effect.gen(function* () {
      known.image = false;
      const go = yield* Deferred.make<void>();
      known.during = Deferred.await(go);
      const builds = () => asked.filter((line) => line.startsWith("build")).length;
      const first = yield* Effect.forkChild(containers.prepareDocker);
      const second = yield* Effect.forkChild(another.prepareDocker);
      const impatient = yield* Effect.forkChild(another.prepareDocker.pipe(Effect.timeoutOption("10 seconds")));
      yield* step(() => builds() > 0);
      // Whoever waits for the other one can stop.
      yield* TestClock.adjust("10 seconds");
      assert.isTrue(Option.isNone(yield* Fiber.join(impatient)));
      yield* Deferred.succeed(go, undefined);
      yield* step(() => second.pollUnsafe() !== undefined, "1 second");
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.strictEqual(builds(), 1);

      const passwd = file("docker/passwd");
      const { ino } = fs.statSync(passwd);
      yield* containers.attachDocker({ id: "x", claim: "first", directory: file("disk"), tmp: file("tmp") });
      assert.deepInclude(fs.statSync(passwd), { ino });
      // Another version wrote other ones. A container that has them keeps them as they are.
      fs.writeFileSync(passwd, "older");
      const held = fs.openSync(passwd, "r");
      known.helper = "absent";
      yield* containers.attachDocker({ id: "x", claim: "second", directory: file("disk"), tmp: file("tmp") });
      assert.strictEqual(fs.readFileSync(held, "utf8"), "older");
      fs.closeSync(held);
      assert.include(fs.readFileSync(passwd, "utf8"), "docker:x:1000");
      assert.deepStrictEqual(fs.readdirSync(file("docker")).filter((one) => one.includes("-")), []);
    }),
  ),
);

it.effect("Docker is ready when it answers at a socket of its own", () =>
  withMachine("socket", ({ attach, known, asked, file, open }) =>
    Effect.gen(function* () {
      const starts = () => asked.filter((line) => line.startsWith("run -d")).length;
      known.workspace = "stopped";
      assert.deepStrictEqual([yield* attach(), starts()], ["starting", 0]);
      known.workspace = "running";
      const socket = file("tmp/docker.sock");
      // Whatever is there, it says nothing, and does not stay.
      for (const make of [() => fs.symlinkSync("/", socket), () => fs.writeFileSync(socket, ""), () => fs.mkdirSync(socket)]) {
        known.helper = "absent";
        fs.rmSync(socket, { recursive: true, force: true });
        make();
        assert.strictEqual(yield* attach(), "starting");
        assert.strictEqual(asked.findLast((line) => line.startsWith("unshare")), `unshare rm -rf ${socket}`);
        known.says = "ready";
        assert.strictEqual(yield* attach(), "starting");
      }
      assert.isTrue(fs.existsSync(file("disk/volumes")));
      fs.rmSync(socket, { recursive: true });
      // It makes that before it can do anything, and it can still fail.
      yield* open;
      known.says = "silent";
      assert.strictEqual(yield* attach(), "starting");
      known.says = "ready";
      assert.deepStrictEqual([yield* attach(), yield* attach()], ["ready", "ready"]);
      const looks = asked.filter((line) => line.startsWith("exec")).length;
      yield* attach();
      assert.lengthOf(asked.filter((line) => line.startsWith("exec")), looks, "not each ten seconds");
      assert.strictEqual(starts(), 3);
      // Never the volume with its images.
      assert.isTrue(asked.filter((line) => line.startsWith("rm")).every((line) => line === "rm -f -v roamspace-x-docker"));
      assert.isFalse(asked.some((line) => line.startsWith("volume rm")));
    }),
  ),
);

it.effect("leaves a Docker alone that is slow, and starts one again that lost its socket or never answers", () =>
  withMachine("lost", ({ attach, known, asked, open, close }) =>
    Effect.gen(function* () {
      const starts = () => asked.filter((line) => line.startsWith("run -d")).length;
      yield* attach();
      // Large volumes, and then a machine that is busy. Each can take a while.
      yield* attach();
      yield* TestClock.adjust("20 minutes");
      assert.include(yield* attach(), "copying volumes from before 0.19.0 for more than five minutes");
      known.says = "silent";
      assert.strictEqual(yield* attach(), "starting");
      yield* TestClock.adjust("4 minutes");
      assert.deepStrictEqual([yield* attach(), starts()], ["starting", 1]);
      yield* open;
      known.says = "ready";
      assert.strictEqual(yield* attach(), "ready");

      // An agent emptied `/tmp`. The first time, `docker` there just waits a moment.
      yield* close;
      known.says = "silent";
      assert.deepStrictEqual([yield* attach(), starts(), yield* attach()], ["starting", 2, "starting"]);
      // Something does that again and again, so this counts as any other failure.
      let lost = 0;
      for (const end = (yield* Clock.currentTimeMillis) + 600_000; (yield* Clock.currentTimeMillis) < end; yield* TestClock.adjust("10 seconds")) {
        if (known.helper === "running" && known.says === "copying") {
          yield* open;
          known.says = "ready";
          assert.strictEqual(yield* attach(), "ready");
          yield* close;
          known.says = "silent";
          lost += 1;
        }
        assert.include(yield* attach(), "its socket in /tmp was gone");
      }
      assert.isAtLeast(lost, 3);
      assert.isAtMost(lost, 8);

      // This process did not see it answer, as after a restart of the service.
      const before = starts();
      assert.strictEqual(yield* attach("second"), "starting");
      known.says = "silent";
      yield* TestClock.adjust("5 minutes");
      Object.assign(known, { log: "no kernel module" });
      assert.match(yield* attach("second"), /did not answer for five minutes\. no kernel module$/u);
      assert.strictEqual(starts(), before + 1);

      // A command started it again meanwhile. That one is new, and did nothing wrong.
      yield* open;
      known.says = "ready";
      assert.strictEqual(yield* attach("third"), "ready");
      yield* close;
      Object.assign(known, { run: known.run + 1, says: "copying" });
      assert.deepStrictEqual([yield* attach("third"), starts()], ["starting", before + 1]);
    }),
  ),
);

it.effect("starts a Docker that ends again and again less and less often, until the workspace starts again", () =>
  withMachine("ends", ({ containers, attach, known, asked, open, close }) =>
    Effect.gen(function* () {
      const starts = () => asked.filter((line) => line.startsWith("run -d")).length;
      const end = { helper: "exited", log: "no room\n[rootlesskit:child ] error: command [sh /tmp/start] exited: exit status 1\n[rootlesskit:parent] error: child exited: exit status 1" };
      const fails = Effect.gen(function* () {
        for (let step = 0; step < 60; step += 1, yield* TestClock.adjust("10 seconds")) {
          if (known.helper === "running" && step > 0) {
            // It has its socket, and then misses something. The problem stays known meanwhile.
            assert.match(yield* attach(), /^[^.]*it starts again now\. Before that, it stopped\. no room$/u);
            yield* open;
            known.says = "silent";
            assert.match(yield* attach(), /it stopped\. no room$/u);
            // Also one that is ready for a moment each time.
            known.says = "ready";
            assert.strictEqual(yield* attach(), "ready");
            yield* close;
          }
          Object.assign(known, end);
          assert.match(yield* attach(), /it stopped\. no room$/u);
        }
      });
      assert.strictEqual(yield* attach(), "starting");
      yield* fails;
      assert.isAtLeast(starts(), 3);
      assert.isAtMost(starts(), 8);
      known.helper = "absent";
      const before = starts();
      assert.include(yield* attach(), "no room");
      assert.deepStrictEqual([yield* attach("second"), starts()], ["starting", before + 1], "a restart tries at once");

      // Once it goes well for a while, a problem is a new one.
      Object.assign(known, end);
      yield* attach("second");
      yield* open;
      known.says = "ready";
      for (const _ of [1, 2]) assert.strictEqual(yield* attach("second"), "ready"), yield* TestClock.adjust("5 minutes");
      yield* close;
      known.says = "silent";
      assert.strictEqual(yield* attach("second"), "starting");

      // Someone removed its image.
      Object.assign(known, { helper: "absent", image: false });
      yield* containers.prepareDocker;
      known.image = false;
      assert.include(yield* attach("third"), "no such image");
      yield* containers.prepareDocker;
      assert.isTrue(known.image);
      assert.strictEqual(yield* attach("fourth"), "starting");
    }),
  ),
);

it.effect("an engine that does not answer holds up saves for a minute at most", () =>
  withMachine("slow", ({ attach, known, asked }) =>
    Effect.gen(function* () {
      known.during = Effect.never;
      const done = yield* Effect.forkChild(attach());
      yield* step(() => done.pollUnsafe() !== undefined, "1 second");
      assert.include(yield* Fiber.join(done), "more than a minute");
      const over = yield* Clock.currentTimeMillis;
      assert.isAtMost(over, 90_000);
      // The pause comes after it, or most of the time nobody could save.
      const tries = () => asked.filter((line) => line.startsWith("run -d")).length;
      known.during = Effect.void;
      yield* TestClock.adjust("9 seconds");
      assert.include(yield* attach(), "more than a minute");
      assert.strictEqual(tries(), 1);
    }),
  ),
);

it.effect("finds volumes from before 0.19.0 without Docker, and follows no link", () =>
  withMachine("left", ({ containers, known, asked, file }) =>
    Effect.gen(function* () {
      const left = containers.leftVolumes("x");
      assert.deepStrictEqual(yield* left, []);
      assert.lengthOf(asked, 1, "one that never had Docker here leaves as fast as before");
      // The images of one that has it, and what a stop can leave.
      known.volume = file("images");
      fs.mkdirSync(file("images/volumes/.gone/_data"), { recursive: true });
      fs.writeFileSync(file("images/volumes/metadata.db"), "labels");
      assert.deepStrictEqual(yield* left, []);
      for (const one of ["db/_data", "-rf/_data", "no-volume"]) fs.mkdirSync(file("images/volumes", one), { recursive: true });
      fs.symlinkSync(file("images/volumes/db"), file("images/volumes/link"));
      assert.deepStrictEqual((yield* left).toSorted(), ["-rf", "db"]);
      fs.renameSync(file("images/volumes"), file("elsewhere"));
      fs.symlinkSync(file("elsewhere"), file("images/volumes"));
      assert.deepStrictEqual(yield* left, []);
    }),
  ),
);

it("`docker` in a workspace waits for the engine, or says what is wrong", async () => {
  const at = (name: string) => path.join(root, name);
  const script = fs.readFileSync("image/docker.sh", "utf8").replace("/opt/roamspace/docker/docker", at("real")).replace("/tmp/docker.sock", at("docker.sock")).replace("/run/away/out/docker", at("state"));
  fs.writeFileSync(at("docker"), script, { mode: 0o755 });
  // Only `ps` and `run` need the engine, and `run` can also fail for another reason.
  fs.writeFileSync(at("real"), '#!/bin/sh\necho "real $*"\ncase "$*" in *ps*) exit 1 ;; *run*) exit 125 ;; esac\n', { mode: 0o755 });
  const ours = `unix://${at("docker.sock")}`;
  const run = (state: string | null, ...args: string[]) => {
    if (state === null) fs.rmSync(at("state"), { force: true });
    else fs.writeFileSync(at("state"), `${state}\n`);
    // It gives up at once, so that a test which waits in vain ends.
    const { stdout, stderr, status } = spawnSync(at("docker"), args, { encoding: "utf8", timeout: 10_000, env: { ...process.env, DOCKER_HOST: args.includes("elsewhere") ? "ssh://elsewhere" : ours } });
    return [status, `${stdout}${stderr}`.trim()];
  };
  assert.deepStrictEqual(run("off", "--version"), [0, "real --version"]);
  // Such as in a container on a machine that lends.
  assert.deepStrictEqual(run(null, "ps", "-a"), [1, "real ps -a"]);
  const broken = "Docker does not work in this workspace. It needs crun.";
  assert.match(String(run("off", "ps")), /^1,real ps\nDocker is off in this workspace\./u);
  assert.deepStrictEqual(run(broken, "--log-level", "debug", "--tls", "run", "-c", "5"), [125, `real --log-level debug --tls run -c 5\n${broken}`]);
  // Much of it needs no engine.
  for (const state of ["off", broken])
    for (const text of ["context ls", "compose config", "buildx version", "build --help"]) assert.deepStrictEqual(run(state, ...text.split(" ")), [0, `real ${text}`]);
  // It says nothing about another engine, and never waits for one.
  for (const state of ["off", "starting", broken])
    for (const text of ["--context other ps", "--context=other ps", "-c other ps", "--debug -H ssh://other ps", "--config x --host=ssh://other ps", "ps elsewhere"])
      assert.deepStrictEqual(run(state, ...text.split(" ")), [1, `real ${text}`]);
  // It becomes ready while it waits.
  const later = spawnSync("bash", ["-c", `echo starting > "$1"; (sleep 1; python3 -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$2") & "$3" ps; wait`, "sh", at("state"), at("docker.sock"), at("docker")], { encoding: "utf8", env: { ...process.env, DOCKER_HOST: `unix://${at("docker.sock")}` } });
  assert.strictEqual(later.stdout, "real ps\n");
  assert.strictEqual(later.stderr, "");
});

it("has the same version of Docker inside and beside a workspace", () => {
  const [inside, beside] = [dockerfile, HELPER_RECIPE.Dockerfile].map((text) => /docker:([\d.]+)-/u.exec(text)?.[1]);
  assert.isDefined(inside);
  assert.strictEqual(inside, beside);
});

it("finds the files of a volume in a save, under the name that Docker gives them", () => {
  assert.strictEqual(placeIn({ whole: true }, "/images/volumes/db/_data/x"), "/volumes/db/_data/x");
  assert.strictEqual(placeIn({ whole: true }, "/images/volumes"), "/volumes");
  assert.strictEqual(placeIn({ whole: true }, "/images/volumes-of-mine"), "/system/images/volumes-of-mine");
  assert.isUndefined(placeIn({ whole: false }, "/images/volumes/db"));
});
