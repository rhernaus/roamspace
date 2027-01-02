/**
 * Finding, restoring and deleting old saves with the real restic, in a folder instead of a bucket. GitHub runs it with
 * the restic of src/Saves.ts. Without RESTIC, the path of that program, there is nothing to test.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { gunzipSync } from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as WorkspaceContainers from "../src/Containers.ts";
import { copyBack, copyStorage, GONE, GRACE_DAYS, OLDER, switchPlace } from "../src/copying.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import * as WorkspaceSaves from "../src/Saves.ts";
import { bytesOf, inFolder, recordsOn, textIn } from "./storage.ts";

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
  const input = { name: "demo", of: { workspace: "w1" }, directory: state, parent: null, whole: false, at: Date.now() } as const;
  const save = async (whole = false): Promise<WorkspaceSaves.Save> => ({ id: await Effect.runPromise(saves.backup({ ...input, whole, at: Date.now() })), at: 0, whole });
  const ids = async () => (await Effect.runPromise(saves.all({ workspace: "w1" }))).map(({ id }) => id);

  /** As after a start of the service. */
  let build: () => Promise<WorkspaceSaves.WorkspaceSaves["Service"]>;

  beforeAll(async () => {
    NodeFS.mkdirSync(state);
    NodeFS.copyFileSync(RESTIC!, NodePath.join(bin, "restic"));
    NodeFS.chmodSync(NodePath.join(bin, "restic"), 0o700);
    NodeFS.writeFileSync(NodePath.join(root, "key"), "owner\n");
    const real = await Effect.runPromise(Effect.provide(ProcessRunner.ProcessRunner, ProcessRunner.layer));
    const layer = WorkspaceSaves.layer({
      storage: { endpoint: "https://s3.invalid", bucket: "b", prefix: "p", region: "auto", accessKeyId: "i", secretAccessKey: "s" },
      primary: () => Effect.die("not used"),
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
        Layer.succeed(WorkspaceContainers.WorkspaceContainers, { asRoot: [] as ReadonlyArray<string> } as WorkspaceContainers.WorkspaceContainers["Service"]),
      ),
      Layer.provide(NodeServices.layer),
    );
    build = async () => Context.get(await Effect.runPromise(Layer.buildWithScope(layer, scope)), WorkspaceSaves.WorkspaceSaves);
    saves = await build();
  });
  afterAll(() => {
    for (const folder of [root, bin]) NodeFS.rmSync(folder, { recursive: true, force: true });
  });

  it("is the version in the name of the program, so that an update replaces an older one", () => {
    assert.match(spawnSync(NodePath.join(bin, "restic"), ["version"], { encoding: "utf8" }).stdout, new RegExp(`^restic ${WorkspaceSaves.RESTIC_VERSION} `, "u"));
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
    const find = (file: string) => Effect.runPromise(saves.find({ workspace: "w1" }, [first, second], `/state/${file}`));

    for (const [i, file] of odd.entries()) {
      const found = await find(file);
      assert.deepStrictEqual([...found.keys()].sort(), [first.id, second.id].sort(), file);
      assert.deepInclude(found.get(first.id), { kind: "file", size: Buffer.byteLength(file) });
      const target = NodePath.join(root, `odd-${i}`);
      NodeFS.mkdirSync(target);
      await Effect.runPromise(saves.bring({ workspace: "w1" }, first, `/state/${file}`, target));
      // Only that, without the folders above it.
      assert.deepStrictEqual(NodeFS.readdirSync(target), [NodePath.basename(file)]);
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(target, NodePath.basename(file)), "utf8"), file);
    }
    assert.strictEqual((await find(odd[0]!)).get(second.id)!.size, "changed, and longer".length);
    assert.strictEqual((await find("workspaces/site/a[b]*c")).get(first.id)!.kind, "folder");
    assert.strictEqual((await find("workspaces/site/link")).get(first.id)!.kind, "other");
    assert.strictEqual((await find("workspaces")).get(first.id)!.kind, "folder");
    for (const nothing of ["workspaces/site/a", "site", "workspaces/site/a?b"]) assert.strictEqual((await find(nothing)).size, 0, nothing);

    const target = NodePath.join(root, "folder");
    NodeFS.mkdirSync(target);
    assert.strictEqual(await Effect.runPromise(saves.weigh({ workspace: "w1" }, first, "/state/workspaces/site/a b", target)), Buffer.byteLength(odd[0]!) + 6 + 4 * 4096);
    assert.deepStrictEqual(NodeFS.readdirSync(target), []);
    await Effect.runPromise(saves.bring({ workspace: "w1" }, first, "/state/workspaces/site/a b", target));
    assert.sameMembers(NodeFS.readdirSync(NodePath.join(target, "a b")), ["a b", "x -> y.txt"]);
    await Effect.runPromise(saves.bring({ workspace: "w1" }, first, "/state/workspaces", target));
    assert.sameMembers(NodeFS.readdirSync(target), ["a b", "workspaces"]);
  });

  it("finds a file in old saves and in those of a whole disk, each at its own place", async () => {
    put("notes", "old");
    const old = await save();
    // The disk has the same file, and one with its old place, which is another file.
    for (const [file, text] of [["state/notes", "of the disk"], ["system/etc/hosts", "hosts"], ["system/notes", "another"], ["system/tmp/x", "x"]] as const) put(file, text);
    const disk = await save(true);
    const find = async (file: string) => [...(await Effect.runPromise(saves.find({ workspace: "w1" }, [old, disk], file)))].map(([id, { size }]) => [id === old.id ? "old" : "disk", size]);
    assert.sameDeepMembers(await find("/state/notes"), [["old", 3], ["disk", 11]]);
    assert.deepStrictEqual(await find("/etc/hosts"), [["disk", 5]]);
    assert.deepStrictEqual(await find("/notes"), [["disk", 7]]);
    for (const [one, file, text] of [[old, "/state/notes", "old"], [disk, "/state/notes", "of the disk"], [disk, "/etc/hosts", "hosts"]] as const) {
      const target = NodeFS.mkdtempSync(NodePath.join(root, "place-"));
      await Effect.runPromise(saves.bring({ workspace: "w1" }, one, file, target));
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(target, NodePath.basename(file)), "utf8"), text);
    }
    const listed = await Effect.runPromise(saves.all({ workspace: "w1" }));
    assert.deepStrictEqual([old, disk].map(({ id }) => listed.find((one) => one.id === id)!.whole), [false, true]);
    const target = NodeFS.mkdtempSync(NodePath.join(root, "whole-"));
    assert.isTrue(await Effect.runPromise(saves.restore({ workspace: "w1" }, disk.id, target)));
  });

  it("names all that a save has, and restores several things at once with their dates and rights", async () => {
    for (const name of ["system/usr/a [1]*.txt", "system/usr/folder/deep/b", "state/c", "state/not this"]) put(name, name);
    NodeFS.chmodSync(at("system/usr/folder"), 0o750);
    NodeFS.utimesSync(at("system/usr/folder"), 1000, 1000);
    const disk = await save(true);
    const target = NodePath.join(root, "names.gz");
    await Effect.runPromise(saves.list({ workspace: "w1" }, disk, target));
    const names = gunzipSync(NodeFS.readFileSync(target)).toString().trim().split("\n").map((line) => JSON.parse(line));
    const usr = names.filter((one) => one.path?.startsWith("/system/usr/")).map(({ path, type, size }) => [path, type, size]);
    assert.deepStrictEqual(usr, [
      ["/system/usr/a [1]*.txt", "file", 21],
      ["/system/usr/folder", "dir", undefined],
      ["/system/usr/folder/deep", "dir", undefined],
      ["/system/usr/folder/deep/b", "file", 24],
    ]);
    // All of it, for a move. A second name for the same file takes no room, and nothing is made there.
    const none = NodePath.join(root, "none");
    const all = await Effect.runPromise(saves.weigh({ workspace: "w1" }, disk, null, none));
    NodeFS.linkSync(at("system/usr/a [1]*.txt"), at("system/usr/again"));
    assert.strictEqual(await Effect.runPromise(saves.weigh({ workspace: "w1" }, await save(true), null, none)), all + 4096);
    NodeFS.unlinkSync(at("system/usr/again"));
    assert.isFalse(NodeFS.existsSync(none));
    const to = NodeFS.mkdtempSync(NodePath.join(root, "several-"));
    const files = ["/usr/a [1]*.txt", "/usr/folder", "/state/c"];
    assert.strictEqual(await Effect.runPromise(saves.weigh({ workspace: "w1" }, disk, files, to)), 21 + 24 + 7 + 5 * 4096);
    await Effect.runPromise(saves.bring({ workspace: "w1" }, disk, files, to));
    assert.deepStrictEqual(NodeFS.readdirSync(to, { recursive: true }).sort(), ["state", "state/c", "system", "system/usr", "system/usr/a [1]*.txt", "system/usr/folder", "system/usr/folder/deep", "system/usr/folder/deep/b"]);
    const { mode, mtimeMs } = NodeFS.statSync(NodePath.join(to, "system/usr/folder"));
    assert.deepStrictEqual([mode & 0o777, mtimeMs], [0o750, 1_000_000]);
  });

  it("a save has the time of its snapshot, and one without changes is no new save", async () => {
    // Long before this upload, and in no time zone of this machine.
    const one = { ...input, of: { workspace: "w2" }, at: Date.parse("2026-01-02T03:04:05.678Z") };
    const first = await Effect.runPromise(saves.backup(one));
    assert.deepStrictEqual((await Effect.runPromise(saves.all({ workspace: "w2" }))).map(({ at }) => at), [one.at]);
    assert.strictEqual(await Effect.runPromise(saves.backup({ ...one, parent: first })), first);
    assert.deepStrictEqual((await Effect.runPromise(saves.all({ workspace: "w2" }))).map(({ id }) => id), [first]);
  });

  it("a link more or less does not make a file new, and a rewritten one is saved, also with the same size", async () => {
    const disk = NodePath.join(root, "linked");
    const file = (name: string) => NodePath.join(disk, name);
    NodeFS.mkdirSync(file("project"), { recursive: true });
    NodeFS.writeFileSync(file("project/linked"), "same");
    NodeFS.linkSync(file("project/linked"), file("project/hard"));
    NodeFS.writeFileSync(file("project/text"), "old");
    const one = { ...input, of: { workspace: "w6" }, whole: true, directory: disk };
    const first = await Effect.runPromise(saves.backup(one));
    // As in a store of pnpm, when another project gets or loses this file.
    NodeFS.linkSync(file("project/linked"), NodePath.join(root, "elsewhere"));
    NodeFS.writeFileSync(file("project/text"), "new");
    const second = await Effect.runPromise(saves.backup({ ...one, parent: first }));
    const env = { ...process.env, RESTIC_REPOSITORY: NodePath.join(root, "saves-w6"), RESTIC_PASSWORD: WorkspaceSaves.workspaceKey("owner", "w6") };
    const { stdout } = spawnSync(NodePath.join(bin, "restic"), ["snapshots", "--no-cache", "--json", second], { env, encoding: "utf8" });
    const { files_changed, files_unmodified } = JSON.parse(stdout)[0].summary;
    assert.deepStrictEqual([files_changed, files_unmodified], [1, 2]);
    const back = NodePath.join(root, "linked-back");
    await Effect.runPromise(saves.restore({ workspace: "w6" }, second, back));
    assert.strictEqual(NodeFS.readFileSync(NodePath.join(back, "project/text"), "utf8"), "new");
    const [linked, hard] = ["linked", "hard"].map((name) => NodeFS.statSync(NodePath.join(back, "project", name)));
    assert.deepStrictEqual([linked!.ino, linked!.nlink], [hard!.ino, 2], "hard links stay hard links");
  });

  it("a save with a note is always a save of its own, whatever is in the note", async () => {
    const one = { ...input, of: { workspace: "w4" }, whole: true };
    const first = await Effect.runPromise(saves.backup({ ...one, at: 1000 }));
    const note = "before the upgrade, to Postgres 19: 50% “done” é";
    // Nothing changed since.
    const noted = await Effect.runPromise(saves.backup({ ...one, at: 2000, parent: first, note }));
    assert.notStrictEqual(noted, first);
    assert.deepStrictEqual(await Effect.runPromise(saves.all({ workspace: "w4" })), [{ id: first, at: 1000, whole: true }, { id: noted, at: 2000, whole: true, note }]);
  });

  it("restores over a copy of the disk, so that it is as in the save, and touches nothing outside", async () => {
    const [disk, outside] = [NodePath.join(root, "disk"), NodePath.join(root, "outside")];
    const inDisk = (...parts: string[]) => NodePath.join(disk, ...parts);
    for (const folder of [inDisk("system/etc"), inDisk("state/new-to-old"), outside]) NodeFS.mkdirSync(folder, { recursive: true });
    const write = (file: string, text: string) => NodeFS.writeFileSync(file, text);
    write(inDisk("system/etc/hosts"), "old");
    write(inDisk("system/etc/same"), "same");
    write(inDisk("system/etc/as-long"), "text");
    NodeFS.linkSync(inDisk("system/etc/same"), inDisk("system/etc/hard"));
    write(inDisk("state/gone"), "comes back");
    NodeFS.symlinkSync("gone", inDisk("state/link"));
    for (const name of ["file", "folder/a"]) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(outside, name)), { recursive: true });
      write(NodePath.join(outside, name), "not of the workspace");
    }
    write(inDisk("state/file"), "of the save");
    NodeFS.mkdirSync(inDisk("state/folder"));
    write(inDisk("state/folder/a"), "of the save");
    const one = { ...input, of: { workspace: "w5" }, whole: true, directory: disk };
    const old = await Effect.runPromise(saves.backup(one));
    const listing = (of: string) =>
      NodeFS.readdirSync(of, { recursive: true, encoding: "utf8" }).sort().map((name) => {
        const stat = NodeFS.lstatSync(NodePath.join(of, name));
        const what = stat.isSymbolicLink() ? NodeFS.readlinkSync(NodePath.join(of, name)) : stat.isFile() ? NodeFS.readFileSync(NodePath.join(of, name), "utf8") : "";
        return [name, stat.mode, stat.nlink, stat.isDirectory() ? 0 : stat.mtimeMs, what].join(" ");
      });
    const before = listing(disk);
    const weigh = (directory: string) => Effect.runPromise(saves.weigh({ workspace: "w5" }, { id: old, at: 0, whole: true }, null, directory));
    // Files that are the same get their rights and dates again, which takes room.
    const all = await weigh(NodePath.join(root, "nothing"));
    const bytes = ["old", "same", "text", "comes back", "of the save", "of the save"].join("").length;
    assert.strictEqual(all, bytes + before.length * 4096);
    // The save says about the same, without a look at the disk: with each hard link, and without the symbolic one.
    assert.strictEqual(await Effect.runPromise(saves.most({ workspace: "w5" }, old)), all + "same".length - 4096);
    assert.isUndefined(await Effect.runPromise(saves.most({ workspace: "w5" }, "f".repeat(64)).pipe(Effect.orElseSucceed(() => undefined))));
    assert.strictEqual(await weigh(disk), all - bytes);

    // Only its text differs, and nothing else shows that.
    const { atime, mtime } = NodeFS.statSync(inDisk("system/etc/as-long"));
    write(inDisk("system/etc/as-long"), "TEXT");
    NodeFS.utimesSync(inDisk("system/etc/as-long"), atime, mtime);
    assert.strictEqual(await weigh(disk), all - bytes + 4);
    write(inDisk("system/etc/hosts"), "new");
    write(inDisk("system/etc/extra"), "only new");
    NodeFS.rmSync(inDisk("state/gone"));
    // An agent put links there that lead out of it.
    for (const name of ["file", "folder"]) {
      NodeFS.rmSync(inDisk("state", name), { recursive: true });
      NodeFS.symlinkSync(NodePath.join(outside, name), inDisk("state", name));
    }
    assert.isTrue(await Effect.runPromise(saves.restore({ workspace: "w5" }, old, disk)));
    assert.deepStrictEqual(listing(disk), before);
    for (const name of ["file", "folder/a"]) assert.strictEqual(NodeFS.readFileSync(NodePath.join(outside, name), "utf8"), "not of the workspace");

    // As after a change from pnpm to npm. restic cannot do this one, so Host.ts then restores into an empty folder.
    NodeFS.rmSync(inDisk("state/link"));
    NodeFS.mkdirSync(inDisk("state/link"));
    write(inDisk("state/link/a"), "a file");
    assert.isTrue(Exit.isFailure(await Effect.runPromiseExit(saves.restore({ workspace: "w5" }, old, disk))));
    const empty = NodePath.join(root, "empty");
    NodeFS.mkdirSync(empty);
    await Effect.runPromise(saves.restore({ workspace: "w5" }, old, empty));
    assert.deepStrictEqual(listing(empty), before);
  });

  it("a check finds damage in the part that it reads, and new saves in an empty place are whole again", async () => {
    const one = { ...input, of: { workspace: "w3" } };
    const repository = NodePath.join(root, "saves-w3");
    const check = (part: number) => Effect.runPromise(saves.check({ workspace: "w3" }, part % WorkspaceSaves.CHECK_PARTS));
    NodeFS.writeFileSync(at("big"), randomBytes(3_000_000));
    const first = await Effect.runPromise(saves.backup(one));
    // Saves do not wait for a check, which finds nothing wrong with what they add.
    const meanwhile = async () => {
      for (let i = 0; i < 4; i += 1) {
        put("meanwhile", String(i).repeat(3000));
        await Effect.runPromise(saves.backup(one));
      }
    };
    assert.deepStrictEqual(await Promise.all([check(0), check(1), check(2), meanwhile()]), [null, null, null, undefined]);

    // One byte of a file that only has data. Its name says which part it is in.
    const packs = NodeFS.readdirSync(NodePath.join(repository, "data"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map(({ parentPath, name }) => ({ file: NodePath.join(parentPath, name), name }));
    const { file, name } = packs.reduce((most, entry) => (NodeFS.statSync(entry.file).size > NodeFS.statSync(most.file).size ? entry : most));
    const bytes = NodeFS.readFileSync(file);
    bytes[1000]! ^= 1;
    NodeFS.chmodSync(file, 0o600);
    NodeFS.writeFileSync(file, bytes);
    const part = Number.parseInt(name.slice(0, 2), 16);
    const [damage, other] = await Promise.all([check(part), check(part + 1)]);
    assert.include(damage, name.slice(0, 8));
    assert.notInclude(damage, "\n");
    assert.isNull(other);
    // One that is gone shows in each check.
    NodeFS.rmSync(file, { force: true });
    assert.include(await check(part + 1), name.slice(0, 8));

    // What the guide says under Damaged saves.
    NodeFS.renameSync(repository, NodePath.join(root, "damaged"));
    saves = await build();
    const again = await Effect.runPromise(saves.backup({ ...one, parent: first }));
    assert.deepStrictEqual((await Effect.runPromise(saves.all({ workspace: "w3" }))).map(({ id }) => id), [again]);
    assert.isNull(await check(part));
    const target = NodeFS.mkdtempSync(NodePath.join(root, "again-"));
    await Effect.runPromise(saves.restore({ workspace: "w3" }, again, target));
    assert.strictEqual(NodeFS.statSync(NodePath.join(target, "big")).size, 3_000_000);
  });

  it("deletes the old saves that a setting does not need, and keeps the rest whole", async () => {
    const before = await ids();
    const made: string[] = [];
    // One file of its own in each, so that there is something to delete.
    for (const [i, day] of ["01-10", "01-20", "05-30", "05-31"].entries()) {
      put("workspaces/site/data", String(i).repeat(5000));
      time = `2020-${day} 12:00:00`;
      made.push((await save()).id);
    }
    time = undefined;
    assert.deepStrictEqual(await ids(), [...made, ...before]);

    const keep = { days: 1, daily: 0, monthly: 1200 };
    const surplus = await Effect.runPromise(saves.surplus({ workspace: "w1" }, keep, []));
    assert.sameMembers([...surplus], [made[0]!, made[2]!]);
    // Something still needs this one.
    assert.sameMembers([...(await Effect.runPromise(saves.surplus({ workspace: "w1" }, keep, [made[0]!, null])))], [made[2]!]);
    await Effect.runPromise(saves.thin({ workspace: "w1" }, surplus));
    assert.deepStrictEqual(await ids(), [made[1]!, made[3]!, ...before]);
    const target = NodePath.join(root, "after");
    NodeFS.mkdirSync(target);
    await Effect.runPromise(saves.restore({ workspace: "w1" }, made[1]!, target));
    assert.strictEqual(NodeFS.readFileSync(NodePath.join(target, "workspaces/site/data"), "utf8"), "1".repeat(5000));
    // Nothing to delete, as after an attempt that stopped halfway.
    await Effect.runPromise(saves.thin({ workspace: "w1" }, []));
    await save();
    // One that was never saved.
    await Effect.runPromise(saves.thin({ workspace: "new" }, []));
  });

  it("a copy of the storage has the same saves, without errors, also after old ones are deleted", async () => {
    const workspace = "00000000-0000-4000-8000-00000000000d";
    const [from, to] = [NodePath.join(root, "from"), NodePath.join(root, "to")];
    const repository = (place: string) => NodePath.join(place, `saves-${workspace}`);
    const restic = (place: string, ...args: string[]) => {
      const env = { RESTIC_PASSWORD: WorkspaceSaves.workspaceKey("owner", workspace), RESTIC_REPOSITORY: repository(place), HOME: root };
      const { status, stdout, stderr } = spawnSync(NodePath.join(bin, "restic"), ["--no-cache", ...args], { env, encoding: "utf8", maxBuffer: 1e9 });
      assert.strictEqual(status, 0, stderr);
      return stdout;
    };
    const saveAgain = (name: string) => {
      NodeFS.writeFileSync(at("large"), randomBytes(3_000_000));
      NodeFS.writeFileSync(at("name"), name);
      return JSON.parse(restic(from, "backup", "--json", state).trim().split("\n").at(-1)!).snapshot_id as string;
    };
    const copy = (snapshot: string) => {
      const record = { version: 2, workspace, epoch: 1, claim: "c", machine: "m", image: "i:1", state: "active", snapshot, savedAt: null };
      inFolder(from).set("workspaces/demo.json", bytesOf(JSON.stringify(record)));
      return Effect.runPromise(copyStorage({ from: recordsOn(inFolder(from)), to: recordsOn(inFolder(to)), source: "s" }));
    };
    const ids = (place: string) => JSON.parse(restic(place, "snapshots", "--json")).map(({ id }: { id: string }) => id);
    NodeFS.mkdirSync(from);
    restic(from, "init");
    const old = saveAgain("one");
    assert.strictEqual((await copy(saveAgain("two"))).problems.length, 0);
    assert.deepStrictEqual(ids(to), ids(from));
    restic(to, "check", "--read-data");

    // A deletion makes new files of what the others still need.
    const last = saveAgain("three");
    restic(from, "forget", old, "--prune", "--max-unused", "0");
    const { size, added } = await copy(last);
    assert.isBelow(added, size);
    // For a week, the copy can still give back what went, beside all that is new.
    assert.sameMembers(ids(to), [...ids(from), old]);
    restic(to, "check", "--read-data");
    restic(to, "restore", `${old}:${state}`, "--target", NodePath.join(root, "old"));
    assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, "old/name"), "utf8"), "one");
    const gone = Object.keys(JSON.parse(textIn(inFolder(to), GONE)!));
    assert.isNotEmpty(gone);
    inFolder(to).set(GONE, bytesOf(JSON.stringify(Object.fromEntries(gone.map((key) => [key, Date.now() - GRACE_DAYS * 24 * 3_600_000])))));
    await copy(last);
    assert.deepStrictEqual(ids(to), ids(from));
    assert.notInclude(ids(to), old);
    restic(to, "check", "--read-data");
    assert.sameMembers([...inFolder(to).keys()].filter((key) => key !== "places.json" && key !== GONE && !key.startsWith(OLDER)), [...inFolder(from).keys()].filter((key) => !key.includes("/locks/")));
    const target = NodePath.join(root, "again");
    restic(to, "restore", `latest:${state}`, "--target", target);
    for (const name of ["large", "name"]) assert.isTrue(NodeFS.readFileSync(NodePath.join(target, name)).equals(NodeFS.readFileSync(at(name))), name);
    // It can go on as the storage.
    restic(to, "backup", state);
    restic(to, "check", "--read-data");
  });

  it("a workspace that goes to another place and back has all its saves there, without errors, and goes on in both", async () => {
    const workspace = "00000000-0000-4000-8000-00000000000e";
    const places = { main: NodePath.join(root, "main"), nas: NodePath.join(root, "nas") };
    const restic = (place: string, ...args: string[]) => {
      const env = { RESTIC_PASSWORD: WorkspaceSaves.workspaceKey("owner", workspace), RESTIC_REPOSITORY: NodePath.join(place, `saves-${workspace}`), HOME: root };
      const { status, stdout, stderr } = spawnSync(NodePath.join(bin, "restic"), ["--no-cache", ...args], { env, encoding: "utf8", maxBuffer: 1e9 });
      assert.strictEqual(status, 0, stderr);
      return stdout;
    };
    const records = recordsOn(inFolder(places.main));
    const filesOf = (storage: string | undefined) => Effect.succeed(recordsOn(inFolder(storage === undefined ? places.main : places.nas)).files);
    const saveIn = async (place: string, name: string) => {
      NodeFS.writeFileSync(at("large"), randomBytes(3_000_000));
      NodeFS.writeFileSync(at("name"), name);
      const snapshot = JSON.parse(restic(place, "backup", "--json", state).trim().split("\n").at(-1)!).snapshot_id as string;
      const before = (await Effect.runPromise(records.read("demo")))?.record;
      const record = { version: 2, workspace, epoch: 1, claim: "c", machine: "m", image: "i:1", state: "active", savedAt: new Date().toISOString(), ...before, snapshot };
      inFolder(places.main).set("workspaces/demo.json", bytesOf(JSON.stringify(record)));
      return snapshot;
    };
    const ids = (place: string) => JSON.parse(restic(place, "snapshots", "--json")).map(({ id }: { id: string }) => id);
    const nameIn = (place: string, snapshot: string) => restic(place, "dump", snapshot, at("name"));
    for (const place of Object.values(places)) NodeFS.mkdirSync(place);
    restic(places.main, "init");
    const first = await saveIn(places.main, "one");

    await Effect.runPromise(switchPlace({ records, name: "demo", storage: "nas", filesOf }));
    const second = await saveIn(places.nas, "two");
    // Old saves go in the new place, which makes new files of what the others need.
    restic(places.nas, "forget", first, "--prune", "--max-unused", "0");
    const third = await saveIn(places.nas, "three");
    const { back, problems } = await Effect.runPromise(copyBack({ records, place: await Effect.runPromise(filesOf("nas")), name: "nas" }));
    assert.deepStrictEqual([Object.keys(back), problems], [["demo"], []]);
    for (const place of Object.values(places)) restic(place, "check", "--read-data");
    // For a week, the storage of all still has the first one.
    assert.sameMembers(ids(places.main), [first, second, third]);
    assert.strictEqual(nameIn(places.main, third), "three");

    const fourth = await saveIn(places.nas, "four");
    await Effect.runPromise(switchPlace({ records, name: "demo", storage: undefined, filesOf }));
    assert.strictEqual(nameIn(places.main, fourth), "four");
    const fifth = await saveIn(places.main, "five");
    restic(places.main, "forget", first, second, "--prune", "--max-unused", "0");
    restic(places.main, "check", "--read-data");
    assert.sameMembers(ids(places.main), [third, fourth, fifth]);
  });
});
