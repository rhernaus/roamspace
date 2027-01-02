import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../src/ProcessRunner.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import * as WorkspaceContents from "../src/Contents.ts";
import { closeStorage, forgetMove, switchPlace } from "../src/copying.ts";
import * as WorkspaceHost from "../src/Host.ts";
import { isSaveDue } from "../src/Machine.ts";
import * as WorkspaceRecords from "../src/Records.ts";
import * as WorkspaceSaves from "../src/Saves.ts";
import * as T3 from "../src/t3.ts";

const NAME = "demo";

/** One bucket and any number of machines. A machine is recreated after a crash, keeping its disk. */
const makeWorld = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const context = yield* Effect.context<Path.Path | SecureRandom.SecureRandom>();
  const directory = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(path.join(directory, "key"), "the save key\n");
  const objects = new Map<string, WorkspaceRecords.StoredRecord>();
  const snapshots = new Map<string, { workspace: string; work: string; whole?: boolean; note?: string | undefined; /** The other places that have it. */ places?: Array<string | undefined> }>();
  const isIn = (storage: string | undefined, id: string) => (snapshots.get(id)?.places ?? [undefined]).includes(storage);
  const containers = new Map<string, { directory: string; status: "running" | "paused"; devices?: boolean | undefined; local?: string | undefined; timeZone?: string | undefined; t3?: string }>();
  let backups = 0;
  let messageDuringStop = false;
  let size = 1;
  /** What goes on during an upload, which can take long. */
  let meanwhileUploading: Effect.Effect<void> = Effect.void;
  /** The disk of each machine's workspaces, and the one with all other folders. */
  const room = { workspaces: 2 ** 40, other: 2 ** 40, isOne: false };
  /** What this machine cannot do. */
  let cannot: "run" | "snapshot" | "see a subvolume" | "run Docker" | "save" | "restore" | "restore over a copy" | "gather" | undefined;
  /** For each restore, whether it began with a copy of the disk that was there. */
  const restores: Array<"copy" | "empty"> = [];
  /** With what each save was compared to know how much room it needs. */
  const weighed: string[] = [];
  /** What a save says of its size. */
  let most: number | undefined;
  /** Each upload, and whether it was of a whole disk. */
  const uploads: Array<{ directory: string; whole: boolean; at: number }> = [];
  const open = new Set<string>();
  const subvolumes = new Set<string>();
  /** Each time that the pieces of a thread database were put together. */
  const gathered: string[] = [];
  /** The helpers that run. */
  const docker = new Set<string>();
  /** The images and containers of Docker in a workspace, for each container. No save has them. */
  const volumes = new Set<string>();
  // Writes that left this machine without an answer and may still arrive.
  let holdWrites = false;
  const held: Array<() => boolean> = [];
  let busy = 0;
  let asking = 0;
  let awaited = 0;
  /** What `systemd-run` started in the workspace. */
  let jobs: ReadonlyArray<string> = [];
  /** Each restart of only T3 Code, with the image that it is from if that is another one. */
  const restartedT3: Array<string | undefined> = [];
  /** Whether the containers are of 0.27.0 or older. */
  let isOld = false;
  const entered: string[] = [];
  /** What happens just before old saves are looked for. */
  let meanwhile = () => {};
  /** What gets in just before something here takes the lock of the workspace. */
  let beforeLock: Effect.Effect<void> = Effect.void;
  /** In how many saves each search looked. */
  const searched: number[] = [];
  /** Which part of whose saves was checked, and what that finds. */
  const checks: string[] = [];
  let damage: string | null = null;
  const missingImages = new Set<string>();
  /** Each machine with an image that it has the programs of. */
  const prepared = new Set<string>();
  const offline = new Set<string>();
  const engineDown = new Set<string>();
  // Kills the process at one external step, before it happens or right after it took effect.
  let crash: { at: number; when: "before" | "after" } | undefined;
  let steps = 0;
  // What gets in just before one external step.
  let between: { at: number; act: Effect.Effect<unknown> } | undefined;
  /** What the storage says of where it went. */
  let moved: string | undefined;

  const external = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      const here = steps;
      steps += 1;
      if (between?.at === here) {
        const { act } = between;
        between = undefined;
        return Effect.andThen(Effect.andThen(act, Effect.sync(() => void (steps = here + 1))), effect);
      }
      // A killed process cannot clean up either.
      if (crash !== undefined && here > crash.at) return Effect.interrupt;
      if (crash?.at !== here) return effect;
      const { when } = crash;
      return when === "before" ? Effect.interrupt : Effect.andThen(effect, Effect.interrupt);
    });

  /** Where the files of `/state` are, in a disk or in a directory from before 0.18.0. */
  const homeOf = (directory: string) =>
    Effect.map(Effect.orDie(fs.exists(path.join(directory, "system"))), (disk) => (disk ? path.join(directory, "state") : directory));
  const file = (home: string) => path.join(home, "work.txt");
  const readHome = (home: string) => Effect.orElseSucceed(fs.readFileString(file(home)), () => "");
  const readWork = (directory: string) => Effect.flatMap(homeOf(directory), readHome);
  const refused = new WorkspaceContainers.ContainerError({ operation: "run a workspace", detail: "needs Podman" });

  const machine = (label: string) => {
    const unreachable = new WorkspaceRecords.StorageUnavailableError({
      detail: "offline",
      rejected: false,
    });
    const reach = <A>(
      effect: Effect.Effect<A, WorkspaceRecords.StorageUnavailableError>,
    ): Effect.Effect<A, WorkspaceRecords.StorageUnavailableError> =>
      external(Effect.suspend(() => (offline.has(label) ? Effect.fail(unreachable) : effect)));
    const engine = <A>(effect: Effect.Effect<A, WorkspaceContainers.ContainerError>) =>
      external(
        Effect.suspend(() =>
          engineDown.has(label)
            ? Effect.fail(
                new WorkspaceContainers.ContainerError({ operation: "answer", detail: "down" }),
              )
            : effect,
        ),
      );
    const records = WorkspaceRecords.WorkspaceRecords.of({
      read: (name) => reach(Effect.sync(() => objects.get(name))),
      names: reach(Effect.sync(() => [...objects.keys()])),
      size: Effect.succeed(0),
      write: (name, record, etag) =>
        reach(
          Effect.suspend(() => {
            const put = () => {
              if ((objects.get(name)?.etag ?? null) !== etag) return false;
              // As in a real bucket, the same contents have the same ETag.
              objects.set(name, { record, etag: JSON.stringify(record) });
              return true;
            };
            if (!holdWrites) return Effect.succeed(put());
            held.push(put);
            return Effect.fail(unreachable);
          }),
        ),
      verify: Effect.void,
      reportLink: () => Effect.succeed(""),
      report: () => Effect.succeed(undefined),
      forgetReport: () => Effect.void,
      objects: {
        link: () => Effect.succeed(""),
        read: () => Effect.succeed(undefined),
        write: () => Effect.void,
        remove: () => Effect.void,
      },
      files: {
        all: () => Effect.succeed([]),
        top: Effect.succeed({ files: [], folders: [] }),
        read: () => Effect.succeed(undefined),
        write: (_key, bytes) => reach(Effect.sync(() => void (moved = new TextDecoder().decode(bytes)))),
        remove: () => reach(Effect.sync(() => void (moved = undefined))),
      },
      readShared: () => reach(Effect.sync(() => (moved === undefined ? undefined : { text: moved, etag: "" }))),
      writeShared: () => Effect.succeed(true),
    });
    const ports = Layer.mergeAll(
      Layer.succeed(WorkspaceRecords.WorkspaceRecords, records),
      Layer.succeed(WorkspaceContainers.WorkspaceContainers, {
        status: (id) => engine(Effect.sync(() => containers.get(id)?.status ?? "absent")),
        isOutdated: () => Effect.succeed(false),
        refresh: Effect.void,
        built: () => Effect.succeed(null),
        loaded: () => Effect.void,
        isPrepared: (image) => Effect.sync(() => prepared.has(`${label} ${image}`)),
        prepare: (image) => Effect.sync(() => void prepared.add(`${label} ${image}`)),
        canRun: Effect.suspend(() => (cannot === "run" ? Effect.fail(refused) : Effect.void)),
        asRoot: [],
        fetch: (image) =>
          external(
            missingImages.has(image)
              ? Effect.fail(
                  new WorkspaceContainers.ContainerError({
                    operation: `get the image ${image}`,
                    detail: "not found",
                  }),
                )
              : Effect.void,
          ),
        launch: (spec) =>
          engine(
            Effect.gen(function* () {
              assert.strictEqual(open.size, 0, "a program in another workspace cannot delete its files");
              // An engine makes a folder that is missing, and T3 Code would start empty in it.
              for (const part of ["system/etc", "state"])
                assert.isTrue(yield* Effect.orDie(fs.exists(path.join(spec.directory, part))), `${part} is there`);
              assert.deepStrictEqual(yield* Effect.orDie(fs.readDirectory(spec.tmp)), []);
              // An agent broke the system of this one.
              if ((yield* readWork(spec.directory)).includes("broken"))
                return yield* Effect.fail(new WorkspaceContainers.ContainerError({ operation: "start the workspace", detail: "it is broken" }));
              yield* Effect.orDie(fs.makeDirectory(path.join(spec.directory, "state/t3"), { recursive: true }));
              containers.set(spec.id, { directory: spec.directory, status: "running", devices: spec.devices, local: spec.local, timeZone: spec.timeZone, t3: spec.image });
            }),
          ),
        hasT3Of: ({ id }, image) => engine(Effect.sync(() => containers.get(id)?.t3 === image)),
        canRestartT3: (_id, image) => engine(Effect.sync(() => !isOld && image !== "with:variables")),
        restartT3: (spec, image) =>
          engine(
            Effect.suspend(() => {
              restartedT3.push(image);
              if (image !== "broken:1") return Effect.sync(() => void Object.assign(containers.get(spec.id)!, image === undefined ? {} : { t3: image }));
              // It ends with the container.
              containers.delete(spec.id);
              return Effect.fail(new WorkspaceContainers.ContainerError({ operation: "restart T3 Code", detail: "it stopped during startup" }));
            }),
          ),
        unpause: (id) =>
          engine(
            Effect.sync(() => {
              containers.get(id)!.status = "running";
            }),
          ),
        devices: Effect.succeed({ flags: [], found: [], problems: [] }),
        prepareDocker: Effect.suspend(() =>
          cannot === "run Docker" ? Effect.fail(new WorkspaceContainers.ContainerError({ operation: "run Docker", detail: "needs crun" })) : Effect.void,
        ),
        attachDocker: (spec) =>
          engine(
            Effect.sync(() => {
              // It writes on that disk, and uses the network of that container.
              assert.strictEqual(containers.get(spec.id)?.directory, spec.directory);
              assert.strictEqual(containers.get(spec.id)?.local, spec.local);
              volumes.add(spec.id);
              const isNew = !docker.has(spec.id);
              docker.add(spec.id);
              return isNew ? ("starting" as const) : ("ready" as const);
            }),
          ),
        forgetDocker: (id) => engine(Effect.sync(() => void volumes.delete(id))),
        tidy: () => Effect.succeed([]),
        erase: (directory) => external(Effect.orDie(fs.remove(directory, { recursive: true, force: true }))),
        own: () => Effect.void,
        furnish: (_image, _name, directory) =>
          external(Effect.orDie(fs.makeDirectory(path.join(directory, "system/etc"), { recursive: true }))),
        // Cut off, half of it is there.
        adopt: (from, state) =>
          Effect.andThen(
            external(Effect.orDie(fs.makeDirectory(state))),
            external(Effect.orDie(fs.copy(from, state, { overwrite: true }))),
          ),
        stop: (id) =>
          engine(
            Effect.sync(() => {
              docker.delete(id);
              containers.delete(id);
            }),
          ),
        exec: () => Effect.succeed(""),
        jobs: (id) => external(Effect.sync(() => (containers.has(id) ? jobs : []))),
        hear: () => Effect.succeed(0),
        enter: (id) =>
          Effect.sync(() => {
            entered.push(containers.get(id)?.status ?? "absent");
            return 3;
          }),
        extract: () => Effect.void,
        lend: () => Effect.succeed({ port: 1, hostKey: "" }),
        lent: Effect.succeed([]),
        endLent: () => Effect.void,
      }),
      Layer.succeed(WorkspaceSaves.WorkspaceSaves, {
        backup: (input) =>
          external(
            cannot === "save" ? Effect.fail(new WorkspaceSaves.SaveError({ operation: "save", detail: "no room" })) : Effect.map(readWork(input.directory), (work) => {
              backups += 1;
              uploads.push({ directory: input.directory, whole: input.whole, at: input.at });
              const id = String(backups).padStart(64, "0");
              snapshots.set(id, { workspace: input.of.workspace, work, whole: input.whole, note: input.note, places: [input.of.storage] });
              return id;
            }).pipe(Effect.tap(() => meanwhileUploading)),
          ),
        restore: ({ storage }, snapshot, target) =>
          external(
            Effect.andThen(
              Effect.gen(function* () {
                const isCopy = (yield* Effect.orDie(fs.readDirectory(target))).length > 0;
                restores.push(isCopy ? "copy" : "empty");
                if (cannot === "restore" || (cannot === "restore over a copy" && isCopy))
                  return yield* new WorkspaceSaves.SaveError({ operation: "restore", detail: "directory not empty" });
                for (const left of yield* Effect.orDie(fs.readDirectory(target))) yield* Effect.orDie(fs.remove(path.join(target, left), { recursive: true }));
              }),
              Effect.orDie(
                Effect.gen(function* () {
                  assert.isTrue(isIn(storage, snapshot), "the place has that save");
                  const { work, whole = true } = snapshots.get(snapshot)!;
                  if (whole) yield* fs.makeDirectory(path.join(target, "system/etc"), { recursive: true });
                  if (whole) yield* fs.makeDirectory(path.join(target, "state"));
                  yield* fs.writeFileString(file(yield* homeOf(target)), work);
                  return whole;
                }),
              ),
            ),
          ),
        all: ({ workspace, storage }) =>
          external(
            Effect.sync(() =>
              [...snapshots].flatMap(([id, save]) => (save.workspace === workspace && isIn(storage, id) ? [{ id, at: Number(id), whole: save.whole ?? true }] : [])),
            ),
          ),
        // A file is there if the work has its name on a line of its own. Its version is how much work there is.
        find: (_workspace, some, wanted) =>
          external(
            Effect.sync(() => {
              searched.push(some.length);
              return new Map(
                some.flatMap(({ id }) => {
                  const { work } = snapshots.get(id)!;
                  const has = work.split("\n").includes(path.basename(wanted));
                  return has ? [[id, { kind: "file" as const, size: Math.max(size, work.length), changed: "" }] as const] : [];
                }),
              );
            }),
          ),
        list: () => Effect.void,
        weigh: (_workspace, _save, _file, target) => Effect.sync(() => (weighed.push(target), size)),
        most: () => Effect.sync(() => most),
        bring: (_workspace, { id }, _file, target) =>
          external(Effect.orDie(fs.writeFileString(path.join(target, "brought"), snapshots.get(id)!.work))),
        // The most that a setting could ever delete.
        surplus: ({ workspace }, _keep, always) =>
          external(
            Effect.sync(() => meanwhile()).pipe(Effect.map(() =>
              [...snapshots].flatMap(([id, save]) =>
                save.workspace === workspace && !always.includes(id) ? [id] : [],
              ),
            )),
          ),
        free: () => external(Effect.void),
        thin: (_workspace, ids) =>
          external(
            Effect.sync(() => {
              for (const id of ids) snapshots.delete(id);
            }),
          ),
        check: ({ workspace }, part) => Effect.sync(() => (checks.push(`${workspace} ${part}`), damage)),
        remove: ({ workspace }) =>
          external(
            Effect.sync(() => {
              for (const [id, save] of snapshots)
                if (save.workspace === workspace) snapshots.delete(id);
            }),
          ),
        findImage: () => Effect.succeed(undefined),
        loadImage: () => Effect.void,
        keepImage: () => Effect.void,
        prepare: Effect.void,
      }),
      Layer.succeed(WorkspaceContents.WorkspaceContents, {
        // Every line of work is one finished turn.
        runs: (state) =>
          Effect.gen(function* () {
            const stopped = ![...containers.values()].some((c) => [c.directory, path.join(c.directory, "state")].includes(state));
            if (stopped && messageDuringStop) {
              messageDuringStop = false;
              yield* Effect.orDie(fs.writeFileString(file(state), "late\n", { flag: "a" }));
            }
            return { busy, total: (yield* readHome(state)).split("\n").length };
          }),
        asking: () => Effect.sync(() => asking),
        awaited: () => Effect.sync(() => awaited),
        work: () =>
          Effect.sync(() => {
            const [asks, works, awaits] = [Math.min(asking, busy), Math.max(busy - asking, 0), awaited].map((count) => Array.from({ length: count }, (_, i) => `Title ${i + 1}`)) as [string[], string[], string[]];
            return { asks, works, awaits };
          }),
        chat: () => Effect.succeed([]),
        check: () => Effect.void,
        protect: (parent, how) => Effect.sync(() => void (how === "open" ? open.add(parent) : open.delete(parent))),
        canCreate: () => Effect.void,
        disk: (folder) =>
          Effect.sync(() => {
            const what = folder.startsWith(directory + path.sep) || room.isOne ? "workspaces" : "other";
            return { id: what, at: `/${what}`, free: room[what] };
          }),
        create: (directory) =>
          external(
            Effect.suspend(() => {
              // The one for /tmp is beside the disks.
              if (path.basename(directory) !== "tmp") assert.isTrue(open.has(path.dirname(directory)));
              subvolumes.add(directory);
              return Effect.orDie(fs.makeDirectory(directory, { mode: 0o700 }));
            }),
          ),
        snapshot: (source, target) =>
          external(
            Effect.suspend(() => {
              if (cannot === "snapshot")
                return Effect.fail(new WorkspaceContents.WorkspaceContentsError({ detail: "Not a subvolume." }));
              subvolumes.add(target);
              return Effect.orDie(fs.copy(source, target));
            }),
          ),
        mustBeWhole: () =>
          Effect.suspend(() =>
            cannot === "see a subvolume" ? Effect.fail(new WorkspaceContents.WorkspaceContentsError({ detail: "A save would miss it." })) : Effect.void,
          ),
        frees: (directories) => Effect.succeed(directories.length),
        measure: () => Effect.succeed(size),
        drop: (directory) =>
          Effect.suspend(() =>
            subvolumes.has(directory)
              ? external(
                  Effect.orDie(fs.remove(directory, { recursive: true, force: true })).pipe(
                    Effect.map(() => subvolumes.delete(directory)),
                  ),
                )
              : Effect.succeed(false),
          ),
        forgetAddresses: (state) =>
          Effect.orDie(fs.writeFileString(path.join(state, "unlinked"), "")),
        separateHistory: (state, epoch) =>
          Effect.orDie(fs.writeFileString(path.join(state, "separated"), String(epoch))),
        endTurns: (state) => Effect.orDie(fs.writeFileString(path.join(state, "ended"), "")),
        gather: (state) =>
          Effect.suspend(() => {
            gathered.push(state);
            return cannot === "gather" ? Effect.fail(new WorkspaceContents.WorkspaceContentsError({ detail: "No room." })) : Effect.void;
          }),
        sync: () => Effect.void,
      }),
    );
    // Built for every call: nothing but the disk survives a crash.
    const use = <A, E>(
      run: (host: WorkspaceHost.WorkspaceHost["Service"]) => Effect.Effect<A, E>,
    ) =>
      WorkspaceHost.WorkspaceHost.pipe(
        Effect.flatMap(run),
        Effect.provide(
          WorkspaceHost.layer({ directory: path.join(directory, label), machine: label, keyFile: path.join(directory, "key") }).pipe(
            Layer.provide(ports),
            // A crash can also come between two removals on this disk.
            Layer.provide(
              Layer.succeed(FileSystem.FileSystem, {
                ...fs,
                remove: (target, options) => external(fs.remove(target, options)),
                makeDirectory: (target, options) =>
                  Effect.andThen(Effect.suspend(() => (target.endsWith(`${NAME}/states`) ? beforeLock : Effect.void)), fs.makeDirectory(target, options)),
              }),
            ),
          ),
        ),
        Effect.provideContext(context),
      );
    const running = Effect.sync(() =>
      [...containers.values()].filter((c) =>
        c.directory.startsWith(path.join(directory, label) + path.sep),
      ),
    );
    return {
      start: (input?: Omit<WorkspaceHost.StartInput, "name">) =>
        use((host) => host.start({ name: NAME, ...input })),
      release: use((host) => host.release(NAME)),
      /** What `roamspace storage primary` does with the old storage, and how it undoes that. */
      close: closeStorage(records, { endpoint: "https://new.example.com", bucket: "b", prefix: "home", region: "r", accessKeyId: "id", secretAccessKey: "s" }, "key"),
      open: forgetMove(records),
      /** What `roamspace storage primary` does for one workspace. Whoever asks for what the one place has, finds that in the other one too. */
      move: (to: string | undefined) =>
        switchPlace({
          ...{ records, name: NAME, storage: to },
          filesOf: (storage) =>
            Effect.sync(() => {
              for (const [id, save] of snapshots) if (isIn(storage, id)) save.places = [...new Set([...(save.places ?? [undefined]), to])];
              const all = (folder: string) =>
                external(Effect.sync(() => (folder.endsWith("/snapshots/") ? [...snapshots.keys()].flatMap((id) => (isIn(storage, id) ? [{ key: `${folder}${id}`, size: 1 }] : [])) : [])));
              return { ...records.files, all };
            }),
        }),
      save: use((host) => host.save(NAME)),
      /** By one service, which stays, with this much time before each. */
      saves: (...pauses: ReadonlyArray<Duration.Input>) => use((host) => Effect.forEach(pauses, (pause) => Effect.andThen(TestClock.adjust(pause), host.save(NAME)))),
      pick: (which: { save?: string; before?: number }) => use((host) => host.pick(NAME, which)),
      history: (wanted?: string) => use((host) => host.history(NAME, wanted)),
      bring: (wanted: string, to: string, save?: string, before?: number) =>
        use((host) => host.bring({ name: NAME, file: wanted, save, before, directory: to, for: "workspace" })),
      check: use((host) => host.check(NAME, 3)),
      weigh: use((host) => host.weigh(NAME)),
      weighMost: use((host) => host.weighMost(NAME)),
      weighKeep: use((host) => host.weighKeep(NAME, KEEP)),
      thin: use((host) => host.thin(NAME, KEEP)),
      enter: use((host) => host.enter(NAME, ["true"], false)),
      prepareNext: use((host) => host.prepareFor(NAME, objects.get(NAME)!.record)),
      plan: (force = false) => use((host) => host.planRemoval({ name: NAME, force })),
      remove: (force = false) =>
        use((host) =>
          Effect.flatMap(host.planRemoval({ name: NAME, force }), (planned) =>
            host.remove({ name: NAME, force, planned }),
          ),
        ),
      removePlanned: (planned: WorkspaceHost.Removal, force = false) =>
        use((host) => host.remove({ name: NAME, force, planned })),
      copies: use((host) => host.oldCopies(NAME)),
      removeCopies: (planned: ReadonlyArray<WorkspaceHost.OldCopy>) => use((host) => host.removeCopies(NAME, planned)),
      supervise: use((host) => host.supervise(NAME)),
      busy: use((host) => host.busy(NAME)),
      busyForT3: use((host) => host.busy(NAME, { onlyT3: true })),
      docker: use((host) => host.docker(NAME)),
      localFolder: use((host) => host.localFolder(NAME)),
      status: use((host) => host.status(NAME)),
      one: (name = NAME) => use((host) => host.one(name)),
      all: use((host) => host.all),
      disk: path.join(directory, label),
      running,
      /** Turns the workspace that runs here into one that roamspace 0.15.0 made and started. */
      age: Effect.gen(function* () {
        const [container] = yield* running;
        const directory = container!.directory;
        const files = path.join(directory, "state");
        for (const entry of yield* fs.readDirectory(files)) yield* fs.rename(path.join(files, entry), path.join(directory, entry));
        yield* fs.remove(files, { recursive: true });
        yield* fs.remove(path.join(directory, "system"), { recursive: true });
        const leaseFile = path.join(directory, "../../lease.json");
        const lease = JSON.parse(yield* fs.readFileString(leaseFile));
        delete lease.current.disk;
        yield* fs.writeFileString(leaseFile, JSON.stringify(lease));
        const { record } = objects.get(NAME)!;
        const old = { ...record, version: 1 as const };
        objects.set(NAME, { record: old, etag: JSON.stringify(old) });
        for (const save of snapshots.values()) save.whole = false;
        return directory;
      }),
      /** What a user on this machine sees, or undefined when nothing runs here. */
      work: Effect.gen(function* () {
        const [container] = yield* running;
        return container === undefined ? undefined : yield* readWork(container.directory);
      }),
      write: (line: string) =>
        Effect.gen(function* () {
          const [container] = yield* running;
          yield* fs.writeFileString(file(yield* homeOf(container!.directory)), `${line}\n`, { flag: "a" });
        }),
    };
  };

  return {
    machine,
    objects,
    offline,
    engineDown,
    snapshots,
    containers,
    restartedT3,
    setOld: (is: boolean) => {
      isOld = is;
    },
    entered,
    searched,
    checks,
    break: (what: string) => void (damage = what),
    onLock: (what: Effect.Effect<void>) => {
      beforeLock = what;
    },
    onSurplus: (what: () => void) => {
      meanwhile = what;
    },
    docker,
    volumes,
    restores,
    weighed,
    setMost: (bytes: number | undefined) => {
      most = bytes;
    },
    uploads,
    subvolumes,
    gathered,
    makeUnable: (what: typeof cannot) => {
      cannot = what;
    },
    room,
    onUpload: (what: Effect.Effect<void>) => {
      meanwhileUploading = what;
    },
    grow: (bytes: number) => {
      size = bytes;
    },
    holdWrites: (hold: boolean) => {
      holdWrites = hold;
    },
    held,
    missingImages,
    setBusy: (runs: number) => {
      busy = runs;
    },
    setAwaited: (tasks: number) => {
      awaited = tasks;
    },
    setJobs: (names: ReadonlyArray<string>) => {
      jobs = names;
    },
    setAsking: (questions: number) => {
      asking = questions;
    },
    messageDuringStop: () => {
      messageDuringStop = true;
    },
    /** Runs `effect`, and all of `act` just before its external step `at`. Undefined once it has fewer steps. */
    during: <A, E, R>(at: number, effect: Effect.Effect<A, E, R>, act: Effect.Effect<unknown>) =>
      Effect.gen(function* () {
        steps = 0;
        between = { at, act };
        const done = yield* Effect.exit(effect);
        const wasReached = between === undefined;
        between = undefined;
        return wasReached ? done : undefined;
      }),
    /** Runs `effect` with a crash at external step `at`. False once the effect has fewer steps. */
    crashing: <A, E, R>(at: number, when: "before" | "after", effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        steps = 0;
        crash = { at, when };
        yield* Effect.exit(effect);
        crash = undefined;
        return steps > at;
      }),
  };
});

