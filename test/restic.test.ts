/**
 * Finding, restoring and deleting old saves with the real restic, in a folder instead of a bucket. GitHub runs it with
 * the restic of src/Saves.ts. Without RESTIC, the path of that program, there is nothing to test.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as WorkspaceContainers from "../src/Containers.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import * as WorkspaceSaves from "../src/Saves.ts";

const RESTIC = process.env.RESTIC;

describe.skipIf(RESTIC === undefined)("restic", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeFS.existsSync("/dev/shm") ? "/dev/shm" : NodeOS.tmpdir(), "restic-"));
  const state = NodePath.join(root, "state");
  // Nothing may run from memory on some machines.
  const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "restic-"));
  const at = (...parts: string[]) => NodePath.join(state, ...parts);
  const put = (file: string, text: string) => {
    NodeFS.mkdirSync(NodePath.dirname(at(file)), { recursive: true });
    NodeFS.writeFileSync(at(file), text);
  };
  const scope = Effect.runSync(Scope.make());
  /** The time that the next saves get. */
  let time: string | undefined;
  let saves: WorkspaceSaves.WorkspaceSaves["Service"];
  const input = { name: "demo", workspace: "w1", directory: state, parents: [], source: "still" } as const;
  const save = async (source: "still" | "live" = "still") => Effect.runPromise(saves.backup({ ...input, source }));
  const ids = async () => (await Effect.runPromise(saves.all("w1"))).map(({ id }) => id);

  beforeAll(async () => {
    NodeFS.mkdirSync(state);
    NodeFS.copyFileSync(RESTIC!, NodePath.join(bin, "restic"));
    NodeFS.chmodSync(NodePath.join(bin, "restic"), 0o700);
    NodeFS.writeFileSync(NodePath.join(root, "key"), "owner\n");
    const real = await Effect.runPromise(Effect.provide(ProcessRunner.ProcessRunner, ProcessRunner.layer));
    const layer = WorkspaceSaves.layer({
      storage: { endpoint: "https://s3.invalid", bucket: "b", prefix: "p", region: "auto", accessKeyId: "i", secretAccessKey: "s" },
      keyFile: NodePath.join(root, "key"),
      rented: false,
      imagesFile: "",
      cacheDir: NodePath.join(root, "cache"),
      binary: NodePath.join(bin, "restic"),
    }).pipe(
      Layer.provide(
        Layer.succeed(ProcessRunner.ProcessRunner, {
          ...real,
          run: (one) =>
            real.run({
              ...one,
              args: one.args.includes("backup") && time !== undefined ? [...one.args, "--time", time] : one.args,
              env: { ...one.env, RESTIC_REPOSITORY: NodePath.join(root, one.env!.RESTIC_REPOSITORY!.split("/p/")[1]!) },
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(WorkspaceContainers.WorkspaceContainers, {} as WorkspaceContainers.WorkspaceContainers["Service"]),
      ),
      Layer.provide(NodeServices.layer),
    );
    saves = Context.get(
      await Effect.runPromise(Layer.buildWithScope(layer, scope)),
      WorkspaceSaves.WorkspaceSaves,
    );
  });
  afterAll(() => {
    for (const folder of [root, bin]) NodeFS.rmSync(folder, { recursive: true, force: true });
  });

  it("finds and restores exactly what was asked for, whatever its name is", async () => {
    const odd = ["a b/x -> y.txt", "a[b]*c/n?.txt", "back\\slash", "-flag", "é/ü", "$HOME"].map((name) => `workspaces/site/${name}`);
    for (const file of odd) put(file, file);
    put("workspaces/site/abbc/n1.txt", "a wildcard would find this too");
    put("workspaces/site/a b/a b/x", "inside");
    NodeFS.symlinkSync("a b", at("workspaces/site/link"));
    const first = await save();
    put("workspaces/site/a b/x -> y.txt", "changed, and longer");
    const second = await save();
    const find = (file: string) => Effect.runPromise(saves.find("w1", [first, second], `/${file}`));

    for (const [i, file] of odd.entries()) {
      const found = await find(file);
      assert.deepStrictEqual([...found.keys()].sort(), [first, second].sort(), file);
      assert.deepInclude(found.get(first), { kind: "file", size: Buffer.byteLength(file) });
      const target = NodePath.join(root, `odd-${i}`);
      NodeFS.mkdirSync(target);
      await Effect.runPromise(saves.bring("w1", first, `/${file}`, target));
      // Only that, without the folders above it.
      assert.deepStrictEqual(NodeFS.readdirSync(target), [NodePath.basename(file)]);
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(target, NodePath.basename(file)), "utf8"), file);
    }
    assert.strictEqual((await find(odd[0]!)).get(second)!.size, "changed, and longer".length);
    assert.strictEqual((await find("workspaces/site/a[b]*c")).get(first)!.kind, "folder");
    assert.strictEqual((await find("workspaces/site/link")).get(first)!.kind, "other");
    assert.strictEqual((await find("workspaces")).get(first)!.kind, "folder");
    for (const nothing of ["workspaces/site/a", "site", "workspaces/site/a?b"]) assert.strictEqual((await find(nothing)).size, 0, nothing);

    const target = NodePath.join(root, "folder");
    NodeFS.mkdirSync(target);
    assert.strictEqual(await Effect.runPromise(saves.weigh("w1", first, "/workspaces/site/a b", target)), Buffer.byteLength(odd[0]!) + 6 + 4 * 4096);
    assert.deepStrictEqual(NodeFS.readdirSync(target), []);
    await Effect.runPromise(saves.bring("w1", first, "/workspaces/site/a b", target));
    assert.sameMembers(NodeFS.readdirSync(NodePath.join(target, "a b")), ["a b", "x -> y.txt"]);
    await Effect.runPromise(saves.bring("w1", first, "/workspaces", target));
    assert.sameMembers(NodeFS.readdirSync(target), ["a b", "workspaces"]);
  });

  it("a save has everything but the cache and what Cargo builds", async () => {
    const kept = ["claude/.credentials.json", "codex/auth.json", "t3/userdata/logs/l", "t3/tools/t", "workspaces/site/cache/c", "workspaces/other/target/t"];
    const left = ["cache/c", "workspaces/rust/target/t"];
    for (const file of [...kept, ...left]) put(file, "x");
    put("workspaces/rust/target/CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n");
    const id = await save();
    const has = async (file: string) => (await Effect.runPromise(saves.find("w1", [id], `/${file}`))).size === 1;
    assert.deepStrictEqual(await Promise.all(kept.map(has)), kept.map(() => true));
    assert.deepStrictEqual(await Promise.all(left.map(has)), left.map(() => false));
  });

  it("the first save counts, also if nothing changed after the copy before it", async () => {
    const one = { ...input, workspace: "w2" };
    const live = await Effect.runPromise(saves.backup({ ...one, source: "live" }));
    assert.deepStrictEqual(await Effect.runPromise(saves.all("w2")), []);
    const first = await Effect.runPromise(saves.backup({ ...one, parents: [null, live] }));
    assert.deepStrictEqual((await Effect.runPromise(saves.all("w2"))).map(({ id }) => id), [first]);
    // And from then on, one without changes is no new save.
    assert.strictEqual(await Effect.runPromise(saves.backup({ ...one, parents: [first] })), first);
  });

  it("deletes the old saves that a setting does not need, and keeps the rest whole", async () => {
    const before = await ids();
    const made: string[] = [];
    // One file of its own in each, so that there is something to delete.
    for (const [i, day] of ["01-10", "01-20", "05-30", "05-31"].entries()) {
      put("workspaces/site/data", String(i).repeat(5000));
      time = `2020-${day} 12:00:00`;
      made.push(await save());
    }
    time = "2020-05-31 13:00:00";
    const live = await save("live");
    time = undefined;
    // A copy of files that changed meanwhile is nothing to restore from.
    assert.deepStrictEqual(await ids(), [...made, ...before]);

    const keep = { days: 1, daily: 0, monthly: 1200 };
    const surplus = await Effect.runPromise(saves.surplus("w1", keep, []));
    assert.sameMembers([...surplus], [made[0]!, made[2]!, live]);
    // Something still needs this one.
    assert.sameMembers([...(await Effect.runPromise(saves.surplus("w1", keep, [made[0]!, null])))], [made[2]!, live]);
    await Effect.runPromise(saves.thin("w1", surplus));
    assert.deepStrictEqual(await ids(), [made[1]!, made[3]!, ...before]);
    const target = NodePath.join(root, "after");
    NodeFS.mkdirSync(target);
    await Effect.runPromise(saves.restore("w1", made[1]!, target));
    assert.strictEqual(NodeFS.readFileSync(NodePath.join(target, "workspaces/site/data"), "utf8"), "1".repeat(5000));
    // Nothing to delete, as after an attempt that stopped halfway.
    await Effect.runPromise(saves.thin("w1", []));
    await save();
  });
});
