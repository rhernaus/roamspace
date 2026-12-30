/** With real btrfs disks. Without the ones that `test/snapshot.sh` makes, this does nothing. */
import { type ChildProcessWithoutNullStreams, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as NodeFS from "node:fs";
import { DatabaseSync } from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as WorkspaceContents from "../src/Contents.ts";
import * as WorkspaceMachine from "../src/Machine.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import * as T3 from "../src/t3.ts";

const disk = process.env.SNAPSHOT_DISK;
/** Where only root may delete subvolumes, as usual. */
const strict = process.env.SNAPSHOT_DISK_STRICT;

const live = WorkspaceContents.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, ProcessRunner.layer)));

const onDisk = (name: string, test: (contents: WorkspaceContents.WorkspaceContents["Service"], state: string, stage: string) => Effect.Effect<void, unknown>) =>
  it.live.skipIf(disk === undefined)(name, () =>
    Effect.gen(function* () {
      const contents = yield* WorkspaceContents.WorkspaceContents;
      const root = NodeFS.mkdtempSync(`${disk}/test-`);
      const [state, stage] = [`${root}/state`, `${root}/stage`];
      yield* contents.create(state);
      yield* test(contents, state, stage);
    }).pipe(Effect.provide(live)),
  );

onDisk("tells how much room a disk gives, without what another one shares with it", (contents, state, stage) =>
  Effect.gen(function* () {
    const MB = 1024 ** 2;
    for (const name of ["shared", "own"]) {
      NodeFS.writeFileSync(`${state}/${name}`, randomBytes(8 * MB));
      yield* contents.sync(state);
      if (name === "shared") yield* contents.snapshot(state, stage);
    }
    assert.approximately(((yield* contents.frees([state])) ?? -1) / MB, 8, 1);
    assert.isUndefined(yield* contents.frees([`${state}-gone`]));
  }),
);

onDisk("a snapshot has everything, and goes without root", (contents, state, stage) =>
  Effect.gen(function* () {
    assert.strictEqual(NodeFS.statSync(state).mode & 0o777, 0o700);
    for (const folder of ["claude", "code", "closed"]) NodeFS.mkdirSync(`${state}/${folder}`);
    for (const file of ["claude/.credentials.json", "claude/history", "code/a", "closed/b", "locked"]) NodeFS.writeFileSync(`${state}/${file}`, file);
    NodeFS.linkSync(`${state}/code/a`, `${state}/code/b`);
    const own = `${state}-own`;
    NodeFS.mkdirSync(own);
    NodeFS.chmodSync(`${state}/locked`, 0);
    NodeFS.chmodSync(`${state}/closed`, 0o500);

    yield* contents.snapshot(state, stage);
    NodeFS.writeFileSync(`${state}/code/a`, "later");
    assert.strictEqual(NodeFS.readFileSync(`${stage}/code/b`, "utf8"), "code/a");
    assert.isTrue(NodeFS.existsSync(`${stage}/claude/.credentials.json`));
    assert.isTrue(NodeFS.existsSync(`${stage}/claude/history`));
    // By these, the next save knows what did not change.
    const [here, there] = [state, stage].map((one) => NodeFS.lstatSync(`${one}/claude/history`));
    assert.deepStrictEqual([there!.ino, there!.ctimeMs, there!.mtimeMs], [here!.ino, here!.ctimeMs, here!.mtimeMs]);
    assert.isTrue(yield* contents.drop(stage));
    assert.isFalse(NodeFS.existsSync(stage));
    assert.isFalse(yield* contents.drop(own));
    assert.isTrue(NodeFS.existsSync(own));
  }),
);

/**
 * What a program in another workspace can do: it only needs any folder on this disk, and guesses the number. The kernel
 * allows it, but the command `btrfs` first looks up something that only root may see.
 */
const DELETE_BY_NUMBER = `
import fcntl, os, struct, sys
ask = bytearray(4096)
struct.pack_into("=qQQ", ask, 0, 0, 0, 16)
struct.pack_into("=Q", ask, 56, int(sys.argv[2]))
try: fcntl.ioctl(os.open(sys.argv[1], os.O_RDONLY), 0x5000943F, ask, True)
except PermissionError: sys.exit(3)
`;
const deleteByNumber = (from: string, number: string) => spawnSync("python3", ["-c", DELETE_BY_NUMBER, from, number]).status;

onDisk("a program in one workspace cannot delete the files of another", (contents, state) =>
  Effect.gen(function* () {
    const states = `${state}-others`;
    NodeFS.mkdirSync(states);
    const victim = `${states}/one`;
    for (const isProtected of [false, true]) {
      yield* contents.protect(states, "open");
      yield* contents.create(victim);
      NodeFS.writeFileSync(`${victim}/work`, "work");
      if (isProtected) yield* contents.protect(states);
      const number = execFileSync("btrfs", ["inspect-internal", "rootid", victim], { encoding: "utf8" }).trim();
      // The first time shows that this is a real attack.
      assert.strictEqual(deleteByNumber(state, number), isProtected ? 3 : 0);
      assert.strictEqual(NodeFS.existsSync(`${victim}/work`), isProtected);
    }
  }),
);