const KEEP = { days: 1, daily: 0, monthly: 0 };
const provide = Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer));

/** Repeats a scenario in a fresh world, crashing it at each external step in turn. */
const atEveryStep = <E, R>(
  scenario: (at: number, when: "before" | "after") => Effect.Effect<boolean, E, R>,
) => Effect.map(atEveryStepOf(scenario), (crashes) => assert.isAtLeast(crashes, 8));
/** The same for something short. Gives how many there were. */
const atEveryStepOf = <E, R>(scenario: (at: number, when: "before" | "after") => Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    let crashes = 0;
    for (const when of ["before", "after"] as const)
      for (let at = 0; yield* scenario(at, when); at += 1) crashes += 1;
    assert.isAbove(crashes, 0);
    return crashes;
  });

const image = "image:1";

it.effect("a return begins with the older copy that is there, and loses nothing and never runs that copy, whenever it breaks off", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        yield* b.start({ create: { image } });
        yield* b.write("one");
        yield* b.release;
        yield* a.start();
        yield* a.write("two");
        yield* a.release;

        const crashed = yield* world.crashing(at, when, b.start());
        // The service may come back first, and may run any number of times.
        yield* b.supervise;
        yield* b.supervise;
        const label = `step ${at} ${when}`;
        assert.include([undefined, "one\ntwo\n"], yield* b.work, label);
        yield* b.start();
        assert.strictEqual(yield* b.work, "one\ntwo\n", label);
        assert.deepStrictEqual([(yield* a.running).length, (yield* b.running).length], [0, 1], label);
        yield* b.write("three");
        yield* b.save;
        assert.lengthOf(yield* statesOf(b), 1, label);
        assert.deepStrictEqual((yield* b.status).kept, [], label);
        yield* b.release;
        yield* a.start();
        assert.strictEqual(yield* a.work, "one\ntwo\nthree\n", label);
        // Only the first one was on a machine that never had it.
        assert.deepStrictEqual([world.restores[0], [...new Set(world.restores.slice(1))]], ["empty", ["copy"]], label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("a start after an interrupted release takes the files that are here, with what no save has", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const world = yield* makeWorld;
        const a = world.machine("a");
        yield* a.start({ create: { image } });
        yield* a.write("one");
        const old = yield* a.age;
        yield* fs.writeFileString(`${old}/only-here`, "");
        const crashed = yield* world.crashing(at, when, a.release);
        yield* a.start({ restart: true });
        const { directory } = (yield* a.running)[0]!;
        assert.isTrue(yield* fs.exists(`${directory}/state/only-here`), `step ${at} ${when}`);
        assert.strictEqual(yield* a.work, "one\n");
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("an interrupted release loses nothing and never leaves two copies running", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        yield* a.start({ create: { image } });
        yield* a.write("one");
        const crashed = yield* world.crashing(at, when, a.release);
        const label = `step ${at} ${when}`;

        const elsewhere = yield* Effect.exit(b.start());
        if (Exit.isSuccess(elsewhere)) {
          assert.strictEqual(yield* b.work, "one\n", label);
          assert.lengthOf(yield* a.running, 0, label);
          yield* a.supervise;
          assert.lengthOf(yield* a.running, 0, label);
          return crashed;
        }
        yield* a.supervise;
        const still = yield* a.work;
        if (still !== undefined) assert.strictEqual(still, "one\n", label);
        if (still !== undefined) yield* a.release;
        yield* b.start();
        assert.strictEqual(yield* b.work, "one\n", label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("an interrupted save changes nothing, and the next one has all work", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const a = world.machine("a");
        yield* a.start({ create: { image } });
        yield* a.write("one");
        const crashed = yield* world.crashing(at, when, a.save);
        assert.strictEqual(yield* a.supervise, "running", `step ${at} ${when}`);
        assert.strictEqual(yield* a.work, "one\n");
        yield* a.save;
        assert.strictEqual([...world.snapshots.values()].at(-1)?.work, "one\n");
        return crashed;
      }),
    ),
  ).pipe(provide),
);

/** How a workspace of roamspace 0.15.0 can come to its first start with this version. */
const JUMPS = {
  "that restarts": (a: Machine) => Effect.asVoid(a.start({ restart: true })),
  "whose machine restarted": (a: Machine) => Effect.asVoid(a.supervise),
  "that was released": (a: Machine) => Effect.asVoid(a.start()),
};
type Machine = ReturnType<Effect.Success<typeof makeWorld>["machine"]>;

it.effect.each(Object.keys(JUMPS) as Array<keyof typeof JUMPS>)("an old workspace %s gets a disk of its own, and loses nothing at any moment", (how) =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        const label = `step ${at} ${when}`;
        yield* a.start({ create: { image } });
        yield* a.write("one");
        yield* a.save;
        yield* a.write("two");
        const old = yield* a.age;
        if (how === "that was released") yield* a.release;
        if (how === "whose machine restarted") world.containers.clear();

        const crashed = yield* world.crashing(at, when, JUMPS[how](a));
        // Until a save has the new disk, the old files are whole.
        assert.strictEqual(yield* fs.readFileString(`${old}/work.txt`), "one\ntwo\n", label);
        // Whatever comes next: the service, or the same command again.
        yield* a.supervise;
        const seen = yield* a.work;
        assert.include([undefined, "one\ntwo\n"], seen, label);
        yield* JUMPS[how](a);
        assert.strictEqual(yield* a.work, "one\ntwo\n", label);
        assert.strictEqual(world.objects.get(NAME)!.record.version, 2, label);
        assert.lengthOf(yield* a.running, 1, label);
        // They are the same files, so nobody has to look at them.
        assert.deepStrictEqual((yield* a.status).kept, [], label);
        assert.isTrue(yield* fs.exists(old), label);

        yield* a.write("three");
        yield* a.save;
        assert.lengthOf(yield* fs.readDirectory(`${a.disk}/${NAME}/states`), 1, label);
        assert.strictEqual(yield* a.work, "one\ntwo\nthree\n", label);
        yield* a.release;
        yield* b.start();
        assert.strictEqual(yield* b.work, "one\ntwo\nthree\n", label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("a restart that gets in at any moment of a save keeps its new disk", () =>
  Effect.gen(function* () {
    for (const kind of ["old", "new"])
      for (const turn of [1, 2, 3])
        yield* Effect.gen(function* () {
          const world = yield* makeWorld;
          const a = world.machine("a");
          const label = `${kind}, before lock ${turn}`;
          yield* a.start({ create: { image } });
          yield* a.write("one");
          if (kind === "old") yield* a.age;
          let count = 0;
          world.onLock(
            Effect.suspend(() => {
              count += 1;
              if (count !== turn) return Effect.void;
              world.onLock(Effect.void);
              return Effect.orDie(Effect.asVoid(a.start({ restart: true })));
            }),
          );
          // It can fail, because the workspace has another claim now. The next one then has all work.
          yield* Effect.exit(a.save);
          world.onLock(Effect.void);
          assert.strictEqual(yield* a.supervise, "running", label);
          assert.strictEqual(yield* a.work, "one\n", label);
          yield* a.save;
          assert.strictEqual([...world.snapshots.values()].at(-1)!.work, "one\n", label);
        }).pipe(Effect.scoped);
  }).pipe(provide),
);

it.effect("an old save gets a disk of its own on the next machine, also after a crash at any step", () =>
  Effect.forEach([true, false], (isLost) =>
    atEveryStep((at, when) =>
      Effect.scoped(
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const [a, b] = [world.machine("a"), world.machine("b")];
          const label = `step ${at} ${when}`;
          yield* a.start({ create: { image } });
          yield* a.write("one");
          yield* a.age;
          yield* isLost ? a.save : a.release;
          assert.isFalse([...world.snapshots.values()].at(-1)!.whole);
          const jump = b.start({ continueFromLastSave: isLost });
          const crashed = yield* world.crashing(at, when, jump);
          yield* b.supervise;
          yield* jump;
          assert.strictEqual(yield* b.work, "one\n", label);
          yield* b.save;
          assert.isTrue([...world.snapshots.values()].at(-1)!.whole, label);
          assert.lengthOf(yield* (yield* FileSystem.FileSystem).readDirectory(`${b.disk}/${NAME}/states`), 1, label);
          // The machine that was lost comes back with its old files. They stay there, and do not start.
          assert.strictEqual(yield* a.supervise, isLost ? "fenced" : "not-here", label);
          assert.lengthOf((yield* a.status).kept, isLost ? 1 : 0, label);
          return crashed;
        }),
      ),
    ),
  ).pipe(Effect.asVoid, provide),
);

it.effect("an old workspace goes on where the new version cannot run it, and can still be saved and released", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.write("one");
    const old = yield* a.age;
    world.makeUnable("run");
    assert.include((yield* Effect.flip(a.start({ restart: true }))).message, "Podman");
    assert.strictEqual(yield* a.supervise, "running");
    assert.lengthOf(yield* fs.readDirectory(`${a.disk}/${NAME}/states`), 1);
    // An agent is busy, so it does not restart now. The disk that was ready for it goes.
    world.makeUnable(undefined);
    world.setBusy(1);
    assert.include((yield* Effect.flip(a.start({ restart: true }))).message, "--interrupt");
    assert.deepStrictEqual(yield* fs.readDirectory(`${a.disk}/${NAME}/states`), [old.split("/").at(-1)]);
    world.setBusy(0);
    yield* a.save;
    assert.isFalse(world.uploads.at(-1)!.whole);
    // Without btrfs, or with something that a snapshot misses.
    for (const what of ["snapshot", "see a subvolume"] as const) {
      world.makeUnable(what);
      assert.include((yield* Effect.flip(a.save)).message, `roamspace restart ${NAME}`);
      assert.isFalse(yield* fs.exists(stageOf(a)));
    }
    yield* a.release;
    world.makeUnable(undefined);
    yield* b.start();
    assert.strictEqual(yield* b.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("puts the pieces of the thread database together after a save, once every six hours, and a save does not need that", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    yield* a.saves(0, "5 minutes", "5 hours", "1 hour");
    // T3 Code's files are in the folder `state` of the disk.
    const state = `${(yield* a.running)[0]!.directory}/state`;
    assert.deepStrictEqual(world.gathered, [state, state]);
    world.makeUnable("gather");
    yield* a.save;
    assert.lengthOf(world.gathered, 3);
  }).pipe(Effect.scoped, provide),
);

const stageOf = (machine: { readonly disk: string }) => `${machine.disk}/${NAME}/stage`;

it.effect("a save is of a snapshot of the whole disk, which goes after it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    yield* a.save;
    assert.deepStrictEqual(world.uploads, [{ directory: stageOf(a), whole: true, at: 0 }]);
    assert.isFalse(yield* fs.exists(stageOf(a)));
  }).pipe(Effect.scoped, provide),
);

