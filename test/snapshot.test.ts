/** With real btrfs disks. Without the ones that `test/snapshot.sh` makes, this does nothing. */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as NodeFS from "node:fs";
import { DatabaseSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as WorkspaceContents from "../src/Contents.ts";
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

onDisk("a snapshot has everything but the agents' own sign-ins, and goes without root", (contents, state, stage) =>
  Effect.gen(function* () {
    assert.isTrue(yield* contents.canSnapshot(state));
    assert.strictEqual(NodeFS.statSync(state).mode & 0o777, 0o700);
    for (const folder of ["claude", "codex", "code", "closed"]) NodeFS.mkdirSync(`${state}/${folder}`);
    for (const file of ["claude/.credentials.json", "claude/history", "code/a", "closed/b", "locked"]) NodeFS.writeFileSync(`${state}/${file}`, file);
    NodeFS.linkSync(`${state}/code/a`, `${state}/code/b`);
    // A link must not lead to a sign-in of this machine itself.
    const own = `${state}-own`;
    NodeFS.mkdirSync(own);
    NodeFS.writeFileSync(`${own}/auth.json`, "own");
    NodeFS.rmdirSync(`${state}/codex`);
    NodeFS.symlinkSync(own, `${state}/codex`);
    NodeFS.chmodSync(`${state}/locked`, 0);
    NodeFS.chmodSync(`${state}/closed`, 0o500);

    assert.isTrue(yield* contents.snapshot(state, stage));
    NodeFS.writeFileSync(`${state}/code/a`, "later");
    assert.strictEqual(NodeFS.readFileSync(`${stage}/code/b`, "utf8"), "code/a");
    assert.isFalse(NodeFS.existsSync(`${stage}/claude/.credentials.json`));
    assert.isTrue(NodeFS.existsSync(`${stage}/claude/history`));
    assert.isTrue(NodeFS.existsSync(`${state}/claude/.credentials.json`));
    assert.strictEqual(NodeFS.readFileSync(`${own}/auth.json`, "utf8"), "own");
    // By these, the next save knows what did not change.
    const [here, there] = [state, stage].map((one) => NodeFS.lstatSync(`${one}/claude/history`));
    assert.deepStrictEqual([there!.ino, there!.ctimeMs, there!.mtimeMs], [here!.ino, here!.ctimeMs, here!.mtimeMs]);
    assert.deepStrictEqual(yield* contents.unreadable(stage), [`${stage}/locked`]);
    assert.isFalse(yield* contents.hasGaps(stage));
    assert.isTrue(yield* contents.drop(stage));
    assert.isFalse(NodeFS.existsSync(stage));
    assert.isFalse(yield* contents.drop(own));
    assert.isTrue(NodeFS.existsSync(own));
  }),
);

onDisk("a project's own file stays in the snapshot, also behind a link in the place of an agent's folder", (contents, state, stage) =>
  Effect.gen(function* () {
    NodeFS.mkdirSync(`${state}/project`);
    NodeFS.writeFileSync(`${state}/project/auth.json`, "project");
    NodeFS.symlinkSync("project", `${state}/codex`);
    assert.isTrue(yield* contents.snapshot(state, stage));
    assert.strictEqual(NodeFS.readFileSync(`${stage}/project/auth.json`, "utf8"), "project");
    assert.isTrue(yield* contents.drop(stage));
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

it.live.skipIf(strict === undefined)("where this user cannot delete a snapshot, a workspace gets a plain folder", () =>
  Effect.gen(function* () {
    const contents = yield* WorkspaceContents.WorkspaceContents;
    const state = `${NodeFS.mkdtempSync(`${strict}/test-`)}/state`;
    yield* contents.create(state);
    assert.isFalse(yield* contents.canSnapshot(state));
    assert.deepStrictEqual(NodeFS.readdirSync(state), []);
    assert.strictEqual(NodeFS.statSync(state).mode & 0o777, 0o700);
  }).pipe(Effect.provide(live)),
);

onDisk("notices a subvolume inside, which a snapshot leaves out", (contents, state, stage) =>
  Effect.gen(function* () {
    NodeFS.mkdirSync(`${state}/cache`);
    execFileSync("btrfs", ["subvolume", "create", `${state}/cache/inner`]);
    assert.isTrue(yield* contents.snapshot(state, stage));
    assert.isFalse(yield* contents.hasGaps(stage));
    assert.isTrue(yield* contents.drop(stage));
    NodeFS.mkdirSync(`${state}/code`);
    execFileSync("btrfs", ["subvolume", "create", `${state}/code/inner`]);
    NodeFS.writeFileSync(`${state}/code/inner/work`, "work");
    assert.isTrue(yield* contents.snapshot(state, stage));
    assert.isTrue(yield* contents.hasGaps(stage));
    assert.isTrue(yield* contents.drop(stage));
  }),
);

onDisk("a folder that is no subvolume, and a place that is taken, give no snapshot", (contents, state, stage) =>
  Effect.gen(function* () {
    NodeFS.mkdirSync(`${state}/plain`);
    assert.isFalse(yield* contents.canSnapshot(`${state}/plain`));
    NodeFS.writeFileSync(stage, "");
    assert.isFalse(yield* contents.snapshot(state, stage));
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
       for (;; Atomics.wait(pause, 0, 0, 1)) db.exec("BEGIN; INSERT INTO a VALUES (randomblob(9000)); INSERT INTO c VALUES (randomblob(9000)); COMMIT");`,
      file,
    ]);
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
        yield* Effect.sleep("400 millis");
        assert.isTrue(yield* contents.snapshot(state, stage));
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