it.live.skipIf(strict === undefined)("where this user cannot delete a snapshot, it says which option is missing, and leaves nothing", () =>
  Effect.gen(function* () {
    const contents = yield* WorkspaceContents.WorkspaceContents;
    const parent = NodeFS.mkdtempSync(`${strict}/test-`);
    assert.include((yield* Effect.flip(contents.canCreate(parent))).message, "user_subvol_rm_allowed is missing");
    assert.deepStrictEqual(NodeFS.readdirSync(parent), []);
  }).pipe(Effect.provide(live)),
);

it.live.skipIf(strict === undefined)("roamspace doctor sees the missing option too, and names the disk", () =>
  Effect.gen(function* () {
    const home = NodeFS.mkdtempSync(`${strict}/home-`);
    NodeFS.mkdirSync(`${home}/workspaces`);
    NodeFS.writeFileSync(`${home}/machine.json`, JSON.stringify({ name: "here", engine: ["true"], dns: [] }));
    NodeFS.writeFileSync(`${home}/storage.json`, JSON.stringify({ endpoint: "https://s3.example.com", bucket: "b", prefix: "p", region: "auto", accessKeyId: "id", secretAccessKey: "secret" }));
    const { noDisk, disks } = yield* WorkspaceMachine.WorkspaceMachine.pipe(
      Effect.flatMap(({ facts }) => facts),
      Effect.provide(WorkspaceMachine.layer({ home }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerFetch, ProcessRunner.layer)))),
    );
    assert.include(noDisk, "user_subvol_rm_allowed is missing");
    assert.deepInclude(disks[0], { at: strict!, has: ["workspaces", "settings"] });
  }),
);

onDisk("notices a subvolume inside, which a snapshot leaves out", (contents, state, stage) =>
  Effect.gen(function* () {
    for (const folder of ["cache", "code"]) {
      NodeFS.mkdirSync(`${state}/${folder}`);
      execFileSync("btrfs", ["subvolume", "create", `${state}/${folder}/inner`]);
      NodeFS.writeFileSync(`${state}/${folder}/inner/work`, "work");
      yield* contents.snapshot(state, stage);
      const seen = yield* Effect.result(contents.mustBeWhole(stage));
      assert.strictEqual(seen._tag === "Failure" ? seen.failure.message : "", folder === "cache" ? "" : "A save would miss the btrfs subvolume code/inner.");
      assert.isTrue(yield* contents.drop(stage));
    }
  }),
);

onDisk("does not pass a snapshot where it may not look", (contents, state, stage) =>
  Effect.gen(function* () {
    NodeFS.mkdirSync(`${state}/closed`);
    yield* contents.snapshot(state, stage);
    NodeFS.chmodSync(`${stage}/closed`, 0);
    assert.include((yield* Effect.flip(contents.mustBeWhole(stage))).message, "Could not read all of the workspace");
    // As the root of this user's containers, it may.
    if (spawnSync("podman", ["unshare", "true"]).status === 0) yield* contents.mustBeWhole(stage, ["podman", "unshare"]);
    assert.isTrue(yield* contents.drop(stage));
  }),
);

onDisk("can be used if snapshots work, and a snapshot fails loudly if not", (contents, state, stage) =>
  Effect.gen(function* () {
    const parent = NodeFS.mkdtempSync(`${disk}/test-`);
    yield* contents.canCreate(parent);
    assert.deepStrictEqual(NodeFS.readdirSync(parent), []);
    NodeFS.mkdirSync(`${state}/plain`);
    for (const [from, to] of [[`${state}/plain`, stage], [state, `${state}/none/stage`]] as const)
      assert.include((yield* Effect.flip(contents.snapshot(from, to))).message, "Could not make a snapshot");
  }),
);

/** These programs print one sign for each thing that they made. Gives a wait until there are so many, for five minutes at most. */
const madeBy = (...writers: ReadonlyArray<ChildProcessWithoutNullStreams>) => {
  let made = 0;
  for (const { stdout } of writers) stdout.on("data", ({ length }: Buffer) => void (made += length));
  return Effect.fnUntraced(function* (least: number) {
    for (const end = performance.now() + 300_000; made < least; yield* Effect.sleep("50 millis")) {
      for (const { exitCode, signalCode } of writers) assert.deepStrictEqual([exitCode, signalCode], [null, null], "a program that writes has ended");
      assert.isBelow(performance.now(), end, `they made only ${made} of ${least}`);
    }
  });
};