it.effect("what an interrupted save left goes, also when the workspace does not run here anymore", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const world = yield* makeWorld;
        const a = world.machine("a");
        yield* a.start({ create: { image } });
        const crashed = yield* world.crashing(at, when, a.save);
        yield* a.supervise;
        yield* a.release;
        yield* a.supervise;
        for (const left of [stageOf(a), `${a.disk}/${NAME}/tmp`]) assert.isFalse(yield* fs.exists(left), `step ${at} ${when}`);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("deletes subvolumes at once, and not file by file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.save;
    yield* a.release;
    yield* b.start();
    yield* b.release;
    // It moved on elsewhere, so the older files are here too.
    yield* a.start();
    assert.lengthOf([...world.subvolumes].filter((one) => one.startsWith(`${a.disk}/${NAME}/states/`)), 2);
    yield* a.remove();
    assert.deepStrictEqual([...world.subvolumes].filter((one) => one.startsWith(a.disk)), []);
    assert.isFalse(yield* fs.exists(`${a.disk}/${NAME}/states`));
  }).pipe(Effect.scoped, provide),
);

it.effect("a workspace whose files are gone does not start empty, and can continue from its last save", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    yield* a.write("one");
    yield* a.save;
    const [container] = yield* a.running;
    // As after a restart of the machine, without the disk that has them.
    world.containers.clear();
    yield* fs.rename(container!.directory, `${a.disk}/elsewhere`);
    for (const left of ["nothing", "an empty folder"]) {
      if (left === "an empty folder") yield* fs.makeDirectory(container!.directory);
      for (const attempt of [Effect.asVoid(a.supervise), Effect.asVoid(a.start())]) {
        const refused = yield* Effect.flip(attempt);
        assert.include(refused.message, "--continue-from-last-save", left);
        assert.lengthOf(yield* a.running, 0, left);
      }
    }
    yield* fs.remove(container!.directory, { recursive: true });
    // The disk is back.
    yield* fs.rename(`${a.disk}/elsewhere`, container!.directory);
    assert.strictEqual(yield* a.supervise, "started");
    assert.strictEqual(yield* a.work, "one\n");
    world.containers.clear();
    yield* fs.remove(container!.directory, { recursive: true });
    yield* a.start({ continueFromLastSave: true });
    assert.strictEqual(yield* a.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("a workspace whose /state is gone, with its system still there, never replaces the last good save", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    yield* a.write("one");
    yield* a.save;
    const [container] = yield* a.running;
    const refuses = Effect.gen(function* () {
      for (const attempt of [Effect.asVoid(a.save), Effect.asVoid(a.release)])
        assert.include((yield* Effect.flip(attempt)).message, "--continue-from-last-save");
    });
    const [state, system] = [`${container!.directory}/state`, `${container!.directory}/system`];
    yield* fs.rename(`${system}/etc`, `${container!.directory}/etc`);
    // Not every disk that can run this test says that an empty folder has no size, as btrfs does.
    if (Number((yield* fs.stat(system)).size) === 0) yield* refuses;
    yield* fs.rename(`${container!.directory}/etc`, `${system}/etc`);
    yield* fs.remove(state, { recursive: true });
    yield* fs.makeDirectory(state);
    yield* refuses;
    world.containers.clear();
    for (const attempt of [Effect.asVoid(a.supervise), Effect.asVoid(a.start())])
      assert.include((yield* Effect.flip(attempt)).message, "--continue-from-last-save");
    yield* a.start({ continueFromLastSave: true });
    assert.strictEqual(yield* a.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("storage from before a release does not bring back the files of the machine that released", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.write("one");
    yield* a.save;
    yield* a.start({ restart: true });
    const copy = world.objects.get(NAME)!;
    yield* a.release;
    yield* b.start();
    yield* b.write("two");
    yield* b.save;
    world.objects.set(NAME, copy);
    assert.strictEqual(yield* a.supervise, "not-here");
    assert.isTrue(Exit.isFailure(yield* Effect.exit(a.start())));
    assert.lengthOf(yield* a.running, 0);
  }).pipe(Effect.scoped, provide),
);

it.effect.each(["a restart", "the restart before it", "an earlier release"])("after a release and with storage from %s, the newest files stay, also if someone continues from the last save", (moment) =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const world = yield* makeWorld;
        const a = world.machine("a");
        const label = `step ${at} ${when}`;
        yield* a.start({ create: { image } });
        yield* a.write("one");
        yield* a.save;
        let copy = world.objects.get(NAME)!;
        if (moment === "an earlier release") {
          yield* a.release;
          copy = world.objects.get(NAME)!;
          yield* a.start();
        } else yield* a.start({ restart: true });
        if (moment === "a restart") copy = world.objects.get(NAME)!;
        yield* a.write("two");
        const { directory } = (yield* a.running)[0]!;
        yield* a.release;
        world.objects.set(NAME, copy);
        assert.include((yield* Effect.flip(a.start())).message, `${directory}/state`, label);
        const again = a.start({ continueFromLastSave: true });
        const crashed = yield* world.crashing(at, when, again);
        yield* a.supervise;
        yield* again;
        assert.strictEqual(yield* a.work, "one\n", label);
        yield* a.save;
        assert.deepStrictEqual((yield* a.status).kept, [directory], label);
        assert.strictEqual(yield* fs.readFileString(`${directory}/state/work.txt`), "one\ntwo\n", label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("the newest files stay if another machine went on from the older storage, also after an interrupted release", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        const label = `step ${at} ${when}`;
        yield* a.start({ create: { image } });
        yield* a.write("one");
        yield* a.release;
        const copy = world.objects.get(NAME)!;
        yield* a.start();
        yield* a.write("two");
        const { directory } = (yield* a.running)[0]!;
        const crashed = yield* world.crashing(at, when, a.release);
        yield* a.supervise;
        // Or the service put it back in service.
        if ((yield* a.running).length > 0) yield* a.release;
        world.objects.set(NAME, copy);
        assert.include((yield* Effect.flip(a.start())).message, "The storage has an older state", label);
        yield* b.start();
        yield* b.write("other");
        yield* b.release;
        assert.strictEqual(world.objects.get(NAME)!.record.saves, 2, label);
        assert.include((yield* Effect.flip(a.start())).message, "The storage has an older state", label);
        yield* a.start({ continueFromLastSave: true });
        assert.strictEqual(yield* a.work, "one\nother\n", label);
        // Devices saw later events of the files that stay here.
        assert.isTrue(yield* fs.exists(`${(yield* a.running)[0]!.directory}/state/separated`), label);
        yield* a.save;
        assert.strictEqual(yield* fs.readFileString(`${directory}/state/work.txt`), "one\ntwo\n", label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect.each(["old", "new"])("an %s workspace that died during a turn can be released, also where it cannot start again", (kind) =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.write("one");
    if (kind === "old") yield* a.age;
    world.setBusy(1);
    // While it runs, that turn counts.
    assert.include((yield* Effect.flip(a.release)).message, "demo is busy. 1 thread is at work");
    world.containers.clear();
    world.makeUnable("run");
    assert.include((yield* Effect.flip(a.supervise)).message, "Podman");
    yield* a.release;
    world.makeUnable(undefined);
    yield* b.start();
    assert.strictEqual(yield* b.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("a new disk with only the lease gets the last save, and the workspace finds its Docker files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    yield* a.docker;
    yield* a.write("one");
    const [volume] = world.volumes;
    yield* a.release;
    // As in the guide.
    yield* fs.rename(a.disk, `${a.disk}.old`);
    yield* fs.makeDirectory(`${a.disk}/${NAME}`, { recursive: true });
    yield* fs.copyFile(`${a.disk}.old/${NAME}/lease.json`, `${a.disk}/${NAME}/lease.json`);
    assert.strictEqual(yield* a.supervise, "not-here");
    yield* a.start();
    assert.strictEqual(yield* a.work, "one\n");
    assert.deepStrictEqual([...world.volumes], [volume]);
  }).pipe(Effect.scoped, provide),
);

it.effect("continuing after a loss fences the lost machine and keeps its later work", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        yield* a.start({ create: { image } });
        yield* a.write("one");
        yield* a.save;
        yield* a.write("unsaved");
        world.offline.add("a");
        const label = `step ${at} ${when}`;

        const refused = yield* Effect.flip(b.start());
        assert.strictEqual(refused._tag, "WorkspaceRefusedError", label);
        const takeOver = b.start({ continueFromLastSave: true });
        const crashed = yield* world.crashing(at, when, takeOver);
        yield* b.supervise;
        yield* takeOver;
        assert.strictEqual(yield* b.work, "one\n", label);
        const { claim } = world.objects.get(NAME)!.record;
        yield* takeOver;
        assert.strictEqual(world.objects.get(NAME)!.record.claim, claim, label);
        const [taken] = yield* b.running;
        const fs = yield* FileSystem.FileSystem;
        assert.isTrue(yield* fs.exists(`${taken!.directory}/state/unlinked`), label);
        assert.isTrue(yield* fs.exists(`${taken!.directory}/state/separated`), label);

        // Cut off, the old copy may go on but not start again.
        assert.strictEqual(yield* a.supervise, "offline", label);
        world.containers.delete(
          [...world.containers].find(([, c]) => c.directory.includes("/a/"))![0],
        );
        assert.strictEqual(yield* a.supervise, "offline", label);
        assert.lengthOf(yield* a.running, 0, label);

        world.offline.delete("a");
        assert.strictEqual(yield* a.supervise, "fenced", label);
        assert.lengthOf((yield* a.status).kept, 1, label);
        assert.isTrue(Exit.isFailure(yield* Effect.exit(a.save)), label);
        assert.isTrue(Exit.isFailure(yield* Effect.exit(a.release)), label);
        yield* b.release;
        yield* a.start();
        assert.strictEqual(yield* a.work, "one\n", label);
        // It began with a snapshot of the copy with that work, which stays as it was.
        assert.strictEqual(world.restores.at(-1), "copy", label);
        const { kept } = yield* a.status;
        assert.lengthOf(kept, 1, label);
        assert.strictEqual(yield* fs.readFileString(`${kept[0]}/state/work.txt`), "one\nunsaved\n", label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("an old copy goes after a move, also when that was interrupted, and nothing else does", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const label = `step ${at} ${when}`;
        const fs = yield* FileSystem.FileSystem;
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        const states = fs.readDirectory(`${a.disk}/${NAME}/states`);
        yield* a.start({ create: { image } });
        yield* a.docker;
        yield* a.write("one");
        assert.deepStrictEqual((yield* a.copies).copies, []);
        yield* a.release;
        // Nobody has it, so the next start here uses these files.
        assert.deepStrictEqual([(yield* a.copies).copies, (yield* a.status).old], [[], []]);
        yield* b.start();
        yield* b.write("two");
        yield* b.save;

        const { copies, frees } = yield* a.copies;
        assert.deepStrictEqual([copies.map(({ saved }) => saved), frees], [[true], 1], label);
        assert.deepStrictEqual((yield* a.status).old, copies.map(({ directory }) => directory));
        const [saves, record] = [[...world.snapshots.keys()], world.objects.get(NAME)];
        const crashed = yield* world.crashing(at, when, Effect.flatMap(a.copies, (now) => a.removeCopies(now.copies)));
        // As someone does who sees that it broke off.
        const left = (yield* a.copies).copies;
        if (left.length > 0) yield* a.removeCopies(left);
        assert.deepStrictEqual([yield* states, (yield* a.status).old, (yield* a.copies).copies], [[], [], []], label);
        assert.deepStrictEqual([[...world.snapshots.keys()], world.objects.get(NAME)], [saves, record], label);
        assert.strictEqual(yield* b.work, "one\ntwo\n", label);
        // Older volumes can wait there, which no save has.
        assert.strictEqual(world.volumes.size, 1, label);

        yield* a.supervise;
        yield* b.release;
        yield* a.start();
        assert.strictEqual(yield* a.work, "one\ntwo\n", label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("after its old copy is gone, a new workspace with that name still gets nothing of the old one's Docker", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.docker;
    yield* a.release;
    yield* b.start();
    yield* a.removeCopies((yield* a.copies).copies);
    yield* b.remove();
    assert.strictEqual(world.volumes.size, 1);
    yield* a.start({ create: { image } });
    assert.strictEqual(world.volumes.size, 0);
  }).pipe(Effect.scoped, provide),
);

it.effect("an old copy from before 0.18.0 can have work that no save has", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    const directory = yield* a.age;
    yield* a.release;
    yield* b.start();
    assert.deepStrictEqual((yield* a.copies).copies, [{ directory, saved: false }]);
  }).pipe(Effect.scoped, provide),
);

it.effect("an old copy with work that no save has is not called saved, and one that is needed again stays", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.write("one");
    yield* a.save;
    yield* a.write("unsaved");
    yield* b.start({ continueFromLastSave: true });
    // The service did not look yet, so it still runs.
    const running = (yield* a.running)[0]!.directory;
    assert.deepStrictEqual((yield* a.copies).copies, [{ directory: running, saved: false }]);
    assert.strictEqual(yield* a.supervise, "fenced");
    const { copies } = yield* a.copies;
    assert.deepStrictEqual(copies, [{ directory: running, saved: false }]);
    assert.deepStrictEqual((yield* a.status).old, []);

    // It comes back, beside the copy with that work.
    yield* b.release;
    yield* a.start();
    yield* a.removeCopies((yield* a.copies).copies);
    assert.isFalse(yield* fs.exists(running));
    assert.strictEqual(yield* a.work, "one\n");
    assert.deepStrictEqual((yield* a.status).kept, []);

    // It moves, and is here again before the answer to the question.
    yield* a.release;
    yield* b.start();
    const planned = (yield* a.copies).copies;
    assert.deepStrictEqual(planned.map(({ saved }) => saved), [true]);
    yield* b.release;
    yield* a.start();
    const refused = yield* Effect.flip(a.removeCopies(planned));
    assert.include(refused.message, "nothing was deleted");
    assert.strictEqual(yield* a.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("an interrupted restart keeps the work, and the service brings the workspace back", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const a = world.machine("a");
        yield* a.start({ create: { image } });
        yield* a.write("one");
        const crashed = yield* world.crashing(at, when, a.start({ restart: true }));
        yield* a.supervise;
        assert.strictEqual(yield* a.work, "one\n", `step ${at} ${when}`);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("a busy workspace restarts only if the user says so, and never if an agent waits for them", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const a = world.machine("a");
        yield* a.start({ create: { image } });
        yield* a.write("one");
        const claim = () => world.objects.get(NAME)!.record.claim;
        const first = claim();
        world.setBusy(1);
        assert.include((yield* Effect.flip(a.start({ restart: true }))).message, 'demo is busy. 1 thread is at work ("Title 1"). Finish or stop that first. Or add --wait: this then happens as soon as no agent is busy. Or add --interrupt');
        // Nowhere else, because there it could not go on.
        assert.notInclude((yield* Effect.flip(a.release)).message, "--interrupt");
        world.setAsking(1);
        for (const change of [{ restart: true }, { image: "image:2" }])
          assert.include((yield* Effect.flip(a.start({ ...change, interrupt: true }))).message, "waits for your answer");
        assert.strictEqual(claim(), first);
        assert.lengthOf(yield* a.running, 1);
        world.setAsking(0);
        const crashed = yield* world.crashing(at, when, a.start({ restart: true, interrupt: true }));
        if (!crashed) assert.notStrictEqual(claim(), first);
        yield* a.supervise;
        assert.lengthOf(yield* a.running, 1, `step ${at} ${when}`);
        assert.strictEqual(yield* a.work, "one\n", `step ${at} ${when}`);
        yield* a.start({ image: "image:2", interrupt: true });
        assert.deepStrictEqual(world.restartedT3, ["image:2"]);
        assert.strictEqual(world.objects.get(NAME)!.record.image, "image:2");
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("only T3 Code restarts, also with another one, and all else goes on, whenever that breaks off", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const a = world.machine("a");
        yield* a.start({ create: { image } });
        yield* a.write("one");
        yield* a.save;
        const { claim, epoch } = world.objects.get(NAME)!.record;
        const [container] = yield* a.running;
        /** The same start of the same container, for a relay and all that runs in it. */
        const goesOn = Effect.fnUntraced(function* (what: string) {
          const { record } = world.objects.get(NAME)!;
          assert.deepStrictEqual([record.claim, record.epoch, record.snapshot !== null, (yield* a.running)[0] === container], [claim, epoch, true, true], `${what}, step ${at} ${when}`);
        });
        // What `systemd-run` started does not hold it up, because it goes on.
        world.setJobs(["convert"]);
        assert.isNull(yield* a.busyForT3);
        const crashed = yield* world.crashing(at, when, a.start({ image: "image:2" }));
        assert.strictEqual(yield* a.supervise, "running");
        yield* goesOn("another one");
        assert.include([image, "image:2"], world.objects.get(NAME)!.record.image);
        if (!crashed) assert.deepStrictEqual([world.restartedT3, world.objects.get(NAME)!.record.image], [["image:2"], "image:2"]);
        // Asking again ends with the new one, wherever it was cut off, and does nothing if it is there already.
        yield* a.start({ image: "image:2" });
        assert.deepStrictEqual([container!.t3, world.objects.get(NAME)!.record.image], ["image:2", "image:2"]);
        const times = world.restartedT3.length;
        assert.deepStrictEqual(yield* a.start({ image: "image:2" }), { continuedFrom: null });
        assert.lengthOf(world.restartedT3, times);
        assert.deepStrictEqual(yield* a.start({ onlyT3: true }), { continuedFrom: null, onlyT3: true });
        assert.isUndefined(world.restartedT3.at(-1), "the one that it has");
        yield* a.save;
        yield* goesOn("the same one");
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("a restart of only T3 Code waits for agents, and is one of the whole workspace if it has to be", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    const epoch = () => world.objects.get(NAME)!.record.epoch;
    world.setBusy(1);
    for (const change of [{ onlyT3: true }, { image: "image:2" }])
      assert.include((yield* Effect.flip(a.start(change))).message, 'demo is busy. 1 thread is at work ("Title 1"). Finish or stop that first. Or add --wait: this then happens as soon as no agent is busy. Or add --interrupt');
    world.setAsking(1);
    assert.include((yield* Effect.flip(a.start({ onlyT3: true, interrupt: true }))).message, "waits for your answer");
    world.setAsking(0);
    yield* a.start({ onlyT3: true, interrupt: true });
    world.setBusy(0);
    assert.deepStrictEqual([world.restartedT3, epoch()], [[undefined], 1]);
    // Someone asks for all of it, something else changes too, the image has other variables, or the container is of an older version.
    yield* a.start({ restart: true });
    yield* a.start({ image: "image:2", devices: true });
    yield* a.start({ image: "with:variables" });
    world.setOld(true);
    yield* a.start({ image: "image:3" });
    world.setJobs(["convert"]);
    assert.include((yield* Effect.flip(a.start({ onlyT3: true }))).message, "The job convert in demo is running.");
    world.setJobs([]);
    yield* a.start({ onlyT3: true });
    assert.deepStrictEqual([world.restartedT3, epoch()], [[undefined], 6]);
    // One that does not start stays the choice of the user: it can have changed the database already.
    world.setOld(false);
    assert.include((yield* Effect.flip(a.start({ image: "broken:1" }))).message, "could not restart T3 Code: it stopped during startup");
    assert.strictEqual(world.objects.get(NAME)!.record.image, "broken:1");
    assert.lengthOf(yield* a.running, 1);
  }).pipe(Effect.scoped, provide),
);

it.effect("a job counts as work, and after it a restart or release that breaks off anywhere loses nothing", () =>
  Effect.forEach(["restart", "release"] as const, (what) =>
    atEveryStep((at, when) =>
      Effect.scoped(
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const a = world.machine("a");
          const label = `${what}, step ${at} ${when}`;
          yield* a.start({ create: { image } });
          yield* a.write("one");
          const act = what === "restart" ? Effect.asVoid(a.start({ restart: true })) : a.release;
          assert.isNull(yield* a.busy);
          world.setJobs(["convert"]);
          const refused = yield* Effect.flip(act);
          assert.strictEqual(refused._tag === "WorkspaceRefusedError" && refused.reason, "busy");
          assert.include(refused.message, "The job convert in demo is running. Let it finish, or stop it first: `roamspace exec demo -- systemctl --user stop convert`. Or add --wait");
          assert.strictEqual(refused.message.includes("--interrupt"), what === "restart");
          assert.isTrue(refused.message.startsWith(`demo is busy. ${(yield* a.busy)!.text}`));
          assert.strictEqual((yield* a.busy)!.brief, "1 job runs");
          assert.lengthOf(yield* a.running, 1, label);
          // The user can still cut it off.
          if (what === "restart") yield* a.start({ restart: true, interrupt: true });

          world.setJobs([]);
          // T3 Code would wake that agent, but not after a restart.
          world.setAwaited(1);
          const waits = yield* Effect.flip(act);
          assert.include(waits.message, 'demo is busy. 1 thread waits for its work in the background ("Title 1"). Finish or stop that first. Or add --wait');
          world.setAwaited(0);
          const crashed = yield* world.crashing(at, when, act);
          yield* a.supervise;
          if ((yield* a.running).length === 0) yield* a.start();
          assert.strictEqual(yield* a.work, "one\n", label);
          yield* a.release;
          assert.isNull(yield* a.busy, label);
          return crashed;
        }),
      ),
    ),
  ).pipe(Effect.asVoid, provide),
);

it("names what holds up a restart, those that wait for the user first, and in numbers only for the storage", () => {
  const work = { asks: ["Fix the login"], works: ["Update the docs", "Run the tests"], awaits: [] };
  assert.strictEqual(WorkspaceHost.describeWork(work, true), '1 thread waits for your answer ("Fix the login"), and 2 are at work ("Update the docs", "Run the tests")');
  assert.strictEqual(WorkspaceHost.describeWork(work, false), "1 thread waits for your answer, and 2 are at work");
  const many = { asks: ["a", "b"], works: ["c", "", "d", "e", "f", "g", "h"], awaits: ["i"] };
  assert.strictEqual(WorkspaceHost.describeWork(many, true), '2 threads wait for your answer ("a", "b"), 7 are at work ("c", "d", "e", and 4 more), and 1 waits for its work in the background ("i")');
  assert.strictEqual(WorkspaceHost.describeWork({ asks: [], works: [""], awaits: [] }, true), "1 thread is at work");
});

type World = Effect.Success<typeof makeWorld>;
/** The last save with exactly this work. */
const saveWith = (world: World, work: string) => [...world.snapshots].findLast(([, one]) => one.work === work)?.[0];
const statesOf = (machine: Machine) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readDirectory(`${machine.disk}/${NAME}/states`));

it.effect("going back to a save loses nothing at any moment, and the way back is the same", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const a = world.machine("a");
        const label = `step ${at} ${when}`;
        yield* a.start({ create: { image } });
        yield* a.docker;
        yield* a.write("one");
        const { id: old } = yield* a.save;
        yield* a.write("two");

        const crashed = yield* world.crashing(at, when, a.start({ save: old }));
        yield* a.supervise;
        assert.lengthOf(yield* a.running, 1, label);
        const seen = yield* a.work;
        assert.include(["one\n", "one\ntwo\n"], seen, label);
        if (seen === "one\n") assert.isDefined(saveWith(world, "one\ntwo\n"), label);

        yield* a.start({ save: old });
        assert.strictEqual(yield* a.work, "one\n", label);
        const newest = saveWith(world, "one\ntwo\n");
        assert.isDefined(newest, label);
        yield* a.write("three");
        const { before } = yield* a.start({ save: newest! });
        assert.strictEqual(yield* a.work, "one\ntwo\n", label);
        assert.strictEqual(world.snapshots.get(before!)!.work, "one\nthree\n", label);

        yield* a.save;
        assert.lengthOf(yield* statesOf(a), 1, label);
        assert.deepStrictEqual((yield* a.status).kept, [], label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("a workspace that does not start anymore goes back, and what broke it is in a save", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const a = world.machine("a");
        const label = `step ${at} ${when}`;
        yield* a.start({ create: { image } });
        yield* a.write("one");
        const { id: old } = yield* a.save;
        yield* a.write("broken");
        // A turn that was cut off never ends there.
        world.setBusy(1);
        world.containers.clear();
        assert.include((yield* Effect.flip(a.supervise)).message, "it is broken");

        const crashed = yield* world.crashing(at, when, a.start({ save: old }));
        yield* Effect.exit(a.supervise);
        assert.include([undefined, "one\n"], yield* a.work, label);
        yield* a.start({ save: old, interrupt: true });
        assert.strictEqual(yield* a.work, "one\n", label);
        assert.isDefined(saveWith(world, "one\nbroken\n"), label);
        yield* a.save;
        assert.lengthOf(yield* statesOf(a), 1, label);
        assert.deepStrictEqual((yield* a.status).kept, [], label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("a released workspace goes back on another machine, and the first one then gets the newest work", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        const label = `step ${at} ${when}`;
        yield* a.start({ create: { image } });
        yield* a.write("one");
        const { id: old } = yield* a.save;
        yield* a.write("two");
        yield* a.release;

        const crashed = yield* world.crashing(at, when, b.start({ save: old }));
        yield* b.supervise;
        assert.strictEqual(yield* a.supervise, "not-here", label);
        assert.lengthOf(yield* a.running, 0, label);
        yield* b.start({ save: old });
        assert.strictEqual(yield* b.work, "one\n", label);
        assert.isDefined(saveWith(world, "one\ntwo\n"), label);
        // Also before the next save, the first one does not take its later files for work that the storage lost.
        assert.include((yield* Effect.flip(a.start())).message, "demo belongs to b", label);
        assert.deepStrictEqual((yield* a.copies).copies.map(({ saved }) => saved), [true], label);
        yield* b.write("three");
        yield* b.release;
        yield* a.start();
        assert.strictEqual(yield* a.work, "one\nthree\n", label);
        assert.deepStrictEqual((yield* a.status).kept, [], label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("if the machine is lost right after it went back, another one continues from the save that was chosen", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        const label = `step ${at} ${when}`;
        yield* a.start({ create: { image } });
        yield* a.write("one");
        const { id: old } = yield* a.save;
        yield* a.write("two");
        yield* a.save;
        const crashed = yield* world.crashing(at, when, a.start({ save: old }));
        world.offline.add("a");
        yield* b.start({ continueFromLastSave: true });
        assert.include(crashed ? ["one\n", "one\ntwo\n"] : ["one\n"], yield* b.work, label);
        assert.isDefined(saveWith(world, "one\ntwo\n"), label);
        world.offline.delete("a");
        yield* a.supervise;
        assert.lengthOf(yield* a.running, 0, label);
        assert.lengthOf(yield* b.running, 1, label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("going back waits for a busy agent unless the user says so, and changes nothing if it fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    yield* a.docker;
    yield* a.write("one");
    const { id: old } = yield* a.save;
    yield* a.write("two");
    const { directory } = (yield* a.running)[0]!;
    world.setBusy(1);
    world.setAsking(1);
    assert.include((yield* Effect.flip(a.start({ save: old }))).message, "--interrupt");
    for (const [what, says] of [["save", "no room"], ["restore", "directory not empty"]] as const) {
      world.makeUnable(what);
      assert.include((yield* Effect.flip(a.start({ save: old, interrupt: true }))).message, says);
      assert.strictEqual((yield* a.running)[0]!.directory, directory);
      assert.strictEqual(yield* a.work, "one\ntwo\n");
      assert.deepStrictEqual(yield* statesOf(a), [directory.split("/").at(-1)!]);
      assert.strictEqual(world.volumes.size, 1);
    }
    assert.include((yield* Effect.flip(a.start({ save: "f".repeat(64) }))).message, "has no save");

    // Its question goes away too. Only what differs is downloaded, and otherwise all of it.
    world.restores.length = 0;
    world.makeUnable("restore over a copy");
    const { before, continuedFrom } = yield* a.start({ save: old, interrupt: true });
    assert.deepStrictEqual([world.restores, continuedFrom], [["copy", "empty"], null]);
    assert.strictEqual(yield* a.work, "one\n");
    assert.match(world.snapshots.get(before!)!.note!, /^before going back to [0-9a-f]{8}$/u);
    const home = `${(yield* a.running)[0]!.directory}/state`;
    for (const [file, is] of [["ended", true], ["separated", true], ["unlinked", false]] as const) assert.strictEqual(yield* fs.exists(`${home}/${file}`), is, file);
    // A container that starts by itself would open the older volume of its database.
    assert.strictEqual(world.volumes.size, 0);

    // Without Docker now, what it has stays for when it is on again.
    world.makeUnable(undefined);
    world.setAsking(0);
    yield* a.docker;
    yield* a.start({ docker: false, interrupt: true });
    yield* a.start({ save: before!, interrupt: true });
    assert.deepStrictEqual([yield* a.work, world.volumes.size, world.restores.at(-1)], ["one\ntwo\n", 1, "copy"]);
  }).pipe(Effect.scoped, provide),
);

it.effect("a save from before 0.18.0 can be gone back to, and gets a system", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    yield* a.write("one");
    const { id: old } = yield* a.save;
    world.snapshots.get(old)!.whole = false;
    yield* a.write("two");
    const { before } = yield* a.start({ save: old });
    assert.deepStrictEqual([yield* a.work, world.restores], ["one\n", ["empty"]]);
    assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(`${(yield* a.running)[0]!.directory}/system/etc`));
    yield* a.save;
    assert.deepStrictEqual([(yield* a.status).kept, (yield* statesOf(a)).length], [[], 1]);
    yield* a.start({ save: before! });
    assert.strictEqual(yield* a.work, "one\ntwo\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("the save that someone means is that one, or the last one before a time", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    const [one, two] = [yield* a.save, yield* a.save];
    // Here, the time of a save is its number.
    assert.strictEqual((yield* a.pick({ save: one.id })).id, one.id);
    assert.strictEqual((yield* a.pick({ before: 1 })).id, one.id);
    assert.strictEqual((yield* a.pick({ before: 5 })).id, two.id);
    assert.include((yield* Effect.flip(a.pick({ before: 0 }))).message, "has no save from before that time");
  }).pipe(Effect.scoped, provide),
);

it.effect("every machine sees all workspaces, also after the one that ran them is lost", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const [a, b] = [world.machine("a"), world.machine("b")];
      const seen = Effect.map(b.all, ({ workspaces }) => workspaces.map(({ name, record, owned }) => [name, record?.machine, owned]));
      yield* a.start({ create: { image } });
      assert.deepStrictEqual(yield* seen, [[NAME, "a", false]]);
      world.offline.add("b");
      assert.include((yield* b.all).missing, "offline");
      world.offline.delete("b");
      yield* a.remove();
      assert.deepStrictEqual(yield* seen, []);
    }),
  ).pipe(provide),
);

it.effect("one workspace is looked up without the others, and nothing that all of them show is missing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const [a, b] = [world.machine("a"), world.machine("b")];
      const same = Effect.fnUntraced(function* (on: typeof a) {
        const { workspaces, missing } = yield* on.one();
        assert.deepStrictEqual(workspaces, (yield* on.all).workspaces);
        return { found: workspaces.length, missing };
      });
      assert.deepStrictEqual(yield* same(a), { found: 0, missing: null });
      yield* a.start({ create: { image } });
      // Of the others, it asks nothing.
      const { record } = world.objects.get(NAME)!;
      world.objects.set("other", { record, etag: "1" });
      assert.deepStrictEqual((yield* a.one()).workspaces.map(({ name }) => name), [NAME]);
      world.objects.delete("other");
      for (const on of [a, b]) assert.deepStrictEqual(yield* same(on), { found: 1, missing: null });
      // Without an answer, only the machine that has it knows it, and both say why.
      for (const [label, on, found] of [["a", a, 1], ["b", b, 0]] as const) {
        world.offline.add(label);
        const silent = yield* same(on);
        assert.strictEqual(silent.found, found);
        assert.include(silent.missing, "offline");
        world.offline.delete(label);
      }
      // Its record is gone.
      const stored = world.objects.get(NAME)!;
      world.objects.delete(NAME);
      assert.strictEqual((yield* same(a)).found, 1);
      world.objects.set(NAME, stored);
      // Deleted from b: a still has its files.
      yield* b.remove(true);
      assert.deepStrictEqual([(yield* same(a)).found, (yield* same(b)).found], [1, 0]);
    }),
  ).pipe(provide),
);

it.effect("the time of a save says which work is in it, also with a slow upload and a crash at any step", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const a = world.machine("a");
        yield* a.start({ create: { image } });
        const written: number[] = [];
        /** One line of work, with its time. */
        const work = Effect.gen(function* () {
          yield* TestClock.adjust("1 minute");
          const now = yield* Clock.currentTimeMillis;
          if ((yield* a.running).length === 0) return;
          written.push(now);
          yield* a.write(`at ${now}`);
        }).pipe(Effect.orDie);
        const check = Effect.sync(() => {
          const { snapshot, savedAt } = world.objects.get(NAME)!.record;
          if (snapshot === null) return assert.isNull(savedAt);
          const until = Date.parse(savedAt!);
          // What it promises is there, and what came later is not promised.
          const lines = world.snapshots.get(snapshot)!.work;
          assert.deepStrictEqual(written.filter((one) => !lines.includes(`at ${one}`) && one <= until), [], `${when} step ${at}`);
          assert.strictEqual(world.uploads[Number(snapshot) - 1]!.at, until, "and restic says the same");
        });
        yield* work;
        world.onUpload(Effect.andThen(TestClock.adjust("20 minutes"), work));
        const more = yield* world.crashing(at, when, Effect.andThen(a.save, a.release));
        yield* check;
        yield* a.supervise;
        yield* check;
        if ((yield* a.running).length > 0) assert.strictEqual((yield* a.save).at, Date.parse(world.objects.get(NAME)!.record.savedAt!));
        yield* check;
        return more;
      }),
    ),
  ).pipe(provide),
);

