/**
 * The disk of a workspace with everything real but the bucket: Podman, btrfs and restic. test/compat.sh runs this with the
 * image it built, and WORKSPACE_DISK, a folder on btrfs, and RESTIC. Without those, there is nothing to test.
 */
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeAsks } from "../src/asks.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import * as WorkspaceContents from "../src/Contents.ts";
import * as WorkspaceHost from "../src/Host.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import * as WorkspaceRecords from "../src/Records.ts";
import * as WorkspaceSaves from "../src/Saves.ts";

const { LENT_IMAGE: IMAGE, WORKSPACE_DISK: DISK, RESTIC } = process.env;

describe.skipIf(IMAGE === undefined || DISK === undefined || RESTIC === undefined).concurrent("a disk", () => {
  const root = fs.mkdtempSync(path.join(DISK ?? os.tmpdir(), "disk-"));
  const objects = new Map<string, WorkspaceRecords.StoredRecord>();
  const records = {
    read: (name: string) => Effect.sync(() => objects.get(name)),
    write: (name: string, record: WorkspaceRecords.WorkspaceRecord, etag: string | null) =>
      Effect.sync(() => (objects.get(name)?.etag ?? null) === etag && objects.set(name, { record, etag: JSON.stringify(record) }) !== undefined),
  } as unknown as WorkspaceRecords.WorkspaceRecords["Service"];

  /** One real copy of the system, without what is large. All others are made from it, and share its room on the disk. */
  const master = path.join(root, "master");
  const furnishFrom = (directory: string) =>
    Effect.sync(() => void execFileSync("podman", ["unshare", "cp", "-a", "--reflink=always", path.join(master, "system"), directory]));
  /** Each has its own folder. They share this machine's Podman and the saves. */
  const machine = (label: string) => {
    const home = path.join(root, label);
    fs.mkdirSync(path.join(home, "workspaces"), { recursive: true });
    fs.writeFileSync(path.join(home, "login.env"), "");
    fs.writeFileSync(path.join(root, "key"), "owner\n");
    if (!fs.existsSync(path.join(home, "restic"))) fs.copyFileSync(RESTIC!, path.join(home, "restic"));
    fs.chmodSync(path.join(home, "restic"), 0o700);
    // In a folder instead of a bucket.
    const runner = Layer.effect(
      ProcessRunner.ProcessRunner,
      Effect.map(ProcessRunner.ProcessRunner, (real) => ({
        ...real,
        run: (one: ProcessRunner.ProcessInput) =>
          real.run(one.env?.RESTIC_REPOSITORY === undefined ? one : { ...one, env: { ...one.env, RESTIC_REPOSITORY: path.join(root, one.env.RESTIC_REPOSITORY.split("/p/")[1]!) } }),
      })),
    ).pipe(Layer.provide(ProcessRunner.layer));
    const containers = WorkspaceContainers.layer({
      engine: ["podman"],
      dns: [],
      loginFile: path.join(home, "login.env"),
      asks: makeAsks(path.join(home, "asks")),
      buildDir: path.join(home, "image"),
      helperDir: path.join(home, "docker"),
      programsDir: path.join(home, "programs"),
      user: `${process.getuid!()}:${process.getgid!()}`,
    });
    const fromMaster = Layer.effect(
      WorkspaceContainers.WorkspaceContainers,
      Effect.map(WorkspaceContainers.WorkspaceContainers, (real) => ({
        ...real,
        furnish: (image: string, name: string, directory: string) => (directory === master ? real.furnish(image, name, directory) : furnishFrom(directory)),
      })),
    ).pipe(Layer.provide(containers));
    const saves = WorkspaceSaves.layer({
      storage: { endpoint: "https://s3.invalid", bucket: "b", prefix: "p", region: "auto", accessKeyId: "i", secretAccessKey: "s" },
      keyFile: path.join(root, "key"),
      rented: false,
      imagesFile: "",
      cacheDir: path.join(home, "cache"),
      binary: path.join(home, "restic"),
    }).pipe(Layer.provide(fromMaster));
    const layer = WorkspaceHost.layer({ directory: path.join(home, "workspaces"), machine: label }).pipe(
      Layer.provideMerge(Layer.mergeAll(Layer.succeed(WorkspaceRecords.WorkspaceRecords, records), fromMaster, WorkspaceContents.layer, saves)),
      Layer.provideMerge(runner),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const use = <A, E>(what: (host: WorkspaceHost.WorkspaceHost["Service"], containers: WorkspaceContainers.WorkspaceContainers["Service"]) => Effect.Effect<A, E>) =>
      Effect.runPromise(Effect.scoped(Effect.provide(Effect.flatMap(Effect.all([WorkspaceHost.WorkspaceHost, WorkspaceContainers.WorkspaceContainers]), ([host, containers]) => what(host, containers)), layer)));
    const lease = (name: string) => path.join(home, "workspaces", name, "lease.json");
    const read = (name: string) => JSON.parse(fs.readFileSync(lease(name), "utf8"));
    const directory = (name: string) => path.join(home, "workspaces", name, "states", read(name).current.state);
    const inside = (name: string, script: string) => {
      const { stdout, stderr, status } = spawnSync("podman", ["exec", `roamspace-${read(name).id}`, "bash", "-c", script], { encoding: "utf8" });
      assert.strictEqual(status, 0, `${script}\n${stdout}\n${stderr}`);
      return stdout.trim();
    };
    return { home, use, lease, read, directory, inside };
  };
  const [a, b] = IMAGE === undefined || DISK === undefined || RESTIC === undefined ? [] : [machine("a"), machine("b")];
  const image = IMAGE!;
  /** Every file with its owner, rights, size and link. Not what a running workspace writes all the time. */
  const listing = (directory: string) =>
    execFileSync("podman", ["unshare", "sh", "-c", `cd "$1" && find system state \\( -path state/t3 -o -path system/var/log -o -path state/home/.local/state \\) -prune -o -printf '%p %y %m %U %G %s %l\\n' | grep -v '^[^ ]* d ' | sort`, "sh", directory], { encoding: "utf8", maxBuffer: 1 << 28 });

  beforeAll(async () => {
    fs.mkdirSync(master);
    const ready = process.env.WORKSPACE_SYSTEM; // see workspace.test.ts
    if (ready === undefined) await a!.use((_host, containers) => Effect.andThen(containers.fetch(image), containers.furnish(image, "demo", master)));
    else execFileSync("podman", ["unshare", "cp", "-a", "--reflink=always", ready, master]);
    const large = "rm -rf usr/lib/llvm* usr/lib/gcc usr/local/lib/node_modules/@openai usr/local/lib/node_modules/@opencode opt/google usr/share/fonts usr/share/icons usr/share/doc usr/lib/x86_64-linux-gnu/dri";
    execFileSync("podman", ["unshare", "sh", "-c", `cd "$1" && ${large}`, "sh", path.join(master, "system")]);
  }, 600_000);
  afterAll(async () => {
    for (const one of [a!, b!])
      for (const name of fs.readdirSync(path.join(one.home, "workspaces")).filter((name) => fs.existsSync(one.lease(name))))
        await one.use((_host, containers) => Effect.andThen(containers.stop(one.read(name).id), containers.forgetDocker(one.read(name).id)));
    await a!.use((_host, containers) => containers.erase(root));
  }, 600_000);

  it("moves with every file, and gives one back from any place", { timeout: 900_000 }, async () => {
    await a!.use((host) => host.start({ name: "one", create: { image } }));
    a!.inside("one", `sudo bash -ec '
      useradd -m bob; echo his > /home/bob/note; chown bob /home/bob/note; chmod 600 /home/bob/note
      mkdir /data; echo mine > /data/file; ln /data/file /data/same; echo setting > /etc/my-setting; rm /usr/bin/tree; mkfifo /data/pipe'
      echo cached > /tmp/cache/x; mkdir -p /state/workspaces/site; echo work > /state/workspaces/site/a`);
    // The first save is of a workspace that runs, and the second one has a change.
    const { id: first } = await a!.use((host) => host.save("one"));
    a!.inside("one", "sudo sh -c 'echo later > /etc/my-setting'; echo more >> /state/workspaces/site/a");
    assert.notStrictEqual((await a!.use((host) => host.save("one"))).id, first);
    const before = listing(a!.directory("one"));
    await a!.use((host) => host.release("one"));
    assert.isFalse(fs.existsSync(path.join(a!.home, "workspaces/one/stage")));

    await b!.use((host) => host.start({ name: "one" }));
    const after = listing(b!.directory("one"));
    const [was, is] = [new Set(before.split("\n")), new Set(after.split("\n"))];
    // What a start writes itself.
    const own = /^(system\/etc\/(resolv\.conf|hostname|mtab)|state\/(claude|codex|home)\/)/u;
    assert.deepStrictEqual([...was].filter((line) => !is.has(line) && !own.test(line)), []);
    assert.deepStrictEqual([...is].filter((line) => !was.has(line) && !own.test(line)), []);
    assert.isAbove(was.size, 10_000);
    assert.strictEqual(b!.inside("one", "sudo cat /home/bob/note; sudo stat -c '%U %a %h' /home/bob/note /data/same; cat /etc/my-setting /state/workspaces/site/a; ls /tmp/cache/x /usr/bin/tree 2>/dev/null; ping -c1 -W2 127.0.0.1 | grep -c '1 received'; sudo id -u"), "his\nbob 600 1\nroot 644 2\nlater\nwork\nmore\n1\n0");

    // One file, for the owner of this machine, and one for the workspace.
    const [mine, theirs] = ["mine", "theirs"].map((name) => path.join(b!.home, name)) as [string, string];
    for (const one of [mine, theirs]) fs.mkdirSync(one);
    await b!.use((host) => host.bring({ name: "one", file: "/etc/my-setting", save: first, directory: mine, for: "owner" }));
    assert.strictEqual(fs.readFileSync(path.join(mine, "my-setting"), "utf8"), "setting\n");
    assert.strictEqual(fs.statSync(path.join(mine, "my-setting")).uid, process.getuid!());
    await b!.use((host) => host.bring({ name: "one", file: "/home/bob", directory: theirs, for: "workspace" }));
    assert.notStrictEqual(fs.statSync(path.join(theirs, "bob")).uid, process.getuid!());
    await b!.use((host) => host.erase(theirs));
    assert.isFalse(fs.existsSync(theirs));
    const { versions } = await b!.use((host) => host.history("one", "/etc/my-setting"));
    assert.deepStrictEqual(versions.map(({ size }) => size), [6, 8]);
  });

  it("is made from a workspace of roamspace 0.15.0, which loses nothing and gets its packages once", { timeout: 900_000 }, async () => {
    await a!.use((host) => host.start({ name: "old", create: { image } }));
    a!.inside("old", "mkdir -p /state/workspaces/site && echo work > /state/workspaces/site/a && ln -s site /state/workspaces/link && echo 'a note' > /state/claude/note");
    await a!.use((host) => host.release("old"));
    // As that version left it: only the files of /state, and a list of packages of Debian.
    const directory = a!.directory("old");
    const files = `${directory}/state`;
    for (const entry of fs.readdirSync(files)) fs.renameSync(`${files}/${entry}`, `${directory}/${entry}`);
    fs.rmdirSync(files);
    execFileSync("podman", ["unshare", "rm", "-rf", `${directory}/system`]);
    fs.writeFileSync(`${directory}/packages`, "cowsay\nnot-a-package-anymore\n");
    // Agents also worked in there, although no save had it.
    fs.mkdirSync(`${directory}/cache/review`, { recursive: true });
    fs.writeFileSync(`${directory}/cache/review/a.patch`, "a patch\n");
    execFileSync("btrfs", ["subvolume", "create", `${directory}/workspaces/inner`]);
    fs.writeFileSync(`${directory}/workspaces/inner/b`, "in a subvolume");
    const lease = a!.read("old");
    delete lease.current.disk;
    fs.writeFileSync(a!.lease("old"), JSON.stringify(lease));

    await a!.use((host) => host.start({ name: "old" }));
    assert.strictEqual(objects.get("old")!.record.version, 2);
    assert.strictEqual(a!.inside("old", "cat /state/workspaces/link/a /state/claude/note /state/cache/review/a.patch /state/workspaces/inner/b; ls -d /state/system 2> /dev/null; stat -c %U /state/workspaces/site/a"), "work\na note\na patch\nin a subvolumet3");
    assert.strictEqual(a!.inside("old", "for i in $(seq 600); do [ -e /state/.packages-before-0.18.0 ] || break; sleep 0.5; done; ls /usr/games/cowsay /state/packages /state/.packages* 2> /dev/null; grep -o 'Gone are Go' /state/system-note; grep -o 'before: .*' /state/system-note"), "/usr/games/cowsay\nGone are Go\nbefore: not-a-package-anymore.");
    // One in which nobody had installed something has no such list. Its agents hear about the new system too.
    const [plain, state] = [path.join(root, "plain"), path.join(root, "plain-state")];
    fs.mkdirSync(plain);
    await a!.use((_host, containers) => containers.adopt(plain, state));
    assert.deepStrictEqual(fs.readdirSync(state), [".packages-before-0.18.0"]);
    // The old files stay until a save has the new disk.
    assert.isTrue(fs.existsSync(`${directory}/workspaces/site/a`));
    await a!.use((host) => host.save("old"));
    assert.strictEqual((await a!.use((host) => host.history("old", "/state/cache/review/a.patch"))).newest?.size, 8);
    assert.isFalse(fs.existsSync(directory));
    assert.strictEqual(a!.inside("old", "cat /state/workspaces/site/a"), "work");
  });

  it("works with Docker inside, which reaches the files in /state", { timeout: 900_000 }, async () => {
    await b!.use((host) => host.start({ name: "docker", create: { image, docker: true } }));
    assert.strictEqual(await b!.use((host) => host.supervise("docker")), "running");
    const run = "docker run --rm -v /state/workspaces:/w docker.io/library/busybox:stable sh -c 'echo made > /w/by-docker; id -u' 2> /dev/null";
    assert.strictEqual(b!.inside("docker", `${run}; stat -c '%U' /state/workspaces/by-docker; cat /state/workspaces/by-docker`), "0\nt3\nmade");
    // Testcontainers gives the socket to a container, by the path in DOCKER_HOST.
    assert.strictEqual(b!.inside("docker", "docker run --rm -v ${DOCKER_HOST#unix://}:/socket docker.io/library/busybox:stable sh -c '[ -S /socket ] && echo a socket'"), "a socket");
    await b!.use((host) => host.save("docker"));
    // Its images are still there after a start.
    await b!.use((host) => host.start({ name: "docker", restart: true }));
    assert.strictEqual(b!.inside("docker", `docker images -q | wc -l; ${run}`), "1\n0");
  });
});
