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
import { HELPER_IMAGE } from "../src/image.ts";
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
    return { home, use, lease, read, directory, inside, docker };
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
    // Users that only exist in a container, rights, links, a capability, and a volume whose files are in /state.
    a!.inside("docker", `set -e; docker volume create --label com.docker.compose.project=demo demo_db; ${START}
      docker run --rm -v odd:/v ${POSTGRES} sh -c 'cd /v; for u in 0 70 999 1000 1001 64534; do echo $u > u$u; chown $u:$u u$u; done; chmod 4755 u70; chmod 0 u999; ln u0 same; ln -s /etc/passwd link; mkfifo pipe; mkdir -m 700 shut; echo x > shut/in; chown -R 999 shut'
      mkdir /state/data; docker volume create -o type=none -o o=bind -o device=/state/data here; docker run --rm -v here:/v ${POSTGRES} sh -c 'echo there > /v/f'
      ${SQL}
      sql 'create table seen(n int primary key)'
      docker exec -d db sh -c 'i=0; while [ $i -lt 100000 ] && psql -h 127.0.0.1 -qU postgres -c "insert into seen values ($i)"; do echo $i > /tmp/last; i=$((i+1)); done'
      for _ in $(seq 1200); do [ "$(docker exec db cat /tmp/last 2> /dev/null || echo 0)" -lt 20 ] || break; sleep 0.25; done`);
    const confirmed = Number(a!.inside("docker", "docker exec db cat /tmp/last"));
    assert.isAtLeast(confirmed, 20);
    await a!.use((host) => host.save("docker"));

    // As if the first machine is gone. This one has never seen its Docker.
    await b!.use((host) => host.start({ name: "docker", continueFromLastSave: true }));
    assert.strictEqual(await b!.docker("docker"), "ready");
    assert.strictEqual(b!.inside("docker", "docker ps -aq | wc -l; docker volume ls -q | sort; docker volume inspect -f '{{json .Labels}}' demo_db; cat /state/data/f"), '0\ndemo_db\nhere\nodd\n{"com.docker.compose.project":"demo"}\nthere');
    const [count, last] = b!.inside("docker", `${START}; ${SQL}; sql 'select count(*), max(n) from seen'`).split("|").map(Number);
    assert.isAtLeast(last!, confirmed, "what was confirmed before the save is there");
    assert.strictEqual(count, last! + 1, "and nothing in between is missing");
    assert.strictEqual(b!.inside("docker", `docker run --rm -v odd:/v ${POSTGRES} sh -c 'cd /v; stat -c "%n %u:%g %a %h" u* shut/in; cat same; readlink link; [ -p pipe ] && echo pipe'`), "u0 0:0 644 2\nu1000 1000:1000 644 1\nu1001 1001:1001 644 1\nu64534 64534:64534 644 1\nu70 70:70 4755 1\nu999 999:999 0 1\nshut/in 999:0 644 1\n0\n/etc/passwd\npipe");

    // And back, with an ordinary move. The first machine first stops its old copy.
    assert.strictEqual(await a!.use((host) => host.supervise("docker")), "fenced");
    b!.inside("docker", `${SQL}; sql 'insert into seen values (-1)'`);
    await b!.use((host) => host.release("docker"));
    const volumes = (all: string) => all.split("\n").filter((line) => line.startsWith("volumes/"));
    const before = volumes(listing(b!.directory("docker")));
    assert.isAbove(before.length, 900);
    await a!.use((host) => host.start({ name: "docker" }));
    assert.deepStrictEqual(volumes(listing(a!.directory("docker"))), before);
    assert.strictEqual(await a!.docker("docker"), "ready");
    // Its images and containers stayed on this machine.
    assert.strictEqual(a!.inside("docker", `docker images -q | wc -l; docker start db; ${SQL}; sql 'select min(n), count(*) from seen'`), `2\ndb\n-1|${count! + 1}`);

    // One file from a save, by the name that Docker has for it.
    const mine = path.join(a!.home, "from-volume");
    fs.mkdirSync(mine);
    await a!.use((host) => host.bring({ name: "docker", file: "/images/volumes/demo_db/_data/PG_VERSION", directory: mine, for: "owner" }));
    assert.strictEqual(fs.readFileSync(path.join(mine, "PG_VERSION"), "utf8"), "17\n");
  });

  it("takes the volumes along that Docker had before 0.19.0, moves with them, and leaves nothing behind at a stop", { timeout: 900_000 }, async () => {
    const BUSYBOX = "docker.io/library/busybox:stable";
    const podman = (...args: string[]) => execFileSync("podman", args, { encoding: "utf8" }).trim();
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
    const helper = `roamspace-${id}-docker`;
    const unnamed = podman("inspect", "-f", '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}', helper).split("\n").filter((name) => name !== "" && name !== helper);
    assert.isNotEmpty(unnamed);
    await a!.use((_host, containers) => containers.stop(id));
    for (const name of [...unnamed, helper]) assert.strictEqual(spawnSync("podman", ["volume", "exists", name]).status, name === helper ? 0 : 1, name);

    // As that version left it, also with commands of its own.
    const directory = a!.directory("volumes");
    const beside = podman("volume", "inspect", "-f", "{{.Mountpoint}}", helper);
    asRoot('cd "$1/system/usr/local" && rm -rf bin/docker lib/docker && mkdir -p libexec/docker/cli-plugins && for one in bin/docker libexec/docker/cli-plugins/docker-compose; do printf "#!/bin/sh\\necho older\\n" > $one; chmod 755 $one; done', directory);
    asRoot('rm -rf "$2/volumes"; cp -a "$1/volumes" "$2/volumes"; rm -rf "$1/volumes"', directory, beside);
    const lease = a!.read("volumes");
    delete lease.current.docker;
    fs.writeFileSync(a!.lease("volumes"), JSON.stringify(lease));
    const { record } = objects.get("volumes")!;
    objects.set("volumes", { record: { ...record, docker: true }, etag: JSON.stringify({ ...record, docker: true }) });
    // It cannot leave without them, and that needs no Docker. This also starts it again.
    const refused = await a!.use((host) => Effect.flip(host.release("volumes")));
    assert.include(refused.message, "would stay on this machine: old, shop_db. Docker takes them along when the workspace starts, which it does again now");
    const left = () => a!.use((_host, containers) => containers.leftVolumes(id));
    assert.strictEqual(await a!.docker("volumes"), "ready");
    assert.deepStrictEqual(await left(), []);
    const see = `docker volume inspect -f '{{json .Labels}}' old; docker run --rm -v old:/v ${BUSYBOX} sh -c 'cat /v/file; stat -c "%u:%g %a" /v/file'`;
    assert.strictEqual(a!.inside("volumes", see), '{"kept":"yes"}\nmine\n999:70 600');
    assert.strictEqual(a!.inside("volumes", compose), "someone was here\nsomeone was here", "and Compose knows it as its own");
    assert.match(a!.inside("volumes", "docker compose version; docker buildx version; /usr/local/bin/docker"), /^Docker Compose version v\S+\n\S+\/buildx v.*\nolder$/u);

    // Another machine has some with the same names, and a list of its own.
    await a!.use((_host, containers) => containers.stop(id));
    asRoot('rm -rf "$2/volumes"; cp -a "$1/volumes" "$2/volumes"; echo theirs > "$2/volumes/old/_data/file"', directory, beside);
    await a!.use((host) => host.start({ name: "volumes" }));
    assert.strictEqual(await a!.docker("volumes"), "ready");
    assert.strictEqual(a!.inside("volumes", `docker volume ls -q; ${see}; docker volume inspect -f '{{json .Labels}}' old.old-1; docker run --rm -v old.old-1:/v ${BUSYBOX} cat /v/file`), 'old\nold.old-1\nshop_db\nshop_db.old-1\n{"kept":"yes"}\nmine\n999:70 600\nnull\ntheirs');
    assert.strictEqual(asRoot('ls "$1/volumes"; ls -A "$2/volumes/old" "$2/volumes/old.old-1"', beside, directory), `metadata.db\n${["old", "old.old-1"].map((one) => `${directory}/volumes/${one}:\n_data`).join("\n\n")}`);

    // A save has all of them, and nothing of one that Docker is still copying.
    asRoot('mkdir -p "$1/volumes/.next/_data"', directory);
    await a!.use((host) => host.save("volumes"));
    const mine = path.join(root, "all-volumes");
    fs.mkdirSync(mine);
    await a!.use((host) => host.bring({ name: "volumes", file: "/images/volumes", directory: mine, for: "owner" }));
    assert.deepStrictEqual(fs.readdirSync(path.join(mine, "volumes")).filter((one) => !one.startsWith("backing")).toSorted(), ["metadata.db", "old", "old.old-1", "shop_db", "shop_db.old-1"]);
    await a!.use((host) => host.release("volumes"));
    await b!.use((host) => host.start({ name: "volumes" }));
    assert.strictEqual(await b!.docker("volumes"), "ready");
    assert.strictEqual(b!.inside("volumes", `${see}; ${compose}`), '{"kept":"yes"}\nmine\n999:70 600\nsomeone was here\nsomeone was here\nsomeone was here');

    // It ends by itself. Then the next look says why, and starts it again.
    const there = `roamspace-${b!.read("volumes").id}-docker`;
    podman("kill", there);
    const problem = await b!.use((host) => Effect.flip(host.docker("volumes")));
    assert.include(problem.message, "it stopped");
    assert.strictEqual(b!.inside("volumes", "cat /run/away/out/docker"), "starting");

    // Without it, the workspace goes on, and the volumes stay.
    await b!.use((host) => host.start({ name: "volumes", docker: false }));
    assert.strictEqual(await b!.docker("volumes"), "off");
    assert.strictEqual(spawnSync("podman", ["container", "exists", there]).status, 1);
    assert.include(b!.inside("volumes", "docker ps 2>&1 || true"), "Docker is off in this workspace");
    assert.isTrue(fs.existsSync(path.join(b!.directory("volumes"), "volumes/old")));

    // This Docker makes its socket, and fails right after that. It is never ready, and its problem stays known at each try.
    const images = podman("volume", "inspect", "-f", "{{.Mountpoint}}", there);
    asRoot('mv "$1/containerd" "$1/containerd.away"; echo x > "$1/containerd"', images);
    await b!.use((host) => host.start({ name: "volumes", docker: true }));
    const seen = await b!.use((host) =>
      Effect.gen(function* () {
        const all: string[] = [];
        for (const end = Date.now() + 60_000; Date.now() < end; yield* Effect.sleep("100 millis"))
          all.push(yield* host.docker("volumes").pipe(Effect.catch(({ message }) => Effect.succeed(message.replaceAll("\n", " ")))));
        return all;
      }),
    );
    assert.isTrue(fs.lstatSync(path.join(b!.home, "workspaces/volumes/tmp/docker.sock")).isSocket(), "it leaves one behind");
    const first = seen.findIndex((how) => how !== "starting");
    assert.isAbove(first, 0);
    for (const how of seen.slice(first)) assert.match(how, /containerd root directory: mkdir \/images\/containerd: not a directory/u);
    asRoot('rm "$1/containerd"; mv "$1/containerd.away" "$1/containerd"', images);
    await b!.use((host) => host.start({ name: "volumes", docker: false }));

    // One that Docker cannot take along keeps it from starting, and says so.
    asRoot('mkdir -p "$1/volumes/odd/_data" "$1/volumes/odd/.new/in"', images);
    const cannot = await b!.use((host) => Effect.flip(Effect.andThen(host.start({ name: "volumes", docker: true }), Effect.gen(function* () {
      for (const end = Date.now() + 300_000; Date.now() < end; yield* Effect.sleep("250 millis")) yield* host.docker("volumes");
    }))));
    assert.match(cannot.message, /it stopped\. The volume odd cannot be marked\. Is the disk of Podman full\?\n[^\n]*Is a directory$/u);
    assert.include((await b!.use((host) => Effect.flip(host.release("volumes")))).message, "would stay on this machine: odd. Docker is taking them along");
    await b!.use((host) => host.release("volumes", true));
    assert.strictEqual(asRoot('ls "$1/volumes"', images), "odd");
  });

  it("takes volumes along with the commands that the helper has, and between two disks", { timeout: 300_000 }, async () => {
    await a!.use((_host, containers) => containers.prepareDocker);
    /** With this much room on the disk of the workspace. */
    const run = (room: string, before: string, after: string) => {
      const script = `mkdir -p /images/volumes; cd /images/volumes; ${before}\n(${WorkspaceContainers.takeAlong("/images/volumes", "/volumes")}\n)\necho "$?"; ${after}`;
      const { stdout, stderr } = spawnSync("podman", ["run", "--rm", "--network=none", "--tmpfs=/images:rw,size=64m", `--tmpfs=/volumes:rw,size=${room}`, "--user=0:0", HELPER_IMAGE, "sh", "-c", script], { encoding: "utf8" });
      return `${stdout}${stderr}`.trim();
    };
    const make = `mkdir -p db/_data ./-rf/_data "$(printf 'a\\n5 b')/_data"; dd if=/dev/zero of=db/_data/large bs=1M count=5 2> /dev/null; for one in ./*; do echo "$one" > "$one/_data/name"; done; chown 999:70 db/_data/name; echo labels > metadata.db`;
    assert.strictEqual(
      run("2g", make, "ls -A; cd /volumes; ls -Ab; cat metadata.db -- -rf/_data/name; stat -c '%u:%g %s' db/_data/name db/_data/large; ls -A db"),
      "0\nmetadata.db\n-rf\na\\n5\\ b\ndb\nmetadata.db\nlabels\n./-rf\n999:70 5\n0:0 5242880\n_data",
    );
    assert.match(run("1026m", make, "ls -A /volumes; ls -A db"), /^The volume db from before 0\.19\.0 needs 6 MB on the disk of the workspace, and all that are left need 6 MB\. There, 1024 MB have to stay free, and only 102\d MB are free now\.\n1\n[^]*metadata\.db\n\.roamspace\n_data$/u);
  });
});