it.effect("an engine that cannot answer blocks a release instead of passing for a stop", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    world.engineDown.add("a");
    assert.strictEqual((yield* Effect.flip(a.release))._tag, "ContainerError");
    assert.isTrue(Exit.isFailure(yield* Effect.exit(b.start())));
    world.engineDown.delete("a");
    assert.strictEqual(yield* a.supervise, "running");
  }).pipe(Effect.scoped, provide),
);

it.effect("a message that arrives while stopping keeps the workspace here", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    yield* a.write("one");
    world.messageDuringStop();
    const refused = yield* Effect.flip(a.release);
    assert.strictEqual(refused._tag === "WorkspaceRefusedError" && refused.reason, "busy");
    assert.strictEqual(yield* a.work, "one\nlate\n");
    yield* a.release;
  }).pipe(Effect.scoped, provide),
);

it.effect("a deleted ownership record neither stops the owner nor starts an empty workspace", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.write("one");
    world.objects.clear();
    assert.strictEqual(yield* a.supervise, "record-missing");
    assert.strictEqual(yield* a.work, "one\n");
    const refused = yield* Effect.flip(b.start());
    assert.strictEqual(refused._tag === "WorkspaceRefusedError" && refused.reason, "missing");
  }).pipe(Effect.scoped, provide),
);

