/** With the real programs. */
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as WorkspaceContents from "../src/Contents.ts";
import { staysInside } from "../src/Contents.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import * as T3 from "../src/t3.ts";

const withContents = <E>(
  test: (contents: WorkspaceContents.WorkspaceContents["Service"], root: string) => Effect.Effect<void, E, FileSystem.FileSystem>,
  runner = ProcessRunner.layer,
) =>
  Effect.gen(function* () {
    const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    yield* test(yield* WorkspaceContents.WorkspaceContents, root);
  }).pipe(Effect.scoped, Effect.provide(WorkspaceContents.layer.pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, runner)))));

it.live("says what a machine without btrfs needs, and leaves nothing behind", () =>
  withContents((contents, root) =>
    Effect.gen(function* () {
      for (const attempt of [contents.create(`${root}/one`), contents.canCreate(root)])
        assert.include((yield* Effect.flip(attempt)).message, "A disk with btrfs");
      assert.deepStrictEqual(yield* (yield* FileSystem.FileSystem).readDirectory(root), []);
    }),
  ),
);

it.live("knows which folders share a disk, and where that is", () =>
  withContents((contents, root) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${root}/closed`, { mode: 0o100 });
      // Otherwise it cannot be cleaned up.
      yield* Effect.addFinalizer(() => Effect.ignore(fs.chmod(`${root}/closed`, 0o700)));
      const [one, two, other] = yield* Effect.all([contents.disk(root), contents.disk(`${root}/closed`), contents.disk("/proc")]);
      assert.strictEqual(one.id, two.id);
      assert.isTrue(root.startsWith(one.at));
      assert.isAbove(one.free, 0);
      assert.strictEqual(other.at, "/proc");
      assert.notStrictEqual(other.id, one.id);
      assert.include((yield* Effect.flip(contents.disk(`${root}/none`))).message, "Could not look at the disk");
    }).pipe(Effect.scoped),
  ),
);

it.live("touches nothing of this machine through a link in a workspace", () =>
  withContents((contents, root) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // What this machine has of its own, such as a T3 Code outside any workspace.
      const [own, workspace] = [`${root}/own`, `${root}/workspace`];
      const secret = [...T3.SECRETS, `${T3.CONNECT_SECRETS[0]}.bin`].join("/");
      const file = T3.DATABASE.join("/");
      for (const one of [secret, file]) yield* fs.makeDirectory(`${own}/${one}`.replace(/\/[^/]+$/u, ""), { recursive: true });
      yield* fs.writeFileString(`${own}/${secret}`, "secret");
      const db = new DatabaseSync(`${own}/${file}`);
      db.exec("CREATE TABLE orchestration_v2_projection_runs (status)");
      db.close();
      const before = yield* fs.readFile(`${own}/${file}`);
      for (const link of ["t3", "t3/userdata"]) {
        const at = `${workspace}-${link.length}`;
        yield* fs.makeDirectory(`${at}/${link}`.replace(/\/[^/]+$/u, ""), { recursive: true });
        yield* fs.symlink(`${own}/${link}`, `${at}/${link}`);
        for (const look of [Effect.asVoid(contents.runs(at)), contents.check(at), contents.separateHistory(at, 2), contents.forgetAddresses(at)])
          yield* Effect.flip(look);
        assert.isFalse(staysInside(at, `${at}/${file}`));
      }
      assert.strictEqual(yield* fs.readFileString(`${own}/${secret}`), "secret");
      assert.deepStrictEqual(yield* fs.readFile(`${own}/${file}`), before);
      // One that stays in the workspace is fine, and so is a workspace behind a link.
      yield* fs.makeDirectory(`${workspace}/elsewhere`, { recursive: true });
      yield* fs.symlink("elsewhere", `${workspace}/t3`);
      yield* fs.symlink(workspace, `${root}/linked`);
      for (const at of [workspace, `${root}/linked`]) assert.isTrue(staysInside(at, `${at}/t3/x`));
      yield* contents.forgetAddresses(own);
      assert.isFalse(yield* fs.exists(`${own}/${secret}`));
    }),
  ),
);

it.live("does not wait for a thread database that is no database", () =>
  withContents((contents, root) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = [root, ...T3.DATABASE].join("/");
      yield* fs.makeDirectory(file.replace(/\/[^/]+$/u, ""), { recursive: true });
      const refuses = Effect.fnUntraced(function* (directory: string) {
        for (const look of [Effect.asVoid(contents.runs(directory)), Effect.asVoid(contents.chat(directory, "one", 10))])
          assert.include((yield* Effect.flip(look)).message, "threads are unreadable");
      });
      const isRefused = refuses(root);
      const make = (sql: string, at = file) => {
        const db = new DatabaseSync(at);
        db.exec(sql);
        db.close();
      };
      // One that never ends.
      const columns = ["status", "role", "thread_id", "created_at", "message_id", "payload_json"];
      const endless = `WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT n, ${columns.map((one) => `n AS ${one}`).join(", ")} FROM c`;
      make(["runs", "messages"].map((name) => `CREATE VIEW orchestration_v2_projection_${name} AS ${endless}`).join(";"));
      yield* isRefused;
      // The same behind something that looks like a table.
      const behind = file.replace(root, `${root}/behind`);
      yield* fs.makeDirectory(behind.replace(/\/[^/]+$/u, ""), { recursive: true });
      make(
        ["runs", "messages"]
          .map((name) => `CREATE VIEW ${name} AS ${endless}; CREATE VIRTUAL TABLE orchestration_v2_projection_${name} USING fts5(${columns.join(", ")}, content=${name}, content_rowid=n)`)
          .join(";"),
        behind,
      );
      yield* refuses(`${root}/behind`);
      yield* fs.remove(file);
      make("CREATE TABLE orchestration_v2_projection_runs (status); INSERT INTO orchestration_v2_projection_runs VALUES ('running'), ('done')");
      assert.deepStrictEqual(yield* contents.runs(root), { busy: 1, total: 2 });
      // Nor for a pipe that nobody writes to.
      for (const pipe of [`${file}-wal`, file]) {
        yield* fs.remove(pipe, { force: true });
        execFileSync("mkfifo", [pipe]);
        yield* isRefused;
      }
    }),
  ),
);