onDisk("a snapshot has no file that was written and renamed as an empty one", (contents, state, stage) =>
  Effect.gen(function* () {
    // As Git does it, without a sync. Without `flushoncommit`, nearly each snapshot has some.
    const writers = Array.from({ length: 4 }, (_, i) =>
      spawn(process.execPath, [
        "-e",
        `const fs = require("node:fs");
         const pause = new Int32Array(new SharedArrayBuffer(4));
         for (let i = 0; ; i++) {
           const folder = process.argv[1] + "/" + Math.floor(i / 1000);
           fs.mkdirSync(folder, { recursive: true });
           fs.writeFileSync(folder + "/new", "x".repeat(5000));
           fs.renameSync(folder + "/new", folder + "/" + i);
           fs.writeSync(1, ".");
           if (i % 4 === 0) Atomics.wait(pause, 0, 0, 1);
         }`,
        `${state}/${i}`,
      ]),
    );
    const made = madeBy(...writers);
    try {
      let seen = 0;
      for (let round = 0; round < 6; round += 1) {
        yield* made(seen + 1000);
        yield* contents.snapshot(state, stage);
        const names = execFileSync("find", [stage, "-type", "f", "!", "-name", "new", "-printf", "%s\n"], { encoding: "utf8", maxBuffer: 1 << 28 }).trim().split("\n");
        assert.isAbove(names.length, seen);
        assert.deepStrictEqual(names.filter((size) => size === "0"), []);
        seen = names.length;
        assert.isTrue(yield* contents.drop(stage));
      }
    } finally {
      for (const writer of writers) writer.kill("SIGKILL");
    }
  }),
);

onDisk("puts the pieces of the thread database together, and changes nothing else", (contents, state) =>
  Effect.gen(function* () {
    // A new workspace has none.
    yield* contents.gather(state);
    const file = [state, ...T3.DATABASE].join("/");
    NodeFS.mkdirSync(file.replace(/\/[^/]+$/u, ""), { recursive: true });
    const pieces = () => {
      execFileSync("sync", ["-f", state]);
      return Number(/(\d+) extents? found/u.exec(execFileSync("filefrag", [file], { encoding: "utf8" }))![1]);
    };
    NodeFS.writeFileSync(file, randomBytes(4096 * 2000));
    execFileSync("sync", ["-f", state]);
    const open = NodeFS.openSync(file, "r+");
    try {
      for (let page = 0; page < 2000; page += 2) NodeFS.writeSync(open, randomBytes(4096), 0, 4096, page * 4096);
      assert.isAbove(pieces(), 1000);
      const [before, { mtimeMs, ctimeMs }] = [NodeFS.readFileSync(file), NodeFS.statSync(file)];
      // T3 Code has it open too.
      yield* contents.gather(state);
      assert.isBelow(pieces(), 100);
      assert.isTrue(before.equals(NodeFS.readFileSync(file)));
      const after = NodeFS.statSync(file);
      assert.deepStrictEqual([after.mtimeMs, after.ctimeMs], [mtimeMs, ctimeMs]);
    } finally {
      NodeFS.closeSync(open);
    }
  }),
);

onDisk("a snapshot during writes has an intact database", (contents, state, stage) =>
  Effect.gen(function* () {
    const file = [state, ...T3.DATABASE].join("/");
    NodeFS.mkdirSync(file.replace(/\/[^/]+$/u, ""), { recursive: true });
    const writer = spawn(process.execPath, [
      "-e",
      `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
       db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; CREATE TABLE a (b); CREATE TABLE c (d)");
       const pause = new Int32Array(new SharedArrayBuffer(4));
       for (;; Atomics.wait(pause, 0, 0, 1)) {
         db.exec("BEGIN; INSERT INTO a VALUES (randomblob(9000)); INSERT INTO c VALUES (randomblob(9000)); COMMIT");
         require("node:fs").writeSync(1, ".");
       }`,
      file,
    ]);
    const made = madeBy(writer);
    try {
      const count = (at: string) => {
        const db = new DatabaseSync([at, ...T3.DATABASE].join("/"));
        try {
          return db.prepare("SELECT (SELECT count(*) FROM a) AS a, (SELECT count(*) FROM c) AS c").get() as { a: number; c: number };
        } finally {
          db.close();
        }
      };
      let before = 0;
      for (let round = 0; round < 5; round += 1) {
        yield* made(before + 50);
        yield* contents.snapshot(state, stage);
        yield* contents.check(stage);
        const { a, c } = count(stage);
        assert.strictEqual(a, c);
        assert.isAbove(a, before);
        before = a;
        assert.isTrue(yield* contents.drop(stage));
      }
    } finally {
      writer.kill("SIGKILL");
    }
  }),
);