it.effect("an interrupted deletion can be finished, and nothing old returns under the name", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        world.snapshots.set("other", { workspace: "other", work: "" });
        yield* b.start({ create: { image } });
        yield* b.write("one");
        yield* b.release;
        yield* a.start();
        yield* a.docker;
        yield* a.save;
        assert.isFalse(yield* fs.exists(path.join(a.disk, NAME, "stage")), "the copy for a save does not stay");
        const label = `step ${at} ${when}`;
        assert.isTrue(Exit.isFailure(yield* Effect.exit(b.plan())), label);

        const crashed = yield* world.crashing(at, when, a.remove());
        // Whatever the crash left, it is either still whole or gone for good.
        yield* a.supervise;
        const { state } = world.objects.get(NAME)!.record;
        assert.strictEqual(yield* a.work, state === "active" ? "one\n" : undefined, label);
        if (state === "active") assert.strictEqual(world.snapshots.size, 3, label);
        if (state === "active") assert.strictEqual(world.volumes.size, 1, label);
        // An unfinished one stays listed, and the name stays taken.
        if (state === "deleting") {
          assert.isTrue(yield* fs.exists(path.join(a.disk, NAME, "lease.json")), label);
          assert.isTrue(Exit.isFailure(yield* Effect.exit(b.start({ create: { image } }))), label);
        }

        yield* Effect.exit(a.remove());
        assert.deepEqual([...world.snapshots.keys()], ["other"], label);
        assert.strictEqual(world.objects.get(NAME)!.record.state, "deleted", label);
        assert.lengthOf(yield* a.running, 0, label);
        assert.strictEqual(world.volumes.size, 0, label);
        const states = fs.readDirectory(path.join(a.disk, NAME, "states"));
        assert.lengthOf(yield* Effect.orElseSucceed(states, () => []), 0, label);
        for (const start of [a.start(), b.start(), b.start({ continueFromLastSave: true })])
          assert.isTrue(Exit.isFailure(yield* Effect.exit(start)), label);

        yield* a.start({ create: { image } });
        assert.strictEqual(yield* a.work, "", label);
        yield* a.save;
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("only starts from an image that someone with the save key chose, whoever writes in the storage", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    const change = (changed: Partial<WorkspaceRecords.WorkspaceRecord>, without: ReadonlyArray<string> = []) => {
      const record = Object.fromEntries(Object.entries({ ...world.objects.get(NAME)!.record, ...changed }).filter(([name]) => !without.includes(name))) as WorkspaceRecords.WorkspaceRecord;
      world.objects.set(NAME, { record, etag: JSON.stringify(record) });
    };
    const images = () => [...world.containers.values()].map(({ t3 }) => t3);
    yield* a.start({ create: { image } });
    yield* a.write("one");
    // Neither another name, nor one without a code, nor a release that leads to another place.
    for (const [changed, without] of [[{ image: "evil:1" }, []], [{ image: "evil:1" }, ["imageCode"]], [{ image: "t3code:0.1.18/../../x" }, ["imageCode"]], [{ workspace: "00000000-0000-0000-0000-000000000000" }, []]] as const) {
      const before = world.objects.get(NAME)!;
      change(changed, without);
      if (!("workspace" in changed)) {
        yield* a.save;
        for (const restart of [a.start({ restart: true }), a.start({ restart: true, devices: true }), a.prepareNext]) assert.include((yield* Effect.flip(restart)).message, `demo starts from the image ${changed.image}, and nothing shows that you chose that.`);
        // It goes on with the one that it has. After a restart of the machine, it does not start.
        assert.deepStrictEqual(images(), [image]);
      }
      const running = [...world.containers];
      world.containers.clear();
      yield* Effect.flip(a.supervise);
      assert.deepStrictEqual(images(), []);
      for (const [id, one] of running) world.containers.set(id, one);
      world.objects.set(NAME, before);
    }
    yield* a.release;
    change({ image: "evil:1" });
    assert.include((yield* Effect.flip(b.start())).message, "nothing shows that you chose that");
    // The owner can, and then each machine takes it.
    yield* b.start({ image: "image:2" });
    yield* b.release;
    yield* a.start();
    assert.deepStrictEqual(images(), ["image:2"]);

    // One from 0.30.0 has no code. Only the machine that used the image already takes it, and its first save adds the code for the others.
    yield* a.start({ image: "image:3" });
    change({}, ["imageCode"]);
    assert.include((yield* Effect.flip(b.prepareNext)).message, "nothing shows that you chose that");
    yield* a.save;
    yield* a.release;
    yield* b.start();
    change({}, ["imageCode"]);
    yield* b.start({ restart: true });
    assert.isDefined(world.objects.get(NAME)!.record.imageCode);
    // A release of T3 Code needs none.
    yield* b.start({ image: "t3code:0.1.18" });
    assert.isUndefined(world.objects.get(NAME)!.record.imageCode);
    yield* b.release;
    yield* a.start();
    assert.strictEqual(yield* a.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("a new workspace gets nothing of the Docker of a deleted one with its name", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.docker;
    yield* a.release;
    const [old] = world.volumes;
    // It stays, for when the workspace comes back.
    assert.isDefined(old);
    yield* b.start();
    yield* b.remove();
    // One that cannot start changes nothing.
    world.missingImages.add("image:none");
    yield* Effect.flip(a.start({ create: { image: "image:none" } }));
    assert.isTrue(world.volumes.has(old!));
    yield* a.start({ create: { image } });
    assert.isFalse(world.volumes.has(old!));

    // Also if it was made on another machine, and moves here.
    yield* a.docker;
    const [second] = world.volumes;
    yield* a.release;
    yield* b.start();
    yield* b.remove();
    yield* b.start({ create: { image } });
    yield* b.release;
    assert.isTrue(world.volumes.has(second!));
    yield* a.start();
    assert.isFalse(world.volumes.has(second!));

    // The same workspace finds its own when it comes back.
    yield* a.docker;
    const [third] = world.volumes;
    yield* a.release;
    yield* b.start();
    yield* b.release;
    yield* a.start();
    assert.isTrue(world.volumes.has(third!));
  }).pipe(Effect.scoped, provide),
);

it.effect("creating a workspace again is only fine if it is the same one, and with a real image", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    const refused = (create: { image: string; docker?: boolean }) =>
      Effect.map(Effect.flip(a.start({ create })), (error) => error._tag === "WorkspaceRefusedError" && error.reason);
    for (const wrong of ["--help", "", "an image", "localhost/x:0.1 foo", "t3code:", "t3code:--help", "t3code:../x", "a::b"]) assert.strictEqual(yield* refused({ image: wrong }), "image");
    assert.strictEqual(world.objects.size, 0);
    yield* a.start({ create: { image } });
    yield* a.start({ create: { image } });
    yield* a.start({ create: { image, docker: true } });
    for (const fine of ["localhost:5000/a/b:1.2-c", "ghcr.io/a/b@sha256:0a1b"]) assert.isTrue(WorkspaceRecords.isImage(fine));
    assert.strictEqual(yield* refused({ image: "image:2" }), "exists");
    assert.strictEqual(yield* refused({ image, docker: false }), "exists");
    assert.strictEqual(world.objects.get(NAME)!.record.epoch, 1);
    yield* a.release;
    assert.strictEqual(yield* refused({ image }), "exists");
  }).pipe(Effect.scoped, provide),
);

it.effect("deleting old files never touches a newer workspace with the same name", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.write("old");
    yield* a.release;
    yield* b.start();
    const planned = yield* b.plan();
    yield* b.remove();
    yield* b.start({ create: { image } });
    yield* b.write("new");
    // Confirmed for the old one, answered only now.
    const late = yield* Effect.flip(b.removePlanned(planned));
    assert.strictEqual(late._tag === "WorkspaceRefusedError" && late.reason, "changed");
    assert.strictEqual(yield* b.work, "new\n");
    yield* b.release;

    assert.strictEqual((yield* a.plan()).scope, "files");
    yield* a.remove();
    yield* a.start();
    assert.strictEqual(yield* a.work, "new\n");
  }).pipe(Effect.scoped, provide),
);

