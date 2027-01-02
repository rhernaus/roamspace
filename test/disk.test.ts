/**
 * The disk of a workspace with everything real but the bucket: Podman, btrfs and restic. test/compat.sh runs this with the
 * image it built, and WORKSPACE_DISK, a folder on btrfs, and RESTIC. Without those, there is nothing to test.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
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
import { answerSaved } from "../src/saved.ts";

const { LENT_IMAGE: IMAGE, WORKSPACE_DISK: DISK, RESTIC } = process.env;

describe.skipIf(IMAGE === undefined || DISK === undefined || RESTIC === undefined).concurrent("a disk", () => {
  const root = fs.mkdtempSync(path.join(DISK ?? os.tmpdir(), "disk-"));
  const objects = new Map<string, WorkspaceRecords.StoredRecord>();
  const records = {
    read: (name: string) => Effect.sync(() => objects.get(name)),
    write: (name: string, record: WorkspaceRecords.WorkspaceRecord, etag: string | null) =>
      Effect.sync(() => (objects.get(name)?.etag ?? null) === etag && objects.set(name, { record, etag: JSON.stringify(record) }) !== undefined),
    // It never moved.
    readShared: () => Effect.succeed(undefined),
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
      primary: () => Effect.die("not used"),
      keyFile: path.join(root, "key"),
      rented: false,
      imagesFile: "",
      cacheDir: path.join(home, "cache"),
      binary: path.join(home, "restic"),
    }).pipe(Layer.provide(fromMaster));
    const layer = WorkspaceHost.layer({ directory: path.join(home, "workspaces"), machine: label, keyFile: path.join(root, "key") }).pipe(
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
    /** Until Docker beside it is ready, for five minutes. Stops at once if it does not start. */
    const docker = (name: string) =>
      use((host) =>
        Effect.gen(function* () {
          for (const end = Date.now() + 300_000; Date.now() < end; yield* Effect.sleep("250 millis")) {
            const how = yield* host.docker(name);
            if (how !== "starting") return how;
          }
          return "not ready in time";
        }),
      );
    /** As `inside`, while the service answers what it asks. */
    const served = (name: string, script: string) =>
      use((host) =>
        Effect.gen(function* () {
          const asks = makeAsks(path.join(home, "asks"));
          const ports = { workspaces: host, save: () => Effect.die("not asked for"), restart: () => Effect.die("not asked for"), cancel: () => Effect.die("not asked for"), out: (one: string) => asks.folders(one).out };
          const child = spawn("podman", ["exec", `roamspace-${read(name).id}`, "bash", "-c", script]);
          let [out, code] = ["", undefined as number | null | undefined];
          for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += chunk));
          child.on("close", (ended) => (code = ended));
          for (; code === undefined; yield* Effect.sleep("100 millis"))
            for (const { id, ask } of yield* asks.take(name, Date.now())) yield* answerSaved(ports, name, id, ask!, (answer) => asks.answer(name, id, answer));
          assert.strictEqual(code, 0, out);
          return out;
        }),
      );
    return { home, use, lease, read, directory, inside, docker, served };
  };
  const [a, b] = IMAGE === undefined || DISK === undefined || RESTIC === undefined ? [] : [machine("a"), machine("b")];
  const image = IMAGE!;
  /** Every file with its owner, rights, size and link. Not what a running workspace writes all the time. */
  const listing = (directory: string) =>
    execFileSync("podman", ["unshare", "sh", "-c", `cd "$1" && find system state volumes \\( -path state/t3 -o -path system/var/log -o -path state/home/.local/state \\) -prune -o -printf '%p %y %m %U %G %s %l\\n' | grep -v '^[^ ]* d ' | sort`, "sh", directory], { encoding: "utf8", maxBuffer: 1 << 28 });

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

    // The first machine still has its copy, and deletes only that.
    const { copies, frees } = await a!.use((host) => host.oldCopies("one"));
    const directory = a!.directory("one");
    assert.deepStrictEqual(copies, [{ directory, saved: true }]);
    assert.isAbove(frees ?? 0, 0);
    await a!.use((host) => host.removeCopies("one", copies));
    assert.isFalse(fs.existsSync(directory));
    assert.strictEqual(b!.inside("one", "cat /state/workspaces/site/a"), "work\nmore");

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

  it("finds and restores all that someone deleted, also Node and the other programs in /usr/local", { timeout: 900_000 }, async () => {
    await a!.use((host) => host.start({ name: "gone", create: { image } }));
    a!.inside("gone", `sudo bash -ec '
      useradd -m bob; mkdir -p /data/private; echo his > /data/private/note; chown -R bob /data/private; chmod 700 /data/private; ln /data/private/note /data/private/same
      ln -s nowhere /data/link; setfattr -n user.kind -v mine /data/link 2> /dev/null || true; touch -hd 2020-01-02T03:04:05 /data/private/note /data/private /data/link'
      mkdir -p /state/workspaces/site/docs && cd /state/workspaces/site && echo a > docs/a && echo b > b && git init -q && git add . && git -c user.name=x -c user.email=x@example.invalid commit -qm x`);
    /** Rights, owner, date, links and size of each. */
    const known = () => a!.inside("gone", "sudo find /usr/local /data /state/workspaces /state/mise -printf '%p %y %m %U:%G %T@ %n %s %l\\n' 2> /dev/null | grep -vE '^/(state/workspaces|usr/local|data) ' | awk '$2 == \"d\" { $7 = \"\" } 1' | sort");
    const before = known();
    await a!.use((host) => host.save("gone"));
    const nothing = await a!.served("gone", "workspace-restore --missing");
    assert.isBelow(nothing.split("\n").length, 12, nothing);
    a!.inside("gone", "sudo sh -c 'rm -rf /usr/local/* /data/private /data/link /state/workspaces/site'; ! command -v node; echo new > /state/workspaces/new");
    const list = await a!.served("gone", "workspace-restore --missing --before now");
    for (const line of [/^ {2}\/usr\/local\/bin\/ {2}\d+ files, /mu, /^ {2}\/data\/private\/ {2}2 files, 8 bytes$/mu, /^ {2}\/data\/link {2}/mu, /^ {2}\/state\/workspaces\/site\/ {2}/mu]) assert.match(list, line);
    assert.isBelow(list.split("\n").length, 40, list);
    assert.include(await a!.served("gone", "workspace-restore --missing --apply"), "All of it is back.");
    assert.strictEqual(a!.inside("gone", "cat /state/workspaces/new; rm /state/workspaces/new; node -p 1"), "new\n1");
    assert.deepStrictEqual(known().split("\n"), before.split("\n"));
    assert.strictEqual(a!.inside("gone", "git -C /state/workspaces/site status --short && git -C /state/workspaces/site fsck 2>&1"), "");
  });

  it("goes back to an older save and returns, with its system and volumes, also if it does not start anymore", { timeout: 900_000 }, async () => {
    const BUSYBOX = "docker.io/library/busybox:stable";
    const volume = (script: string) => `docker run --rm -v data:/v ${BUSYBOX} sh -c '${script}' 2> /dev/null`;
    const files = () => new Set(listing(a!.directory("back")).split("\n").filter((line) => /^(system\/(usr|data)|state\/workspaces|volumes\/data)\//u.test(line)));
    /** What only one of them has, so that a failure names the files. */
    const difference = (was: Set<string>, is: Set<string>) => [...[...was].filter((line) => !is.has(line)).map((line) => `gone: ${line}`), ...[...is].filter((line) => !was.has(line)).map((line) => `extra: ${line}`)].slice(0, 40);
    await a!.use((host) => host.start({ name: "back", create: { image } }));
    assert.strictEqual(await a!.docker("back"), "ready", "Docker before the save");
    a!.inside("back", `sudo bash -ec 'mkdir /data; echo old > /data/file; ln /data/file /data/same; useradd -m bob; echo his > /data/his; chown bob /data/his; chmod 600 /data/his'
      mkdir -p /state/workspaces/site/deps && echo dep > /state/workspaces/site/deps/a && echo old > /state/workspaces/site/work
      ${volume("echo old > /v/file; chown 999:70 /v/file; chmod 600 /v/file")}`);
    const old = files();
    assert.isAbove(old.size, 1000);
    const { id } = await a!.use((host) => host.save("back", "before the upgrade, to 19"));
    assert.strictEqual((await a!.use((host) => host.pick("back", {}))).note, "before the upgrade, to 19");

    // An agent breaks a lot. The container of a database would start by itself, and upgrade the older volume.
    a!.inside("back", `sudo bash -ec 'rm -rf /usr/bin/git /usr/lib/git-core /data/same; echo new > /data/file; echo extra > /usr/bin/extra; userdel bob'
      cd /state/workspaces/site && rm -rf deps && mkdir store && ln -s store deps && echo new > work
      ${volume("echo new > /v/file")}
      docker run -d --restart=always --name database -v data:/v ${BUSYBOX} sh -c 'echo upgraded >> /v/file; sleep 100000' > /dev/null 2>&1
      for _ in $(seq 1200); do ${volume("grep -q upgraded /v/file")} && exit; sleep 0.25; done; echo 'the container did not write in its volume'; exit 1`);
    const broken = files();
    const { before } = await a!.use((host) => host.start({ name: "back", save: id }));
    assert.deepStrictEqual(difference(old, files()), [], "all files are those of the save");
    assert.strictEqual(a!.inside("back", "git --version | cut -c1-3; cat /data/file /state/workspaces/site/work /state/workspaces/site/deps/a; sudo stat -c '%U %a %h' /data/his /data/same; ls /usr/bin/extra 2> /dev/null || true"), "git\nold\nold\ndep\nbob 600 1\nroot 644 2");
    assert.strictEqual(await a!.docker("back"), "ready", "Docker after going back");
    assert.strictEqual(a!.inside("back", `docker ps -aq | wc -l; ${volume("cat /v/file; stat -c \"%u:%g %a\" /v/file")}`), "0\nold\n999:70 600");

    // And it was a mistake. That save has a link where a folder with files is now, which restic cannot restore over.
    await a!.use((host) => host.start({ name: "back", save: before! }));
    assert.deepStrictEqual(difference(broken, files()), [], "all files are those from before going back");
    assert.strictEqual(a!.inside("back", "command -v git || echo no git; cat /data/file /state/workspaces/site/work; readlink /state/workspaces/site/deps"), "no git\nnew\nnew\nstore");
    assert.strictEqual(await a!.docker("back"), "ready", "Docker after the return");
    assert.strictEqual(a!.inside("back", volume("cat /v/file")), "new\nupgraded");
    await a!.use((host) => host.save("back"));
    assert.lengthOf(fs.readdirSync(path.dirname(a!.directory("back"))), 1, "only one disk is left after the next save");

    a!.inside("back", "sudo rm -rf /usr/bin");
    const refused = await a!.use((host) => host.start({ name: "back", restart: true })).then(() => "it started without /usr/bin", () => undefined);
    assert.isUndefined(refused);
    await a!.use((host) => host.start({ name: "back", save: id }));
    assert.strictEqual(a!.inside("back", "git --version | cut -c1-3; cat /state/workspaces/site/work"), "git\nold");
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

  const POSTGRES = "docker.io/library/postgres:17-alpine";
  /** Runs SQL in the Postgres of a workspace, once that is ready. For five minutes, and not if it has ended. */
  const SQL = `sql() {
    for _ in $(seq 1200); do
      docker exec db pg_isready -qh 127.0.0.1 -U postgres && { docker exec db psql -h 127.0.0.1 -U postgres -Atc "$1"; return; }
      [ "$(docker inspect -f '{{.State.Running}}' db)" = true ] || { docker logs --tail 9 db >&2; return 1; }
      sleep 0.25
    done; return 1; }`;
  const START = `docker run -d --name db -e POSTGRES_PASSWORD=x -v demo_db:/var/lib/postgresql/data ${POSTGRES} > /dev/null 2>&1`;

  it("has a Docker of its own, and its volumes are in each save and move along, also of a database that writes", { timeout: 900_000 }, async () => {
    await a!.use((host) => host.start({ name: "docker", create: { image } }));
    assert.strictEqual(await a!.docker("docker"), "ready");
    // Files in /state are the same in both, and belong to the same users.
    const run = "docker run --rm -v /state/workspaces:/w docker.io/library/busybox:stable sh -c 'echo made > /w/by-docker; id -u' 2> /dev/null";
    assert.strictEqual(a!.inside("docker", `${run}; stat -c '%U' /state/workspaces/by-docker; cat /state/workspaces/by-docker`), "0\nt3\nmade");
    // Testcontainers gives the socket to a container, by the path in DOCKER_HOST.
    assert.strictEqual(a!.inside("docker", "docker run --rm -v ${DOCKER_HOST#unix://}:/socket docker.io/library/busybox:stable sh -c '[ -S /socket ] && echo a socket'"), "a socket");
    // Users that only exist in a container, and their rights.
    a!.inside("docker", `set -e; docker volume create --label com.docker.compose.project=demo demo_db; ${START}
      docker run --rm -v users:/v ${POSTGRES} sh -c 'cd /v; for u in 0 999 1000; do echo $u > u$u; chown $u:$u u$u; done; chmod 600 u999'
      ${SQL}
      sql 'create table seen(n int primary key)'
      docker exec -d db sh -c 'i=0; while [ $i -lt 100000 ] && psql -h 127.0.0.1 -qU postgres -c "insert into seen values ($i)"; do echo $i > /tmp/next; mv /tmp/next /tmp/last; i=$((i+1)); done'
      for _ in $(seq 1200); do [ "$(docker exec db cat /tmp/last)" -ge 20 ] 2> /dev/null && break; sleep 0.25; done`);
    const confirmed = Number(a!.inside("docker", "docker exec db cat /tmp/last"));
    assert.isAtLeast(confirmed, 20);
    await a!.use((host) => host.save("docker"));

    // As if the first machine is gone. This one has never seen its Docker.
    await b!.use((host) => host.start({ name: "docker", continueFromLastSave: true }));
    assert.strictEqual(await b!.docker("docker"), "ready");
    assert.strictEqual(b!.inside("docker", "docker ps -aq | wc -l; docker volume ls -q | sort; docker volume inspect -f '{{json .Labels}}' demo_db"), '0\ndemo_db\nusers\n{"com.docker.compose.project":"demo"}');
    const [count, last] = b!.inside("docker", `${START}; ${SQL}; sql 'select count(*), max(n) from seen'`).split("|").map(Number);
    assert.isAtLeast(last!, confirmed, "what was confirmed before the save is there");
    assert.strictEqual(count, last! + 1, "and nothing in between is missing");
    assert.strictEqual(b!.inside("docker", `docker run --rm -v users:/v ${POSTGRES} sh -c 'cd /v; stat -c "%n %u:%g %a" u*'`), "u0 0:0 644\nu1000 1000:1000 644\nu999 999:999 600");

    // And back, with an ordinary move. The first machine first stops its old copy.
    assert.strictEqual(await a!.use((host) => host.supervise("docker")), "fenced");
    b!.inside("docker", `${SQL}; sql 'insert into seen values (-1)'`);
    await b!.use((host) => host.release("docker"));
    const volumes = (all: string) => all.split("\n").filter((line) => line.startsWith("volumes/"));
    const before = volumes(listing(b!.directory("docker")));
    assert.isAbove(before.length, 900);
    await a!.use((host) => host.start({ name: "docker" }));
    assert.deepStrictEqual(volumes(listing(a!.directory("docker"))), before);
    // It began with a snapshot of its old copy, so most of it is on this disk only once. In here, nothing writes: `du` gives up when a
    // file goes meanwhile.
    const du = execFileSync("podman", ["unshare", "btrfs", "filesystem", "du", "-s", "--raw", `${a!.directory("docker")}/system/usr`], { encoding: "utf8" });
    const [total, own] = /^ *(\d+) +(\d+) /mu.exec(du)!.slice(1).map(Number);
    assert.isBelow(own!, total! / 2, du);
    assert.strictEqual(await a!.docker("docker"), "ready");
    // Its images and containers stayed on this machine.
    assert.strictEqual(a!.inside("docker", `docker images -q | wc -l; docker start db; ${SQL}; sql 'select min(n), count(*) from seen'`), `2\ndb\n-1|${count! + 1}`);

    // One file from a save, by the name that Docker has for it.
    const mine = path.join(a!.home, "from-volume");
    fs.mkdirSync(mine);
    await a!.use((host) => host.bring({ name: "docker", file: "/images/volumes/demo_db/_data/PG_VERSION", directory: mine, for: "owner" }));
    assert.strictEqual(fs.readFileSync(path.join(mine, "PG_VERSION"), "utf8"), "17\n");

    // An old copy goes with the volumes on its disk, and leaves what is beside that.
    const old = b!.directory("docker");
    const { copies } = await b!.use((host) => host.oldCopies("docker"));
    assert.deepStrictEqual(copies, [{ directory: old, saved: true }]);
    await b!.use((host) => host.removeCopies("docker", copies));
    assert.isFalse(fs.existsSync(old));
    execFileSync("podman", ["volume", "exists", `roamspace-${b!.read("docker").id}-docker`]);
  });

  it("has a folder for large files that stays on the machine, and is in no save", { timeout: 900_000 }, async () => {
    const folder = path.join(root, "large");
    await a!.use((host) => host.start({ name: "large", create: { image, local: folder } }));
    assert.strictEqual(a!.inside("large", "cd /state/local && echo mine > mine && sudo sh -c 'mkdir -m 700 roots && echo theirs > roots/file' && sudo stat -c %U mine roots/file && findmnt -no TARGET /state/local"), "t3\nroot\n/state/local");
    assert.strictEqual(fs.readFileSync(path.join(folder, "mine"), "utf8"), "mine\n");
    // Docker gets the same one, and not the empty place on the disk.
    assert.strictEqual(await a!.docker("large"), "ready");
    assert.strictEqual(a!.inside("large", "docker run --rm -v /state/local:/w docker.io/library/busybox:stable cat /w/mine 2> /dev/null"), "mine");
    assert.isAbove((await a!.use((host) => host.measure(folder))) ?? 0, 0);

    await a!.use((host) => host.save("large"));
    assert.isUndefined((await a!.use((host) => host.history("large", "/state/local/mine"))).newest);
    await a!.use((host) => host.start({ name: "large", restart: true }));
    assert.strictEqual(a!.inside("large", "sudo cat /state/local/mine /state/local/roots/file"), "mine\ntheirs");

    await a!.use((host) => host.release("large"));
    await b!.use((host) => host.start({ name: "large" }));
    assert.strictEqual(b!.inside("large", "ls -A /state/local; findmnt -no TARGET /state/local; echo there > /state/local/there"), "/state/local");
    await b!.use((host) => host.release("large"));
    await a!.use((host) => host.start({ name: "large" }));
    assert.strictEqual(a!.inside("large", "ls /state/local"), "mine\nroots");

    await a!.use((host) => host.start({ name: "large", local: false }));
    assert.strictEqual(a!.inside("large", "ls -A /state/local"), "");
    // Also what belongs to others in the workspace.
    await a!.use((host) => host.erase(folder));
    assert.isFalse(fs.existsSync(folder));
  });

  it("takes the volumes along that Docker had before 0.20.0, and can go without Docker", { timeout: 900_000 }, async () => {
    const BUSYBOX = "docker.io/library/busybox:stable";
    const asRoot = (script: string, ...args: string[]) => execFileSync("podman", ["unshare", "sh", "-ec", script, "sh", ...args], { encoding: "utf8" }).trim();
    const compose = `cd /state/workspaces/shop && docker compose up 2>&1 | grep -E 'was here|already exists' | sed 's/.*| //'`;
    await a!.use((host) => host.start({ name: "volumes", create: { image } }));
    assert.strictEqual(await a!.docker("volumes"), "ready");
    a!.inside("volumes", `mkdir /state/workspaces/shop && cat > /state/workspaces/shop/compose.yaml <<'EOF'
services:
  one:
    image: ${BUSYBOX}
    command: sh -c 'echo "$$HOSTNAME was here" | sed s/^[0-9a-f]*/someone/ >> /data/log; cat /data/log'
    volumes: [db:/data]
volumes:
  db:
EOF
      docker volume create --label kept=yes old && docker run --rm -v old:/v ${BUSYBOX} sh -c 'echo mine > /v/file; chown 999:70 /v/file; chmod 600 /v/file' 2> /dev/null`);
    assert.strictEqual(a!.inside("volumes", compose), "someone was here");
    const { id } = a!.read("volumes");
    await a!.use((_host, containers) => containers.stop(id));

    // As that version left it, also with commands of its own.
    const directory = a!.directory("volumes");
    const beside = execFileSync("podman", ["volume", "inspect", "-f", "{{.Mountpoint}}", `roamspace-${id}-docker`], { encoding: "utf8" }).trim();
    asRoot('cd "$1/system/usr/local" && rm -rf bin/docker lib/docker && mkdir -p libexec/docker/cli-plugins && for one in bin/docker libexec/docker/cli-plugins/docker-compose; do printf "#!/bin/sh\\necho older\\n" > $one; chmod 755 $one; done', directory);
    asRoot('rm -rf "$2/volumes"; cp -a "$1/volumes" "$2/volumes"; rm -rf "$1/volumes"', directory, beside);
    const lease = a!.read("volumes");
    delete lease.current.docker;
    fs.writeFileSync(a!.lease("volumes"), JSON.stringify(lease));
    await a!.use((host) => host.start({ name: "volumes", restart: true }));
    assert.strictEqual(await a!.docker("volumes"), "ready");
    assert.strictEqual(asRoot('ls "$1/volumes"', beside), "metadata.db");
    assert.strictEqual(a!.inside("volumes", `docker volume inspect -f '{{json .Labels}}' old; docker run --rm -v old:/v ${BUSYBOX} sh -c 'cat /v/file; stat -c "%u:%g %a" /v/file'`), '{"kept":"yes"}\nmine\n999:70 600');
    assert.strictEqual(a!.inside("volumes", compose), "someone was here\nsomeone was here", "and Compose knows it as its own");
    assert.match(a!.inside("volumes", "docker compose version; docker buildx version"), /^Docker Compose version v\S+\n\S+\/buildx v/u);

    // Without it, the workspace goes on, and the volumes stay.
    await a!.use((host) => host.start({ name: "volumes", docker: false }));
    assert.strictEqual(await a!.docker("volumes"), "off");
    assert.include(a!.inside("volumes", "docker ps 2>&1 || true"), "Docker is off in this workspace");
    assert.isTrue(fs.existsSync(path.join(a!.directory("volumes"), "volumes/old")));
  });
});