it.effect(
  "a deletion is refused for a running or late turn, and planned before a claim settles",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const a = world.machine("a");
      // Dies right after its claim reached the bucket.
      for (let at = 0; world.objects.get(NAME) === undefined; at += 1)
        yield* world.crashing(at, "after", a.start({ create: { image } }));
      assert.lengthOf(yield* a.running, 0);
      assert.strictEqual((yield* a.plan()).scope, "everything");
      yield* a.supervise;
      yield* a.write("one");
      world.setBusy(1);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(a.remove())));
      world.setBusy(0);
      world.messageDuringStop();
      assert.isTrue(Exit.isFailure(yield* Effect.exit(a.remove())));
      assert.strictEqual(yield* a.work, "one\nlate\n");
    }).pipe(Effect.scoped, provide),
);

it.effect("as long as a deletion is not done, its folder for large files is known", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const world = yield* makeWorld;
        const a = world.machine("a");
        const folder = `${yield* fs.makeTempDirectoryScoped()}/large`;
        yield* a.start({ create: { image, local: folder } });
        yield* a.save;
        const crashed = yield* world.crashing(at, when, a.remove());
        if (yield* fs.exists(`${a.disk}/${NAME}/lease.json`)) {
          assert.strictEqual(yield* a.localFolder, folder, `step ${at} ${when}`);
          yield* a.remove();
        }
        assert.isUndefined(yield* a.localFolder, "it is done");
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("repeating an interrupted deletion never reaches a newer workspace", () =>
  Effect.gen(function* () {
    // Old files of a workspace deleted elsewhere, or the deletion of the workspace itself.
    for (const deleter of ["elsewhere", "here"] as const)
      yield* atEveryStep((at, when) =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const world = yield* makeWorld;
            const [a, b] = [world.machine("a"), world.machine("b")];
            const label = `${deleter} step ${at} ${when}`;
            yield* a.start({ create: { image } });
            yield* a.write("old");
            yield* a.release;
            const replace = Effect.gen(function* () {
              yield* b.start({ create: { image } });
              yield* b.write("new");
              yield* b.release;
            });
            if (deleter === "elsewhere") {
              yield* b.start();
              yield* b.remove();
              yield* replace;
            }
            const crashed = yield* world.crashing(at, when, a.remove());
            // Only while it is unfinished here. Afterwards the name means the new one.
            const unfinished = yield* fs.exists(path.join(a.disk, NAME, "lease.json"));
            if (!unfinished) return crashed;
            if (deleter === "here") {
              if (world.objects.get(NAME)!.record.state !== "deleted") yield* b.remove();
              yield* replace;
            }
            assert.strictEqual((yield* a.plan(true)).scope, "files", label);
            yield* a.remove(true);
            yield* a.start();
            assert.strictEqual(yield* a.work, "new\n", label);
            return crashed;
          }),
        ),
      );
  }).pipe(provide),
);

it.effect("a deleted workspace that still runs never passes for a new one with its name", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        yield* a.start({ create: { image } });
        yield* a.write("old");
        yield* b.remove(true);
        const planned = yield* a.plan();
        assert.lengthOf(planned.kept, 1);
        const create = a.start({ create: { image } });
        const crashed = yield* world.crashing(at, when, create);
        yield* a.supervise;
        const label = `step ${at} ${when}`;
        if (world.objects.get(NAME)!.record.state === "active")
          assert.strictEqual(yield* a.work, "", label);
        // Refused if the supervisor already started it.
        yield* Effect.exit(create);
        assert.strictEqual(yield* a.work, "", label);
        // The old files were confirmed, not the new workspace.
        assert.isTrue(Exit.isFailure(yield* Effect.exit(a.removePlanned(planned, true))), label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("a confirmed deletion does not follow the workspace to another machine", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.release;
    const planned = yield* a.plan(true);
    yield* b.start();
    yield* b.write("since");
    const refused = yield* Effect.flip(a.removePlanned(planned, true));
    assert.strictEqual(refused._tag === "WorkspaceRefusedError" && refused.reason, "changed");
    assert.strictEqual(yield* b.work, "since\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("a workspace that cannot start can be deleted by force despite an unfinished turn", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    world.setBusy(1);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(a.remove(true))));
    world.containers.clear();
    assert.isTrue(Exit.isFailure(yield* Effect.exit(a.remove())));
    world.containers.clear();
    yield* a.remove(true);
    assert.strictEqual(world.objects.get(NAME)!.record.state, "deleted");
  }).pipe(Effect.scoped, provide),
);

it.effect("a first start that never won does not claim the workspace that has the name now", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    world.holdWrites(true);
    yield* Effect.exit(a.start({ create: { image } }));
    world.holdWrites(false);
    yield* b.start({ create: { image } });
    yield* b.write("new");
    yield* b.release;
    assert.strictEqual((yield* a.plan(true)).scope, "files");
    yield* a.remove(true);
    yield* a.start();
    assert.strictEqual(yield* a.work, "new\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("an interrupted deletion is listed on a machine that never ran the workspace", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const world = yield* makeWorld;
        const [a, c] = [world.machine("a"), world.machine("c")];
        yield* a.start({ create: { image } });
        yield* a.release;
        const crashed = yield* world.crashing(at, when, c.remove());
        if (world.objects.get(NAME)!.record.state === "deleting")
          assert.isTrue(
            yield* fs.exists(path.join(c.disk, NAME, "lease.json")),
            `step ${at} ${when}`,
          );
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("a workspace on a lost machine can be deleted by force, even without any save", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.write("unsaved");
    assert.isTrue(Exit.isFailure(yield* Effect.exit(b.remove())));
    yield* b.remove(true);
    // It comes back: it stops, keeps its work, and can clean up.
    assert.strictEqual(yield* a.supervise, "fenced");
    assert.lengthOf((yield* a.plan()).kept, 1);
    yield* a.remove();
    yield* b.start({ create: { image } });
  }).pipe(Effect.scoped, provide),
);

it.effect("saves that cannot be recorded never make the owner give up its workspace", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    yield* a.write("one");
    yield* a.save;
    world.holdWrites(true);
    for (let failed = 0; failed < 12; failed += 1) yield* Effect.exit(a.save);
    world.holdWrites(false);
    assert.strictEqual(yield* a.supervise, "running");
    // The first of them arrives late.
    assert.isTrue(world.held[0]!());
    assert.strictEqual(yield* a.supervise, "running");
    yield* a.save;
    assert.strictEqual(yield* a.supervise, "running");
  }).pipe(Effect.scoped, provide),
);

it.effect("two copies continued from one save never share event numbers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld;
    const [a, b, c] = [world.machine("a"), world.machine("b"), world.machine("c")];
    yield* a.start({ create: { image } });
    yield* a.write("one");
    yield* a.save;
    const numbers = [];
    for (const next of [b, c]) {
      yield* next.start({ continueFromLastSave: true });
      const [taken] = yield* next.running;
      numbers.push(yield* fs.readFileString(`${taken!.directory}/state/separated`));
    }
    assert.notStrictEqual(numbers[0], numbers[1]);
  }).pipe(Effect.scoped, provide),
);

it.effect("a continued copy numbers its events past every other copy's, and forgets its addresses", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const contents = yield* WorkspaceContents.WorkspaceContents;
    const state = yield* fs.makeTempDirectoryScoped();
    const at = (...parts: ReadonlyArray<string>) => path.join(state, ...parts);
    const secret = (name: string) => at(...T3.SECRETS, `${name}.bin`);
    yield* fs.makeDirectory(at(...T3.SECRETS), { recursive: true });
    yield* fs.makeDirectory(at("tailscale"));
    for (const file of [
      secret("cloud-endpoint-runtime-config"),
      secret("environment-signing-key"),
      at("tailscale", "tailscaled.state"),
    ])
      yield* fs.writeFileString(file, "x");
    // The two tables as T3 Code creates them. test/compat.sh checks a real one.
    const db = new NodeSqlite.DatabaseSync(at(...T3.DATABASE));
    db.exec(`
      CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT);
      CREATE TABLE orchestration_v2_projection_metadata (projection_name TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL, last_sequence INTEGER NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO orchestration_events (note) VALUES ('a'), ('b');
    `);
    const append = () =>
      Number(db.prepare("INSERT INTO orchestration_events (note) VALUES ('c')").run().lastInsertRowid);
    const pruned = () =>
      db.prepare("SELECT last_sequence FROM orchestration_v2_projection_metadata WHERE projection_name = 'event-log-pruned-through'").get()?.last_sequence;
    // Since 0.1.19, T3 Code goes on from the highest of these.
    const started = () =>
      db.prepare("SELECT max(last_sequence) AS last FROM orchestration_v2_projection_metadata WHERE projection_name LIKE 'event-log-run:%'").get()?.last;

    const lost = append();
    let highest = lost;
    for (const epoch of [4, 5]) {
      yield* contents.separateHistory(state, epoch);
      // Pruned through a number no copy has used, so any older position gets a full snapshot.
      assert.isAbove(Number(pruned()), highest);
      assert.strictEqual(started(), pruned());
      const next = append();
      assert.strictEqual(next, Number(pruned()) + 1);
      highest = next;
    }
    db.close();

    yield* contents.forgetAddresses(state);
    assert.isFalse(yield* fs.exists(secret("cloud-endpoint-runtime-config")));
    assert.isFalse(yield* fs.exists(at("tailscale")));
    assert.isTrue(yield* fs.exists(secret("environment-signing-key")));
  }).pipe(
    Effect.scoped,
    Effect.provide(WorkspaceContents.layer.pipe(Layer.provideMerge(ProcessRunner.layer))),
    provide,
  ),
);

it.effect("a claim that reaches the bucket late still belongs to the machine that sent it", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    yield* a.write("one");
    world.containers.clear();
    world.holdWrites(true);
    yield* Effect.exit(a.supervise);
    yield* Effect.exit(a.supervise);
    world.holdWrites(false);
    assert.isTrue(world.held[0]!());
    assert.isFalse(world.held[1]!());
    assert.strictEqual(yield* a.supervise, "started");
    assert.strictEqual(yield* a.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("files older than the latest save never replace it, even with a matching claim", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    yield* a.write("one");
    yield* a.save;
    yield* fs.copy(a.disk, `${a.disk}.backup`);
    yield* a.write("two");
    yield* a.save;
    world.containers.clear();
    yield* fs.remove(a.disk, { recursive: true });
    yield* fs.rename(`${a.disk}.backup`, a.disk);

    assert.strictEqual(yield* a.supervise, "fenced");
    assert.include((yield* Effect.flip(a.start())).message, "This machine's files of demo are not its latest, as after restoring a disk.");
    assert.lengthOf(yield* a.running, 0);
    yield* a.start({ continueFromLastSave: true });
    assert.strictEqual(yield* a.work, "one\ntwo\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("files from an older backup never pass for the newest, also after the clock was set back", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    yield* a.write("one");
    yield* TestClock.setTime(Date.parse("2026-12-26T12:00:00Z"));
    yield* a.save;
    yield* fs.copy(a.disk, `${a.disk}.backup`);
    yield* a.write("two");
    yield* TestClock.setTime(Date.parse("2026-12-26T09:00:00Z"));
    yield* a.save;
    world.containers.clear();
    yield* fs.remove(a.disk, { recursive: true });
    yield* fs.rename(`${a.disk}.backup`, a.disk);
    assert.strictEqual(yield* a.supervise, "fenced");
    assert.lengthOf(yield* a.running, 0);
    yield* a.start({ continueFromLastSave: true });
    assert.strictEqual(yield* a.work, "one\ntwo\n");
  }).pipe(Effect.scoped, provide),
);

it.effect.each([
  ["while it ran there", true],
  ["before it came there", false],
] as const)("work from after the copy that replaced a lost storage stays on the machine that released it, also after many saves elsewhere: a copy from %s", ([, isRunning]) =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const label = `step ${at} ${when}`;
        const fs = yield* FileSystem.FileSystem;
        const world = yield* makeWorld;
        const [a, b, c] = [world.machine("a"), world.machine("b"), world.machine("c")];
        yield* c.start({ create: { image } });
        yield* c.write("one");
        yield* c.release;
        let copy = world.objects.get(NAME)!;
        yield* a.start();
        if (isRunning) copy = world.objects.get(NAME)!;
        yield* a.write("newer");
        yield* a.save;
        yield* a.release;
        const [state] = yield* statesOf(a);
        const newest = `${a.disk}/${NAME}/states/${state}`;
        assert.deepStrictEqual((yield* a.status).kept, [], label);

        world.objects.set(NAME, copy);
        assert.deepStrictEqual([(yield* a.status).kept, (yield* a.status).old], [[newest], []], label);
        assert.include((yield* Effect.flip(a.start())).message, "The newest files can be here", label);
        yield* b.start({ continueFromLastSave: true });
        for (const text of ["two", "three", "four"]) {
          yield* b.write(text);
          yield* b.save;
          assert.deepStrictEqual([(yield* a.status).kept, (yield* a.status).old], [[newest], []], label);
          assert.deepStrictEqual((yield* a.copies).copies, [{ directory: newest, saved: false }], label);
        }
        // What was released before the copy is all in there.
        assert.lengthOf((yield* c.status).old, 1, label);
        assert.deepStrictEqual((yield* c.status).kept, [], label);

        // It comes back, beside those files.
        yield* b.release;
        const crashed = yield* world.crashing(at, when, a.start());
        yield* a.supervise;
        yield* a.start();
        yield* a.save;
        assert.strictEqual(yield* a.work, "one\ntwo\nthree\nfour\n", label);
        assert.deepStrictEqual((yield* a.status).kept, [newest], label);
        assert.strictEqual(yield* fs.readFileString(`${newest}/state/work.txt`), "one\nnewer\n", label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("newer work that its owner deleted is not named again when the workspace comes back", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.save;
    const copy = world.objects.get(NAME)!;
    yield* a.write("newer");
    yield* a.release;
    world.objects.set(NAME, copy);
    yield* b.start({ continueFromLastSave: true });
    for (const text of ["one", "two", "three"]) yield* Effect.andThen(b.write(text), b.save);
    assert.lengthOf((yield* a.status).kept, 1);
    yield* a.removeCopies((yield* a.copies).copies);
    yield* b.release;
    yield* a.start();
    assert.deepStrictEqual([(yield* a.status).kept, (yield* a.copies).copies], [[], []]);
    assert.strictEqual(yield* a.work, "one\ntwo\nthree\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("a start that breaks off after a release calls nothing unsaved", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const label = `step ${at} ${when}`;
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        yield* b.start({ create: { image } });
        yield* b.release;
        yield* a.start();
        yield* a.write("one");
        yield* a.release;
        const crashed = yield* world.crashing(at, when, a.start());
        assert.deepStrictEqual((yield* a.status).kept, [], label);
        yield* a.start();
        assert.deepStrictEqual([yield* a.work, (yield* a.status).kept], ["one\n", []], label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("after any number of moves, no old copy is called unsaved", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const machines = [world.machine("a"), world.machine("b"), world.machine("c")];
    yield* machines[0]!.start({ create: { image } });
    for (let turn = 0; turn < 24; turn++) {
      const here = machines[turn % 3]!;
      if (turn > 0) yield* here.start();
      yield* here.write(`${turn}`);
      if (turn % 2 === 0) yield* here.save;
      if (turn % 4 === 0) yield* here.start({ restart: true });
      for (const one of machines) assert.deepStrictEqual((yield* one.status).kept, [], `turn ${turn}`);
      if (turn > 1) assert.lengthOf((yield* machines[(turn + 1) % 3]!.status).old, 1, `turn ${turn}`);
      yield* here.release;
    }
  }).pipe(Effect.scoped, provide),
);

it.effect("storage that went back to an older copy keeps the newest work running, and learns it with the next save", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        const label = `step ${at} ${when}`;
        yield* a.start({ create: { image } });
        yield* a.write("one");
        yield* a.save;
        const copy = world.objects.get(NAME)!;
        yield* TestClock.adjust("1 hour");
        yield* a.write("two");
        yield* a.save;
        world.objects.set(NAME, copy);

        assert.strictEqual(yield* a.supervise, "running", label);
        yield* TestClock.adjust("1 minute");
        const crashed = yield* world.crashing(at, when, a.save);
        yield* a.supervise;
        yield* a.save;
        assert.strictEqual(yield* a.work, "one\ntwo\n", label);
        yield* a.release;
        yield* b.start();
        assert.strictEqual(yield* b.work, "one\ntwo\n", label);

        // Once more, now that the newest work is elsewhere: this machine must not start its own.
        world.objects.set(NAME, copy);
        assert.strictEqual(yield* a.supervise, "not-here", label);
        assert.isTrue(Exit.isFailure(yield* Effect.exit(a.start())), label);
        assert.lengthOf(yield* a.running, 0, label);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("an image that cannot be fetched changes nothing, here or on the next machine", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.write("one");
    world.missingImages.add("typo:1");
    assert.isTrue(Exit.isFailure(yield* Effect.exit(a.start({ image: "typo:1" }))));
    assert.strictEqual(yield* a.work, "one\n");
    yield* a.release;
    world.missingImages.add(image);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(b.start())));
    world.missingImages.delete(image);
    yield* a.start();
    assert.strictEqual(yield* a.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("a container that starts after its workspace moved away is stopped", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    const [id, container] = [...world.containers][0]!;
    yield* a.release;
    yield* b.start();
    world.containers.set(id, container);
    yield* a.supervise;
    assert.lengthOf(yield* a.running, 0);
    assert.lengthOf(yield* b.running, 1);
  }).pipe(Effect.scoped, provide),
);

it.effect("a command from outside needs a workspace that runs here", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    assert.strictEqual(yield* a.enter, 3);
    world.containers.clear();
    assert.include((yield* Effect.flip(a.enter)).message, "does not run here");
    assert.deepEqual(world.entered, ["running"]);
  }).pipe(Effect.scoped, provide),
);

it.effect("one that an older version held still for a save goes on", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    for (const container of world.containers.values()) container.status = "paused";
    assert.strictEqual(yield* a.supervise, "running");
    assert.deepStrictEqual((yield* a.running).map(({ status }) => status), ["running"]);
  }).pipe(Effect.scoped, provide),
);

it.effect("a running turn blocks a release and an image change", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    world.setBusy(1);
    for (const attempt of [Effect.asVoid(a.release), Effect.asVoid(a.start({ image: "image:2" }))]) {
      const refused = yield* Effect.flip(attempt);
      assert.strictEqual(refused._tag === "WorkspaceRefusedError" && refused.reason, "busy");
    }
    assert.lengthOf(yield* a.running, 1);
  }).pipe(Effect.scoped, provide),
);

it("saves when a turn ends, although a save during that turn already counted it", () => {
  const saved = { savedRuns: 3, savedAt: 1000 };
  const [five, thirty] = [1000 + 5 * 60_000, 1000 + 30 * 60_000];
  assert.isFalse(isSaveDue(saved, { busy: 1, total: 4, awaited: 0 }, 2000));
  assert.isTrue(isSaveDue(saved, { busy: 0, total: 4, awaited: 0 }, 2000));
  assert.isFalse(isSaveDue(saved, { busy: 0, total: 3, awaited: 0 }, 2000));
  assert.isTrue(isSaveDue(saved, { busy: 1, total: 4, awaited: 0 }, five));
  // Its turn is over, and it waits for what it left running.
  assert.isTrue(isSaveDue(saved, { busy: 0, total: 3, awaited: 1 }, five));
  // Nobody works.
  assert.isFalse(isSaveDue(saved, { busy: 0, total: 3, awaited: 0 }, thirty - 1));
  assert.isTrue(isSaveDue(saved, { busy: 0, total: 3, awaited: 0 }, thirty));
});

it.effect("Docker is on unless someone turned it off, which moves along and restarts the workspace once", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    const record = () => world.objects.get(NAME)!.record;
    yield* a.start({ create: { image } });
    // An older roamspace would start another Docker with `true`, which does not have the volumes.
    assert.notProperty(record(), "docker");
    assert.strictEqual(world.docker.size, 0, "T3 Code does not wait for it");
    assert.deepStrictEqual([yield* a.docker, yield* a.docker], ["starting", "ready"]);
    world.docker.clear();
    yield* a.docker;
    assert.strictEqual(world.docker.size, 1, "it is kept running");

    yield* a.write("one");
    const before = record().epoch;
    yield* a.start({ docker: true });
    assert.strictEqual(record().epoch, before, "already on");
    yield* a.start({ docker: false });
    assert.strictEqual(record().epoch, before + 1);
    assert.isFalse(record().docker);
    assert.strictEqual(yield* a.docker, "off");
    yield* a.release;
    assert.strictEqual(yield* a.docker, "off");

    yield* b.start();
    yield* b.start({ restart: true });
    world.containers.clear();
    assert.strictEqual(yield* b.supervise, "started");
    assert.isFalse(record().docker);
    assert.strictEqual(yield* b.docker, "off");
    assert.strictEqual(world.docker.size, 0);
    yield* b.start({ docker: true });
    assert.notProperty(record(), "docker");
    assert.strictEqual(yield* b.docker, "starting");
    assert.strictEqual(yield* b.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("a workspace of before 0.20.0 gets Docker at its next start", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const world = yield* makeWorld;
    const a = world.machine("a");
    const age = (docker: boolean) =>
      Effect.gen(function* () {
        const file = path.join(a.disk, NAME, "lease.json");
        const lease = JSON.parse(yield* fs.readFileString(file));
        delete lease.current.docker;
        yield* fs.writeFileString(file, JSON.stringify(lease));
        const { docker: _docker, ...record } = world.objects.get(NAME)!.record;
        const old = docker ? { ...record, docker } : record;
        world.objects.set(NAME, { record: old, etag: JSON.stringify(old) });
      });
    yield* a.start({ create: { image } });
    yield* age(false);
    assert.deepStrictEqual([yield* a.supervise, yield* a.docker], ["running", "off"]);
    world.docker.clear();
    yield* a.start({ restart: true });
    assert.deepStrictEqual([yield* a.docker, yield* a.docker], ["starting", "ready"]);
    yield* age(true);
    yield* a.start({ restart: true });
    assert.notProperty(world.objects.get(NAME)!.record, "docker");
  }).pipe(Effect.scoped, provide),
);

it.effect("a machine that cannot run Docker runs the workspace anyway, and says why", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    world.makeUnable("run Docker");
    yield* a.start({ create: { image } });
    yield* a.write("one");
    assert.include((yield* Effect.flip(a.docker)).message, "needs crun");
    yield* a.save;
    yield* a.release;
    yield* a.start();
    world.containers.clear();
    assert.strictEqual(yield* a.supervise, "started");
    // Someone installed it.
    world.makeUnable(undefined);
    assert.strictEqual(yield* a.docker, "starting");
    assert.strictEqual(yield* a.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("the choice for devices moves along, and changing it restarts the workspace once", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    const epoch = () => world.objects.get(NAME)!.record.epoch;
    const given = Effect.map(b.running, (all) => all.map(({ devices }) => devices));
    yield* a.start({ create: { image, devices: true } });
    yield* a.write("one");
    yield* a.release;
    yield* b.start();
    assert.deepEqual(yield* given, [true]);

    const before = epoch();
    yield* b.start({ devices: true });
    assert.strictEqual(epoch(), before, "already on");
    // Another change says nothing about it, and the supervisor starts it the same way.
    yield* b.start({ docker: false });
    world.containers.clear();
    yield* b.supervise;
    assert.deepEqual(yield* given, [true]);
    const later = epoch();
    yield* b.start({ devices: false });
    assert.strictEqual(epoch(), later + 1);
    assert.isUndefined(world.objects.get(NAME)!.record.devices);
    assert.deepEqual(yield* given, [false]);
    assert.strictEqual(yield* b.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("a folder for large files stays on its machine, and another machine has an empty one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    const other = yield* fs.makeTempDirectoryScoped();
    const [first, second] = [`${other}/first`, `${other}/second`];
    const epoch = () => world.objects.get(NAME)!.record.epoch;
    const given = (on: typeof a) => Effect.map(on.running, (all) => all.map(({ local }) => local));

    // Nothing of roamspace itself, and nothing that has it in it. Then there is no workspace yet.
    for (const folder of [a.disk, `${a.disk}/..`, `${a.disk}/${NAME}`])
      assert.include((yield* Effect.flip(a.start({ create: { image, local: folder } }))).message, "has the files of roamspace itself in it");
    assert.isUndefined(world.objects.get(NAME));

    yield* a.start({ create: { image, local: first } });
    assert.deepStrictEqual([yield* given(a), yield* a.localFolder], [[first], first]);
    assert.strictEqual(yield* a.docker, "starting");
    yield* fs.writeFileString(`${first}/render`, "hours of work");
    yield* a.write("one");
    // The storage only says that there is one.
    assert.notInclude(JSON.stringify(world.objects.get(NAME)!.record), other);
    yield* a.release;

    yield* b.start();
    const [there] = yield* given(b);
    assert.strictEqual(there, `${b.disk}/${NAME}/local`);
    assert.deepStrictEqual(yield* fs.readDirectory(there!), []);
    yield* b.release;
    assert.strictEqual(yield* a.localFolder, first, "it is still here");
    yield* a.start();
    assert.deepStrictEqual(yield* given(a), [first]);
    assert.strictEqual(yield* fs.readFileString(`${first}/render`), "hours of work");

    const before = epoch();
    yield* a.start({ local: first });
    assert.strictEqual(epoch(), before, "it has that one already");
    yield* a.start({ local: second });
    assert.deepStrictEqual([epoch(), yield* given(a)], [before + 1, [second]]);
    // Its disk is not there. The workspace goes on, and does not get an empty one in its place.
    yield* fs.remove(second, { recursive: true });
    assert.include((yield* Effect.flip(a.start({ restart: true }))).message, `is gone: ${second}. Is it on a disk that is not mounted?`);
    assert.deepStrictEqual([epoch(), yield* given(a), yield* fs.exists(second)], [before + 1, [second], false]);
    yield* a.start({ local: first });
    // The supervisor starts it the same way.
    world.containers.clear();
    yield* a.supervise;
    assert.deepStrictEqual(yield* given(a), [first]);

    yield* a.start({ local: false });
    assert.deepStrictEqual([yield* given(a), yield* a.localFolder, world.objects.get(NAME)!.record.local], [[undefined], undefined, undefined]);
    yield* a.start({ local: first });
    yield* a.remove();
    assert.strictEqual(yield* fs.readFileString(`${first}/render`), "hours of work", "only its owner deletes that");
  }).pipe(Effect.scoped, provide),
);

it.effect("a time zone moves along, and changing it restarts the workspace once", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    const epoch = () => world.objects.get(NAME)!.record.epoch;
    const zones = Effect.map(b.running, (all) => all.map(({ timeZone }) => timeZone));
    yield* a.start({ create: { image, timeZone: "Europe/Amsterdam" } });
    yield* a.write("one");
    yield* a.release;
    yield* b.start();
    assert.deepEqual(yield* zones, ["Europe/Amsterdam"]);

    const before = epoch();
    yield* b.start({ timeZone: "Europe/Amsterdam" });
    assert.strictEqual(epoch(), before, "already set");
    yield* b.start({ timeZone: "Asia/Tokyo" });
    assert.strictEqual(epoch(), before + 1);
    // Later changes and restarts say nothing about it.
    yield* b.start({ docker: false });
    world.containers.clear();
    yield* b.supervise;
    assert.deepEqual(yield* zones, ["Asia/Tokyo"]);
    assert.strictEqual(yield* b.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("a return gets all of the save if there is no old copy of it, or if restic cannot restore over that", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    const none = `${a.disk}/.none`;
    /** With what the check before a move compares, and then how it comes back to a. */
    const comeBack = Effect.gen(function* () {
      yield* b.save;
      const compared = world.weighed.length;
      world.setMost(5);
      assert.strictEqual(yield* a.weighMost, 5);
      assert.lengthOf(world.weighed, compared, "without a look at the old copy");
      yield* a.weigh;
      yield* b.release;
      world.restores.length = 0;
      yield* a.start();
      return [world.weighed.at(-1), world.restores];
    });
    yield* a.start({ create: { image } });
    yield* a.write("one");
    const { directory } = (yield* a.running)[0]!;
    yield* a.release;
    yield* b.start();
    world.makeUnable("restore over a copy");
    assert.deepStrictEqual(yield* comeBack, [directory, ["copy", "empty"]]);
    assert.strictEqual(yield* a.work, "one\n");
    yield* a.save;
    assert.lengthOf(yield* statesOf(a), 1);

    world.makeUnable(undefined);
    yield* a.release;
    yield* b.start();
    yield* a.removeCopies((yield* a.copies).copies);
    assert.deepStrictEqual(yield* comeBack, [none, ["empty"]]);
    assert.strictEqual(yield* a.work, "one\n");

    // Another workspace with the same name.
    yield* a.release;
    yield* b.start();
    yield* b.remove();
    yield* b.start({ create: { image } });
    yield* b.write("new");
    assert.deepStrictEqual(yield* comeBack, [none, ["empty"]]);
    assert.strictEqual(yield* a.work, "new\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("a workspace that comes straight back uses the files that stayed", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image } });
    const [before] = yield* a.running;
    yield* a.release;
    yield* a.start();
    const [running] = yield* a.running;
    assert.strictEqual(running!.directory, before!.directory);
    assert.lengthOf((yield* a.status).kept, 0);
  }).pipe(Effect.scoped, provide),
);

it.effect("deleting old saves never takes what a start needs, also after a crash at any step", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const [a, b] = [world.machine("a"), world.machine("b")];
        yield* a.start({ create: { image } });
        for (const line of ["one", "two", "three"]) {
          yield* a.write(line);
          yield* a.save;
        }
        const more = yield* world.crashing(
          at,
          when,
          Effect.gen(function* () {
            yield* a.thin;
            yield* a.write("four");
            yield* a.save;
            yield* a.thin;
          }),
        );
        // Whatever happened, the last save that the record names is there, and has all work of before.
        const { record } = [...world.objects.values()][0]!;
        assert.isTrue(world.snapshots.has(record.snapshot!));
        assert.include(world.snapshots.get(record.snapshot!)!.work, "three");
        // The machine still knows that the workspace is its own.
        yield* a.supervise;
        assert.include(yield* a.work, "three");
        yield* a.thin;
        yield* a.release;
        yield* b.start();
        assert.include(yield* b.work, "three");
        yield* b.write("five");
        yield* b.save;
        assert.isNumber(yield* b.thin);
        assert.isTrue(world.snapshots.has([...world.objects.values()][0]!.record.snapshot!));
        return more;
      }),
    ),
  ).pipe(provide),
);

it.effect("only the machine that had a workspace last deletes its old saves, also when it rests", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const [a, b] = [world.machine("a"), world.machine("b")];
      yield* a.start({ create: { image } });
      yield* a.save;
      yield* a.write("one");
      yield* a.save;
      assert.deepStrictEqual(yield* b.weighKeep, { saves: 2, surplus: 1 });
      assert.isNull(yield* b.thin);
      assert.strictEqual(yield* a.thin, 1);
      // Right after a release, another machine reads the saves.
      yield* a.write("two");
      yield* a.release;
      assert.isNull(yield* a.thin);
      yield* TestClock.adjust("25 hours");
      assert.isNull(yield* b.thin);
      assert.strictEqual(yield* a.thin, 1);
      yield* b.start();
      assert.include(yield* b.work, "two");
      yield* b.save;
      assert.isNull(yield* a.thin);
      assert.strictEqual(yield* b.thin, 1);
    }),
  ).pipe(provide),
);

it.effect("only the machine that has a workspace checks its saves, and not while an agent works", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const [a, b] = [world.machine("a"), world.machine("b")];
      yield* a.start({ create: { image } });
      const { workspace } = [...world.objects.values()][0]!.record;
      assert.strictEqual(yield* a.check, "later", "before its first save");
      yield* a.save;
      assert.deepStrictEqual(yield* a.check, { damage: null });
      assert.strictEqual(yield* b.check, "elsewhere");
      world.setBusy(1);
      assert.strictEqual(yield* a.check, "later");
      world.setBusy(0);
      assert.deepStrictEqual(world.checks, [`${workspace} 3`]);
      world.break("pack 12: does not exist");
      assert.deepStrictEqual(yield* a.check, { damage: `saves-${workspace}: pack 12: does not exist` });
      yield* a.release;
      assert.strictEqual(yield* a.check, "elsewhere");
    }),
  ).pipe(provide),
);

it.effect("no save goes if another machine took over while old ones were looked for", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const a = world.machine("a");
      yield* a.start({ create: { image } });
      yield* a.save;
      const [stored] = [...world.objects.values()];
      const late = "f".repeat(64);
      const publish = (change: object) => () => {
        world.snapshots.set(late, { workspace: stored!.record.workspace, work: "late" });
        const record = { ...[...world.objects.values()][0]!.record, snapshot: late, ...change };
        world.objects.set(NAME, { record, etag: JSON.stringify(record) });
      };
      // Another machine took over.
      world.onSurplus(publish({ claim: "other", machine: "b" }));
      assert.isNull(yield* a.thin);
      assert.strictEqual(world.snapshots.size, 2);
    }),
  ).pipe(provide),
);

it.effect("a file comes back from the newest save that has it, on any machine", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const fs = yield* FileSystem.FileSystem;
      const [a, b] = [world.machine("a"), world.machine("b")];
      yield* a.start({ create: { image } });
      assert.strictEqual(yield* b.weigh, 0, "a machine that gets it now needs no room for a save");
      const [container] = yield* a.running;
      const work = (text: string) =>
        Effect.andThen(fs.writeFileString(`${container!.directory}/state/work.txt`, text), a.save);
      for (const text of ["x", "notes\n", "notes\n", "notes\nmore", "x", "x", "x", "x", "x", "x", "x"]) yield* work(text);

      const { saves, newest, versions } = yield* b.history("/state/notes");
      assert.lengthOf(saves, 11);
      assert.strictEqual(newest?.at, 4);
      assert.strictEqual(yield* b.weigh, 1);
      // Each version once, with the first save that has it.
      assert.deepStrictEqual(versions.map(({ at }) => at), [4, 2]);
      // First in the last one, then in the four before it, and then in the rest.
      assert.deepStrictEqual(world.searched.slice(0, 3), [1, 4, 6]);

      const to = yield* fs.makeTempDirectoryScoped();
      assert.strictEqual((yield* b.bring("/state/notes", to)).at, 4);
      assert.strictEqual(yield* fs.readFileString(`${to}/brought`), "notes\nmore");
      assert.strictEqual((yield* b.bring("/state/notes", to, saves[1]!.id)).at, 2);
      const refusal = (effect: Effect.Effect<unknown, { readonly message: string }>) =>
        Effect.map(Effect.flip(effect), ({ message }) => message);
      assert.include(yield* refusal(b.bring("/state/other", to)), "None of the last 11 saves");
      assert.include(yield* refusal(b.bring("/state/notes", to, saves[0]!.id)), "does not have /state/notes");
      assert.include(yield* refusal(b.bring("/state/notes", to, "f".repeat(64))), "has no save");
      // By time: here, the third save is of 3 milliseconds after 1970.
      assert.strictEqual((yield* b.bring("/state/notes", to, undefined, 3)).at, 3);
      assert.include(yield* refusal(b.bring("/state/notes", to, undefined, 1)), "None of the last 1 saves of demo before that time");
      assert.include(yield* refusal(b.bring("/state/notes", to, undefined, 0)), "demo has no save from before that time");
      // Only by `b.weigh` above.
      assert.lengthOf(world.weighed, 1, "the search told how large a file is");
      world.grow(2 ** 60);
      assert.include(yield* refusal(b.bring("/state/notes", to)), "no room");
      // It goes to one disk, and the agent copies it to that of the workspace. Each needs room once.
      const GB = 1024 ** 3;
      world.grow(10 * GB);
      Object.assign(world.room, { workspaces: 12 * GB, other: 12 * GB });
      assert.strictEqual((yield* b.bring("/state/notes", to)).at, 4);
      world.room.workspaces = 5 * GB;
      assert.include(yield* refusal(b.bring("/state/notes", to)), "The disk at /workspaces has no room");
      Object.assign(world.room, { workspaces: 12 * GB, other: 5 * GB });
      assert.include(yield* refusal(b.bring("/state/notes", to)), "The disk at /other has no room");
      Object.assign(world.room, { workspaces: 12 * GB, isOne: true });
      assert.include(yield* refusal(b.bring("/state/notes", to)), "copied once more");
      world.room.workspaces = 22 * GB;
      assert.strictEqual((yield* b.bring("/state/notes", to)).at, 4);
      assert.strictEqual((yield* b.history("/state/other")).newest, undefined);
    }),
  ).pipe(provide),
);

it.effect("whatever happens while the storage goes to another place, that one has all of it, or it is refused", () =>
  Effect.gen(function* () {
    const acts = { "a start": "released", "a takeover": "running", "a save": "running", "a release": "running", "a deletion": "released", "another T3 Code": "running" } as const;
    for (const [what, how] of Object.entries(acts)) {
      let [wins, refusals] = [0, 0];
      for (const first of ["the switch", "the other"])
        for (let at = 0; ; at += 1) {
          const label = `${what}, ${first}, at ${at}`;
          const world = yield* makeWorld;
          const [a, b] = [world.machine("a"), world.machine("b")];
          yield* a.start({ create: { image } });
          yield* a.write("one");
          yield* a.save;
          yield* a.supervise;
          yield* a.write("two");
          if (how === "released") yield* a.release;
          const act = {
            ...{ "a start": b.start(), "a takeover": b.start({ continueFromLastSave: true }), "a save": a.save },
            ...{ "a release": a.release, "a deletion": a.remove(), "another T3 Code": a.start({ image: "image:2" }) },
          }[what]!;
          let other: Exit.Exit<unknown, unknown> | undefined;
          let after: ReadonlyMap<string, unknown> | undefined;
          // Once the storage is closed, its records are as the new place gets them.
          const close = Effect.andThen(a.close, Effect.sync(() => void (after = new Map(world.objects))));
          const inside = (one: Effect.Effect<unknown, unknown>) => Effect.map(Effect.exit(one), (exit) => void (other = exit));
          const done = yield* first === "the switch" ? world.during(at, close, inside(act)) : world.during(at, act as Effect.Effect<unknown, unknown>, inside(close));
          if (done === undefined) break;
          const [switched, acted] = first === "the switch" ? [done, other!] : [other!, done];
          if (Exit.isSuccess(acted)) wins += 1;
          else refusals += 1;
          // Only a deletion that is under way holds it up.
          if (Exit.isFailure(switched)) assert.strictEqual(what, "a deletion", label);
          else if (what !== "a deletion" || Exit.isFailure(acted)) assert.deepStrictEqual(new Map(world.objects), after, label);

          // All machines go on with what the new place has.
          yield* a.open;
          const running = [yield* a.supervise, yield* b.supervise].filter((state) => state === "running" || state === "started");
          assert.lengthOf([...(yield* a.running), ...(yield* b.running)], running.length, label);
          const { state, machine } = world.objects.get(NAME)!.record;
          assert.strictEqual(running.length, state === "active" ? 1 : 0, label);
          if (state === "deleting" || state === "deleted") continue;
          const owner = machine === "a" ? a : b;
          if (state === "saved") yield* owner.start();
          assert.strictEqual(yield* owner.work, what === "a takeover" && machine === "b" ? "one\n" : "one\ntwo\n", label);
          yield* owner.save;
        }
      assert.isAbove(wins, 0, what);
      assert.isAbove(refusals, 0, what);
    }
  }).pipe(Effect.scoped, provide),
);

it.effect("a switch that stops at any moment is done again or undone, and a workspace that runs goes on", () =>
  atEveryStep((at, when) =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const [a, b] = [world.machine("a"), world.machine("b")];
      const label = `${when} ${at}`;
      yield* a.start({ create: { image } });
      yield* a.write("one");
      yield* a.save;
      const crashed = yield* world.crashing(at, when, a.close);
      yield* a.close;
      assert.strictEqual(yield* a.supervise, "running", label);
      for (const act of [a.save, a.release, a.start({ restart: true }), b.start({ continueFromLastSave: true })] as ReadonlyArray<Effect.Effect<unknown, Error>>)
        assert.include((yield* Effect.flip(act)).message, "Your storage goes to another place, or did.", label);
      assert.lengthOf(yield* a.running, 1, label);
      yield* a.open;
      yield* a.write("two");
      yield* a.release;
      yield* b.start();
      assert.strictEqual(yield* b.work, "one\ntwo\n", label);
      return crashed;
    }).pipe(Effect.scoped),
  ).pipe(provide),
);

it.effect("in the old place of a storage, nobody makes or deletes a workspace, and a deleted one stays deleted", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.release;
    yield* a.close;
    const acts: ReadonlyArray<Effect.Effect<unknown, Error>> = [b.start({ create: { image } }), b.start({ continueFromLastSave: true }), a.start(), a.remove()];
    for (const act of acts) assert.include((yield* Effect.flip(act)).message, "Your storage goes to another place, or did.");
    yield* a.open;
    yield* a.remove();
    yield* a.close;
    assert.strictEqual(world.objects.get(NAME)!.record.state, "deleted");
    assert.include((yield* Effect.flip(b.start({ create: { image } }))).message, "Your storage goes to another place, or did.");
    yield* a.open;
    assert.include((yield* Effect.flip(b.start())).message, "demo was deleted.");
  }).pipe(Effect.scoped, provide),
);

it.effect("after a loss of the storage, what runs goes on with all its work, whatever it did since the copy", () =>
  Effect.gen(function* () {
    /** What happened since the copy, and on which machine it runs then. */
    const since = {
      "it was made": "a",
      // The same as no copy at all.
      "it was made, saved and restarted": "a",
      "it restarted": "a",
      "it saved and restarted": "a",
      "it moved": "b",
      "it moved twice, and restarted": "a",
      "nothing": "a",
    } as const;
    for (const [what, where] of Object.entries(since))
      yield* atEveryStepOf((at, when) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const [a, b, c] = [world.machine("a"), world.machine("b"), world.machine("c")];
          const label = `${what}, ${when} ${at}`;
          const isNew = what.startsWith("it was made");
          const copy = new Map(world.objects);
          yield* a.start({ create: { image } });
          yield* a.write("one");
          if (!isNew) {
            yield* a.save;
            yield* a.supervise;
            copy.set(NAME, world.objects.get(NAME)!);
          }
          if (what.includes("saved")) yield* a.save;
          if (what.includes("restarted") && !what.includes("moved")) yield* a.start({ restart: true });
          if (what.includes("moved")) yield* Effect.andThen(a.release, b.start());
          if (what.includes("twice")) yield* Effect.all([b.release, a.start(), a.start({ restart: true })]);
          const [here, other] = where === "a" ? [a, b] : [b, a];
          yield* here.write("two");
          yield* here.supervise;

          world.objects.clear();
          for (const [name, stored] of copy) world.objects.set(name, stored);
          const crashed = yield* world.crashing(at, when, here.supervise);
          assert.notInclude(["running", "started"], yield* other.supervise, label);
          assert.strictEqual(yield* here.supervise, "running", label);
          assert.strictEqual(yield* here.work, "one\ntwo\n", label);
          assert.include((yield* Effect.flip(c.start())).message, `belongs to ${where}`, label);
          yield* here.release;
          yield* c.start();
          assert.strictEqual(yield* c.work, "one\ntwo\n", label);
          for (const one of [a, b]) yield* one.supervise;
          assert.lengthOf([...(yield* a.running), ...(yield* b.running)], 0, label);
          return crashed;
        }).pipe(Effect.scoped),
      );
  }).pipe(provide),
);

it.effect("after a loss of the storage, one that someone continued from the copy stays there, whoever comes first", () =>
  Effect.gen(function* () {
    for (const first of ["the old one", "the new one"]) {
      const world = yield* makeWorld;
      const [a, b] = [world.machine("a"), world.machine("b")];
      yield* a.start({ create: { image } });
      yield* a.write("one");
      yield* a.save;
      const copy = world.objects.get(NAME)!;
      yield* a.start({ restart: true });
      yield* a.write("two");
      yield* a.supervise;
      world.objects.set(NAME, copy);
      if (first === "the old one") yield* a.supervise;
      yield* b.start({ continueFromLastSave: true });
      assert.strictEqual(yield* a.supervise, "fenced", first);
      assert.lengthOf(yield* a.running, 0, first);
      assert.strictEqual(yield* b.supervise, "running", first);
      assert.strictEqual(yield* b.work, "one\n", first);
      // What was only on the old one stays there.
      assert.lengthOf((yield* a.status).kept, 1, first);
    }
  }).pipe(Effect.scoped, provide),
);

it.effect("whatever happens while a workspace gets another place for its saves, its work is where its record says, and it can go on anywhere", () =>
  Effect.gen(function* () {
    const acts = ["a takeover", "a save", "a release"] as const;
    for (const what of acts) {
      let moves = 0;
      for (const first of ["the switch", "the other"])
        for (let at = 0; ; at += 1) {
          const label = `${what}, ${first}, at ${at}`;
          const world = yield* makeWorld;
          const [a, b, c] = [world.machine("a"), world.machine("b"), world.machine("c")];
          yield* a.start({ create: { image } });
          yield* a.write("one");
          yield* a.save;
          yield* a.supervise;
          yield* a.write("two");
          const act: Effect.Effect<unknown, unknown> = { "a takeover": b.start({ continueFromLastSave: true }), "a save": a.save, "a release": a.release }[what];
          let other: Exit.Exit<unknown, unknown> | undefined;
          const inside = (one: Effect.Effect<unknown, unknown>) => Effect.map(Effect.exit(one), (exit) => void (other = exit));
          const done = yield* first === "the switch" ? world.during(at, a.move("nas"), inside(act)) : world.during(at, act, inside(a.move("nas")));
          if (done === undefined) break;
          const [moved, acted] = first === "the switch" ? [done, other!] : [other!, done];
          assert.isTrue(Exit.isSuccess(moved), label);
          moves += 1;
          // Only what was on its way to the old place has to be done again.
          if (Exit.isFailure(acted)) assert.match(String(Cause.squash(acted.cause)), /claimed demo first|changed hands before this save|went to another storage during this one/u, label);
          const { storage, version, state, machine, snapshot } = world.objects.get(NAME)!.record;
          assert.deepStrictEqual([storage, version], ["nas", 3], label);
          assert.include(world.snapshots.get(snapshot!)!.places ?? [], "nas", label);
          const owner = machine === "a" ? a : b;
          if (state === "active") yield* owner.supervise;
          else yield* owner.start();
          const work = what === "a takeover" && machine === "b" ? "one\n" : "one\ntwo\n";
          assert.strictEqual(yield* owner.work, work, label);
          yield* owner.release;
          yield* c.start();
          assert.strictEqual(yield* c.work, work, label);
        }
      assert.isAbove(moves, 0, what);
    }
  }).pipe(Effect.scoped, provide),
);

it.effect("after a loss of the own place of a workspace, it goes on with all its work, and the next save repairs the rest", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image } });
    yield* a.write("one");
    const { id } = yield* a.save;
    yield* a.move("nas");
    yield* a.write("two");
    yield* a.save;
    // The storage of all only has the first one. This is what `goOnIn` in src/Machine.ts writes.
    const goOn = () => {
      const { record } = world.objects.get(NAME)!;
      const older = WorkspaceRecords.placedIn({ ...record, snapshot: id, saves: record.saves! - 1 }, undefined);
      world.objects.set(NAME, { record: older, etag: JSON.stringify(older) });
    };
    goOn();
    assert.strictEqual(yield* a.supervise, "running");
    yield* a.save;
    yield* a.release;
    yield* b.start();
    assert.strictEqual(yield* b.work, "one\ntwo\n");
    // Does nobody run it? Then the machine with the newer files says so.
    yield* b.move("nas");
    yield* b.write("three");
    yield* b.release;
    goOn();
    assert.include((yield* Effect.flip(b.start())).message, "The storage has an older state of demo than this machine.");
  }).pipe(Effect.scoped, provide),
);
