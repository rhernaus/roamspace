import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../src/ProcessRunner.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import * as WorkspaceContents from "../src/Contents.ts";
import * as WorkspaceHost from "../src/Host.ts";
import { isSaveDue } from "../src/Machine.ts";
import * as WorkspaceRecords from "../src/Records.ts";
import { type Cloud, CloudError } from "../src/clouds.ts";
import * as Rentals from "../src/Rentals.ts";
import * as WorkspaceSaves from "../src/Saves.ts";
import * as T3 from "../src/t3.ts";

const NAME = "demo";

/** One bucket and any number of machines. A machine is recreated after a crash, keeping its disk. */
const makeWorld = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const context = yield* Effect.context<Path.Path | SecureRandom.SecureRandom>();
  const directory = yield* fs.makeTempDirectoryScoped();
  const objects = new Map<string, WorkspaceRecords.StoredRecord>();
  const snapshots = new Map<string, { workspace: string; work: string }>();
  const containers = new Map<string, { directory: string; status: "running" | "paused" }>();
  let backups = 0;
  let messageDuringStop = false;
  let size = 1;
  let unreadable: ReadonlyArray<string> = [];
  let stubborn = false;
  const docker = new Set<string>();
  // Writes that left this machine without an answer and may still arrive.
  let holdWrites = false;
  const held: Array<() => boolean> = [];
  let busy = 0;
  const missingImages = new Set<string>();
  const offline = new Set<string>();
  const engineDown = new Set<string>();
  // Kills the process at one external step, before it happens or right after it took effect.
  let crash: { at: number; when: "before" | "after" } | undefined;
  let steps = 0;

  const external = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      const here = steps;
      steps += 1;
      // A killed process cannot clean up either.
      if (crash !== undefined && here > crash.at) return Effect.interrupt;
      if (crash?.at !== here) return effect;
      const { when } = crash;
      return when === "before" ? Effect.interrupt : Effect.andThen(effect, Effect.interrupt);
    });

  const file = (state: string) => path.join(state, "work.txt");
  const readWork = (state: string) =>
    Effect.orElseSucceed(fs.readFileString(file(state)), () => "");

  const machine = (label: string) => {
    const unreachable = new WorkspaceRecords.StorageUnavailableError({
      detail: "offline",
      rejected: false,
    });
    const reach = <A>(
      effect: Effect.Effect<A, WorkspaceRecords.StorageUnavailableError>,
    ): Effect.Effect<A, WorkspaceRecords.StorageUnavailableError> =>
      external(Effect.suspend(() => (offline.has(label) ? Effect.fail(unreachable) : effect)));
    const engine = <A>(effect: Effect.Effect<A>) =>
      external(
        Effect.suspend(() =>
          engineDown.has(label)
            ? Effect.fail(
                new WorkspaceContainers.ContainerError({ operation: "answer", detail: "down" }),
              )
            : effect,
        ),
      );
    const ports = Layer.mergeAll(
      Layer.succeed(WorkspaceRecords.WorkspaceRecords, {
        read: (name) => reach(Effect.sync(() => objects.get(name))),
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
      }),
      Layer.succeed(WorkspaceContainers.WorkspaceContainers, {
        status: (id) => engine(Effect.sync(() => containers.get(id)?.status ?? "absent")),
        built: () => Effect.succeed(null),
        loaded: () => Effect.void,
        prepare: (image) =>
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
            Effect.sync(() => {
              containers.set(spec.id, { directory: spec.directory, status: "running" });
            }),
          ),
        pause: (id) =>
          engine(
            Effect.sync(() => {
              containers.get(id)!.status = "paused";
            }),
          ),
        unpause: (id) =>
          engine(
            Effect.sync(() => {
              containers.get(id)!.status = "running";
            }),
          ),
        attachDocker: (spec) =>
          engine(
            Effect.sync(() => {
              docker.add(spec.id);
            }),
          ),
        forgetDocker: () => Effect.void,
        own: () =>
          Effect.sync(() => {
            if (!stubborn) unreadable = [];
          }),
        erase: () => Effect.void,
        stop: (id) => engine(Effect.sync(() => void containers.delete(id))),
        exec: () => Effect.succeed(""),
        extract: () => Effect.void,
      }),
      Layer.succeed(WorkspaceSaves.WorkspaceSaves, {
        backup: (input) =>
          external(
            Effect.map(readWork(input.directory), (work) => {
              backups += 1;
              const id = String(backups).padStart(64, "0");
              snapshots.set(id, { workspace: input.workspace, work });
              return id;
            }),
          ),
        restore: (_workspace, snapshot, target) =>
          external(
            Effect.orDie(
              Effect.andThen(
                fs.makeDirectory(target),
                fs.writeFileString(file(target), snapshots.get(snapshot)!.work),
              ),
            ),
          ),
        remove: (workspace) =>
          external(
            Effect.sync(() => {
              for (const [id, save] of snapshots)
                if (save.workspace === workspace) snapshots.delete(id);
            }),
          ),
        isOwn: () => Effect.succeed(true),
        findImage: () => Effect.succeed(undefined),
        loadImage: () => Effect.void,
        keepImage: () => Effect.void,
        prepare: Effect.void,
      }),
      Layer.succeed(WorkspaceContents.WorkspaceContents, {
        // Every line of work is one finished turn.
        runs: (state) =>
          Effect.gen(function* () {
            const stopped = ![...containers.values()].some((c) => c.directory === state);
            if (stopped && messageDuringStop) {
              messageDuringStop = false;
              yield* Effect.orDie(fs.writeFileString(file(state), "late\n", { flag: "a" }));
            }
            return { busy, total: (yield* readWork(state)).split("\n").length };
          }),
        check: () => Effect.void,
        unreadable: () => Effect.sync(() => unreadable),
        bytes: () => Effect.sync(() => size),
        copy: (source, target) =>
          external(Effect.orDie(fs.copy(source, target, { overwrite: true }))),
        forgetAddresses: (state) =>
          Effect.orDie(fs.writeFileString(path.join(state, "unlinked"), "")),
        separateHistory: (state, epoch) =>
          Effect.orDie(fs.writeFileString(path.join(state, "separated"), String(epoch))),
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
          WorkspaceHost.layer({ directory: path.join(directory, label), machine: label }).pipe(
            Layer.provide(ports),
            // A crash can also come between two removals on this disk.
            Layer.provide(
              Layer.succeed(FileSystem.FileSystem, {
                ...fs,
                remove: (target, options) => external(fs.remove(target, options)),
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
      releaseIf: (workspace?: string) =>
        use((host) => host.release(NAME, workspace === undefined ? {} : { workspace })),
      cut: use((host) => host.release(NAME, { rented: { cut: true } })),
      giveBack: use((host) => host.release(NAME, { rented: { cut: false } })),
      recall: (from: string) => use((host) => host.recall(NAME, from)),
      takeBack: (input: WorkspaceHost.TakeBackInput) => use((host) => host.takeBack(input)),
      save: use((host) => host.save(NAME)),
      plan: (force = false) => use((host) => host.planRemoval({ name: NAME, force })),
      remove: (force = false) =>
        use((host) =>
          Effect.flatMap(host.planRemoval({ name: NAME, force }), (planned) =>
            host.remove({ name: NAME, force, planned }),
          ),
        ),
      removePlanned: (planned: WorkspaceHost.Removal, force = false) =>
        use((host) => host.remove({ name: NAME, force, planned })),
      supervise: use((host) => host.supervise(NAME)),
      status: use((host) => host.status(NAME)),
      disk: path.join(directory, label),
      running,
      /** What a user on this machine sees, or undefined when nothing runs here. */
      work: Effect.gen(function* () {
        const [container] = yield* running;
        return container === undefined ? undefined : yield* readWork(container.directory);
      }),
      write: (line: string) =>
        Effect.gen(function* () {
          const [container] = yield* running;
          yield* fs.writeFileString(file(container!.directory), `${line}\n`, { flag: "a" });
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
    docker,
    makeUnreadable: (files: ReadonlyArray<string>, forGood = false) => {
      unreadable = files;
      stubborn = forGood;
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
    messageDuringStop: () => {
      messageDuringStop = true;
    },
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

const provide = Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer));

/** Repeats a scenario in a fresh world, crashing it at each external step in turn. */
const atEveryStep = <E, R>(
  scenario: (at: number, when: "before" | "after") => Effect.Effect<boolean, E, R>,
) =>
  Effect.gen(function* () {
    let crashes = 0;
    for (const when of ["before", "after"] as const)
      for (let at = 0; yield* scenario(at, when); at += 1) crashes += 1;
    assert.isAbove(crashes, 8);
  });

const image = "image:1";

it.effect("an interrupted start on a machine with an older copy never runs that copy", () =>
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
        yield* b.write("three");
        yield* b.release;
        yield* a.start();
        assert.strictEqual(yield* a.work, "one\ntwo\nthree\n", label);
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

it.effect.each([
  ["small", 1],
  ["large", 5 * 1024 ** 3],
] as const)("an interrupted save of a %s workspace never leaves it frozen", ([, bytes]) =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.grow(bytes);
        const a = world.machine("a");
        yield* a.start({ create: { image } });
        yield* a.write("one");
        const crashed = yield* world.crashing(at, when, a.save);
        assert.strictEqual(yield* a.supervise, "running");
        assert.deepStrictEqual(
          (yield* a.running).map(({ status }) => status),
          ["running"],
          `step ${at} ${when}`,
        );
        yield* a.save;
        assert.strictEqual([...world.snapshots.values()].at(-1)?.work, "one\n");
        return crashed;
      }),
    ),
  ).pipe(provide),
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
        assert.isTrue(yield* fs.exists(`${taken!.directory}/unlinked`), label);
        assert.isTrue(yield* fs.exists(`${taken!.directory}/separated`), label);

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
        assert.lengthOf((yield* a.status).kept, 1, label);
        return crashed;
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
        yield* a.save;
        const label = `step ${at} ${when}`;
        assert.isTrue(Exit.isFailure(yield* Effect.exit(b.plan())), label);

        const crashed = yield* world.crashing(at, when, a.remove());
        // Whatever the crash left, it is either still whole or gone for good.
        yield* a.supervise;
        const { state } = world.objects.get(NAME)!.record;
        assert.strictEqual(yield* a.work, state === "active" ? "one\n" : undefined, label);
        if (state === "active") assert.strictEqual(world.snapshots.size, 3, label);
        // An unfinished one stays listed, and the name stays taken.
        if (state === "deleting") {
          assert.isTrue(yield* fs.exists(path.join(a.disk, NAME, "lease.json")), label);
          assert.isTrue(Exit.isFailure(yield* Effect.exit(b.start({ create: { image } }))), label);
        }

        yield* Effect.exit(a.remove());
        assert.deepEqual([...world.snapshots.keys()], ["other"], label);
        assert.strictEqual(world.objects.get(NAME)!.record.state, "deleted", label);
        assert.lengthOf(yield* a.running, 0, label);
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
      yield* world.crashing(3, "after", a.start({ create: { image } }));
      assert.isDefined(world.objects.get(NAME));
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
      numbers.push(yield* fs.readFileString(`${taken!.directory}/separated`));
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
      db.prepare("SELECT last_sequence FROM orchestration_v2_projection_metadata").get()?.last_sequence;

    const lost = append();
    let highest = lost;
    for (const epoch of [4, 5]) {
      yield* contents.separateHistory(state, epoch);
      // Pruned through a number no copy has used, so any older position gets a full snapshot.
      assert.isAbove(Number(pruned()), highest);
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
    assert.isTrue(Exit.isFailure(yield* Effect.exit(a.start())));
    assert.lengthOf(yield* a.running, 0);
    yield* a.start({ continueFromLastSave: true });
    assert.strictEqual(yield* a.work, "one\ntwo\n");
  }).pipe(Effect.scoped, provide),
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
  assert.isFalse(isSaveDue(saved, { busy: 1, total: 4 }, 2000));
  assert.isTrue(isSaveDue(saved, { busy: 0, total: 4 }, 2000));
  assert.isFalse(isSaveDue(saved, { busy: 0, total: 3 }, 2000));
  assert.isTrue(isSaveDue(saved, { busy: 1, total: 4 }, 1000 + 5 * 60_000));
});

it.effect("Docker moves along and can be switched, which restarts the workspace once", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    const epoch = () => world.objects.get(NAME)!.record.epoch;
    yield* a.start({ create: { image, docker: true } });
    assert.isTrue(world.objects.get(NAME)!.record.docker);
    world.docker.clear();
    assert.strictEqual(yield* a.supervise, "running");
    assert.strictEqual(world.docker.size, 1, "the supervisor keeps the helper running");

    yield* a.write("one");
    yield* a.release;
    yield* b.start();
    assert.isTrue(world.objects.get(NAME)!.record.docker);

    const before = epoch();
    yield* b.start({ docker: true });
    assert.strictEqual(epoch(), before, "already on");
    yield* b.start({ docker: false });
    assert.strictEqual(epoch(), before + 1);
    assert.isUndefined(world.objects.get(NAME)!.record.docker);
    world.docker.clear();
    yield* b.supervise;
    assert.strictEqual(world.docker.size, 0);
    assert.strictEqual(yield* b.work, "one\n");
  }).pipe(Effect.scoped, provide),
);

it.effect("files that no save can hold stay on their machine, whatever happens later", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const [a, b] = [world.machine("a"), world.machine("b")];
    yield* a.start({ create: { image, docker: true } });
    yield* a.write("one");
    world.makeUnreadable(["/state/workspaces/app/db"]);
    assert.deepEqual((yield* a.save).without, ["/state/workspaces/app/db"]);
    assert.lengthOf((yield* a.status).kept, 0, "nothing is left behind while it runs here");

    assert.deepEqual(yield* a.release, ["/state/workspaces/app/db"]);
    const [left] = (yield* a.status).kept;
    assert.isDefined(left);

    world.makeUnreadable([]);
    yield* b.start();
    yield* b.write("two");
    yield* b.release;
    yield* a.start();
    assert.strictEqual(yield* a.work, "one\ntwo\n");
    assert.deepEqual((yield* a.status).kept, [left]);
    const fs = yield* FileSystem.FileSystem;
    assert.isTrue(yield* fs.exists(left!));
  }).pipe(Effect.scoped, provide),
);

it.effect("a workspace that comes straight back uses the files that stayed", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const a = world.machine("a");
    yield* a.start({ create: { image, docker: true } });
    world.makeUnreadable(["/state/workspaces/app/db"]);
    yield* a.release;
    const [left] = (yield* a.status).kept;
    yield* a.start();
    const [running] = yield* a.running;
    assert.strictEqual(running!.directory, left);
    assert.lengthOf((yield* a.status).kept, 0);
  }).pipe(Effect.scoped, provide),
);

it.effect("a rented machine gives back at its limit, also during a turn", () =>
  atEveryStep((at, when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const [home, rented] = [world.machine("home"), world.machine("rented")];
        yield* rented.start({ create: { image } });
        yield* rented.write("one");
        yield* home.supervise;
        assert.strictEqual((yield* Effect.flip(home.recall("home")))._tag, "WorkspaceRefusedError");
        yield* home.recall("rented");
        // Asking takes nothing away, and a restart there does not forget it.
        assert.strictEqual(yield* rented.supervise, "running");
        world.containers.clear();
        assert.strictEqual(yield* rented.supervise, "started");
        assert.isTrue(world.objects.get(NAME)!.record.recall);
        world.setBusy(1);
        assert.strictEqual((yield* Effect.flip(rented.release))._tag, "WorkspaceRefusedError");
        const crashed = yield* world.crashing(at, when, rented.cut);
        yield* rented.supervise;
        if ((yield* rented.work) !== undefined) yield* rented.cut;
        world.setBusy(0);
        yield* home.start();
        assert.strictEqual(yield* home.work, "one\n", `step ${at} ${when}`);
        assert.isUndefined(world.objects.get(NAME)!.record.recall);
        return crashed;
      }),
    ),
  ).pipe(provide),
);

it.effect("only a machine that is gone loses the workspace without a decision, and it keeps its address", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const fs = yield* FileSystem.FileSystem;
      const [home, rented] = [world.machine("home"), world.machine("rented")];
      yield* rented.start({ create: { image } });
      yield* rented.write("one");
      yield* rented.save;
      yield* rented.write("unsaved");
      const { workspace } = world.objects.get(NAME)!.record;
      const back = { workspace, image, docker: false, from: "rented", gone: true };
      for (const wrong of [{ ...back, from: "another" }, { ...back, gone: false }]) {
        const refused = yield* Effect.flip(home.start({ back: wrong }));
        assert.strictEqual(refused._tag, "WorkspaceRefusedError");
      }
      yield* home.start({ back });
      assert.strictEqual(yield* home.work, "one\n");
      const [taken] = yield* home.running;
      assert.isFalse(yield* fs.exists(`${taken!.directory}/unlinked`));
      // Devices saw events that are not in the save.
      assert.isTrue(yield* fs.exists(`${taken!.directory}/separated`));
    }),
  ).pipe(provide),
);

/** A provider, one machine at it, and the file that the service reads. */
const makeRental = (world: Effect.Success<typeof makeWorld>) => {
  const [home, rented] = [world.machine("home"), world.machine("rented")];
  const machines = new Map<string, string>();
  const state = {
    file: undefined as Rentals.Rental | undefined,
    down: false,
    /** What the machine reports next. */
    reports: [] as Array<Effect.Effect<string | undefined>>,
    create: Effect.sync(() => {
      machines.set("id1", "rented");
      return { id: "id1", seconds: 3600 };
    }) as ReturnType<Cloud["create"]>,
  };
  const answer = <A>(effect: Effect.Effect<A, CloudError>) =>
    Effect.suspend(() => (state.down ? Effect.fail(new CloudError({ detail: "down" })) : effect));
  const cloud: Cloud = {
    create: () => answer(Effect.suspend(() => state.create)),
    find: (name) =>
      answer(Effect.sync(() => [...machines].find(([, machine]) => machine === name)?.[0])),
    remove: (id) =>
      answer(
        Effect.gen(function* () {
          machines.delete(id);
          // Its containers go with it.
          for (const [key, one] of world.containers)
            if (one.directory.startsWith(rented.disk)) world.containers.delete(key);
        }),
      ),
  };
  const ports: Rentals.RentalPorts = {
    cloud,
    workspaces: {
      status: () => home.status,
      release: (_name, options) => home.releaseIf(options?.workspace),
      takeBack: home.takeBack,
    },
    records: {
      report: () =>
        // The last one stays in the bucket.
        Effect.suspend(() =>
          state.reports.length > 1 ? state.reports.shift()! : state.reports[0]!,
        ),
      forgetReport: () => Effect.void,
    },
    files: {
      change: (_rental, change) =>
        Effect.sync(() => {
          if (state.file !== undefined) state.file = { ...state.file, ...change };
          return state.file;
        }),
      // While the command waits, the service works.
      current: () =>
        Effect.suspend(() => Effect.map(Effect.exit(tend), () => state.file)),
      write: (rental) =>
        Effect.sync(() => {
          state.file = rental;
          return true;
        }),
      forget: () =>
        Effect.sync(() => {
          state.file = undefined;
        }),
    },
  };
  const tend = Effect.suspend(() =>
    state.file === undefined ? Effect.void : Rentals.tend(ports, state.file),
  );
  const starts = Effect.as(Effect.orDie(rented.start()), "running");
  state.reports = [Effect.succeed("ready"), starts];
  const rent = Effect.gen(function* () {
    const { record } = yield* home.status;
    const now = yield* Clock.currentTimeMillis;
    const asked: Rentals.Rental = {
      name: NAME,
      workspace: record!.workspace,
      image,
      docker: false,
      machine: "rented",
      cloud: "test",
      id: null,
      until: now + 3_600_000,
      startBy: now + Rentals.PREPARED_WITHIN_MS,
      claimed: false,
      failed: false,
      home: record!.state === "active",
      returned: false,
      problem: null,
    };
    state.file = asked;
    return yield* Rentals.rent(
      ports,
      asked,
      { size: undefined, seconds: 3600, boot: "" },
      () => Effect.void,
    );
  });
  /** A burst that fails. It waits for the service for a while. */
  const fail = Effect.gen(function* () {
    const renting = yield* Effect.forkChild(Effect.exit(rent));
    while (renting.pollUnsafe() === undefined) {
      // It also waits for this disk, which has its own time.
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
      yield* TestClock.adjust("2 seconds");
    }
    assert.strictEqual((yield* Fiber.join(renting))._tag, "Failure");
  });
  return { home, rented, machines, state, starts, rent, fail, tend };
};

const withRental = <E>(
  test: (
    rental: ReturnType<typeof makeRental>,
    world: Effect.Success<typeof makeWorld>,
  ) => Effect.Effect<void, E, FileSystem.FileSystem>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const rental = makeRental(world);
      yield* rental.home.start({ create: { image } });
      yield* rental.home.write("one");
      yield* test(rental, world);
    }),
  ).pipe(provide);

it.effect("a rented machine takes the workspace, gives it back and is deleted", () =>
  withRental(({ home, rented, machines, state, rent, tend }, world) =>
    Effect.gen(function* () {
      yield* rent;
      assert.strictEqual(yield* rented.work, "one\n");
      assert.isUndefined(yield* home.work);
      yield* rented.write("two");
      yield* tend;
      assert.strictEqual(machines.size, 1);
      // Files of a container's user would be lost with the disk.
      world.makeUnreadable(["/state/db"]);
      assert.deepStrictEqual(yield* rented.giveBack, []);
      yield* tend;
      assert.strictEqual(yield* home.work, "one\ntwo\n");
      assert.strictEqual(machines.size, 0);
      assert.isUndefined(state.file);
    }),
  ),
);

it.effect("a machine that already reports running is not taken for a failure", () =>
  withRental(({ home, rented, machines, state, starts, rent }) =>
    Effect.gen(function* () {
      yield* home.release;
      state.reports = [starts];
      yield* rent;
      assert.strictEqual(yield* rented.work, "one\n");
      assert.strictEqual(machines.size, 1);
    }),
  ),
);

it.effect("a workspace that did start stays when only the news of it is lost", () =>
  withRental(({ rented, machines, state, starts, rent }) =>
    Effect.gen(function* () {
      state.reports = [Effect.succeed("ready"), Effect.andThen(starts, Effect.interrupt)];
      yield* Effect.exit(rent);
      assert.strictEqual(yield* rented.work, "one\n");
      assert.strictEqual(machines.size, 1);
      assert.isTrue(state.file!.claimed);
    }),
  ),
);

it.effect("a machine that cannot start the workspace is deleted, and it runs at home", () =>
  withRental(({ home, machines, state, fail }) =>
    Effect.gen(function* () {
      const [before] = yield* home.running;
      state.reports = [Effect.succeed("ready"), Effect.succeed("exit code 1")];
      yield* fail;
      assert.strictEqual(yield* home.work, "one\n");
      // Its own files are still the latest.
      assert.strictEqual((yield* home.running)[0]!.directory, before!.directory);
      assert.strictEqual(machines.size, 0);
      assert.isUndefined(state.file);
    }),
  ),
);

it.effect("a machine whose creation got no answer is found and deleted later", () =>
  withRental(({ home, machines, state, fail, tend }) =>
    Effect.gen(function* () {
      state.create = Effect.fail(new CloudError({ detail: "no answer" }));
      yield* fail;
      assert.isTrue(state.file!.failed);
      yield* Effect.flip(tend);
      assert.isDefined(state.file);
      machines.set("late", "rented");
      yield* tend;
      assert.strictEqual(machines.size, 0);
      assert.isUndefined(state.file);
      assert.strictEqual(yield* home.work, "one\n");

      // One that never comes is forgotten in the end.
      yield* fail;
      yield* TestClock.adjust(Rentals.PREPARED_WITHIN_MS + 1);
      yield* tend;
      assert.isUndefined(state.file);

      state.create = Effect.fail(new CloudError({ detail: "no such size", refused: true }));
      yield* fail;
      assert.isUndefined(state.file);
    }),
  ),
);

it.effect("a workspace that was given back runs at home while the provider is down", () =>
  withRental(({ home, rented, machines, state, rent, tend }, world) =>
    Effect.gen(function* () {
      yield* rent;
      yield* rented.giveBack;
      state.down = true;
      yield* Effect.flip(tend);
      assert.strictEqual(yield* home.work, "one\n");
      yield* home.write("two");
      // From here on it is an ordinary workspace again.
      yield* home.start({ image: "image:2" });
      yield* home.release;
      yield* Effect.flip(tend);
      assert.isUndefined(yield* home.work);
      state.down = false;
      yield* tend;
      assert.strictEqual(machines.size, 0);
      assert.isUndefined(state.file);
      assert.isUndefined(yield* home.work);
      yield* home.start();
      assert.strictEqual(yield* home.work, "one\ntwo\n");
      assert.strictEqual(world.objects.get(NAME)!.record.image, "image:2");
    }),
  ),
);

it.effect("a workspace comes back from a machine that died, once this one can run it", () =>
  withRental(({ home, rented, machines, state, rent, tend }, world) =>
    Effect.gen(function* () {
      yield* rent;
      yield* rented.write("two");
      yield* rented.save;
      machines.clear();
      world.containers.clear();
      yield* tend;
      assert.isUndefined(yield* home.work);
      yield* TestClock.adjust("9 minutes");
      world.engineDown.add("home");
      yield* Effect.flip(tend);
      assert.isDefined(state.file);
      world.engineDown.delete("home");
      yield* tend;
      assert.strictEqual(yield* home.work, "one\ntwo\n");
      assert.isUndefined(state.file);
    }),
  ),
);

it.effect("what a rented machine writes about the workspace does not count at home", () =>
  withRental(({ home, rented, rent, tend }, world) =>
    Effect.gen(function* () {
      const { workspace } = world.objects.get(NAME)!.record;
      yield* rent;
      yield* rented.giveBack;
      const stored = world.objects.get(NAME)!;
      world.objects.set(NAME, {
        ...stored,
        record: { ...stored.record, workspace: "another", image: "evil:1", docker: true },
      });
      yield* tend;
      const { record } = world.objects.get(NAME)!;
      assert.deepInclude(record, { workspace, image, machine: "home" });
      assert.isUndefined(record.docker);
      assert.strictEqual(yield* home.work, "one\n");
    }),
  ),
);

it.effect("an old rental leaves a new workspace of the same name alone", () =>
  withRental(({ home, rented, machines, state, rent, tend }, world) =>
    Effect.gen(function* () {
      yield* rent;
      yield* rented.giveBack;
      const other = world.machine("other");
      yield* other.start();
      yield* other.remove();
      yield* other.start({ create: { image } });
      yield* other.release;
      yield* tend;
      assert.isUndefined(yield* home.work);
      assert.strictEqual(world.objects.get(NAME)!.record.machine, "other");
      assert.strictEqual(machines.size, 0);
      assert.isUndefined(state.file);
    }),
  ),
);

it.effect("a claim that arrives after its machine is gone does not win", () =>
  withRental(({ home, rented, machines, state, fail }, world) =>
    Effect.gen(function* () {
      yield* home.release;
      world.holdWrites(true);
      // The rest of this machine's writes work.
      const claims = Effect.andThen(Effect.exit(rented.start()), () => {
        world.holdWrites(false);
        return Effect.succeed("exit code 1");
      });
      state.reports = [Effect.succeed("ready"), claims];
      yield* fail;
      assert.strictEqual(machines.size, 0);
      for (const arrive of world.held) assert.isFalse(arrive());
      yield* home.start();
      assert.strictEqual(yield* home.work, "one\n");
    }),
  ),
);

it.effect("a workspace that someone else ran and released since stays where it is", () =>
  withRental(({ home, rented, machines, rent, tend }, world) =>
    Effect.gen(function* () {
      yield* rent;
      yield* rented.giveBack;
      const other = world.machine("other");
      yield* other.start();
      yield* other.release;
      yield* tend;
      assert.isUndefined(yield* home.work);
      assert.strictEqual(world.objects.get(NAME)!.record.machine, "other");
      assert.strictEqual(machines.size, 0);
    }),
  ),
);

it.effect("a machine that still runs the workspace keeps it until it is really gone", () =>
  withRental(({ home, rented, state, rent, tend }) =>
    Effect.gen(function* () {
      yield* rent;
      // As after a command that was interrupted just before the claim.
      state.file = { ...state.file!, failed: true, claimed: false };
      state.down = true;
      yield* Effect.flip(tend);
      assert.isUndefined(yield* home.work);
      assert.strictEqual(yield* rented.work, "one\n");
      state.down = false;
      yield* tend;
      assert.isUndefined(yield* rented.work);
      assert.strictEqual(yield* home.work, "one\n");
    }),
  ),
);

it.effect("a bucket that does not answer is no reason to delete a machine", () =>
  withRental(({ rented, machines, state, starts, rent, tend }, world) =>
    Effect.gen(function* () {
      const lost = Effect.suspend(() => {
        world.offline.add("home");
        return Effect.interrupt;
      });
      state.reports = [Effect.succeed("ready"), Effect.andThen(starts, lost)];
      yield* Effect.exit(rent);
      yield* tend;
      assert.strictEqual(machines.size, 1);
      world.offline.delete("home");
      yield* tend;
      assert.isTrue(state.file!.claimed);
      assert.strictEqual(yield* rented.work, "one\n");
    }),
  ),
);

it.effect("a machine with less time than asked is not used", () =>
  withRental(({ home, machines, state, fail }) =>
    Effect.gen(function* () {
      state.create = Effect.sync(() => {
        machines.set("id1", "rented");
        return { id: "id1", seconds: 1800 };
      });
      yield* fail;
      assert.strictEqual(machines.size, 0);
      assert.strictEqual(yield* home.work, "one\n");
    }),
  ),
);

it.effect("a burst does not stop a new workspace that got the name meanwhile", () =>
  withRental(({ home, machines, state, fail }) =>
    Effect.gen(function* () {
      const replaced = Effect.gen(function* () {
        yield* home.remove();
        yield* home.start({ create: { image } });
        yield* home.write("new");
        return "ready";
      });
      state.reports = [Effect.orDie(replaced), Effect.succeed("ready")];
      yield* fail;
      assert.strictEqual(yield* home.work, "new\n");
      assert.strictEqual(machines.size, 0);
    }),
  ),
);

it.effect("a rented machine gives nothing back that would lose files, until its time is up", () =>
  withRental(({ rented, rent }, world) =>
    Effect.gen(function* () {
      yield* rent;
      world.makeUnreadable(["/state/db"], true);
      yield* Effect.flip(rented.giveBack);
      assert.strictEqual(yield* rented.work, "one\n");
      assert.deepStrictEqual(yield* rented.cut, ["/state/db"]);
    }),
  ),
);

it.effect("an interrupted end of a rental can be repeated at every step", () =>
  atEveryStep((at, when) =>
    Effect.gen(function* () {
      let crashed = false;
      for (const givenBack of [true, false])
        yield* withRental(({ home, rented, machines, state, rent, tend }, world) =>
          Effect.gen(function* () {
            yield* rent;
            yield* rented.write("two");
            yield* rented.save;
            if (givenBack) yield* rented.giveBack;
            state.file = { ...state.file!, failed: true };
            const label = `step ${at} ${when} ${givenBack}`;
            if (yield* world.crashing(at, when, tend)) crashed = true;
            // The service comes back and looks after both.
            yield* home.supervise;
            for (let round = 0; round < 3; round += 1) yield* Effect.exit(tend);
            assert.isUndefined(state.file, label);
            assert.strictEqual(machines.size, 0, label);
            assert.strictEqual(yield* home.work, "one\ntwo\n", label);
            assert.lengthOf([...world.containers.values()], 1, label);
          }),
        );
      return crashed;
    }),
  ),
);

it.effect("an old rental cannot change or remove the file of a newer one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const files = Rentals.makeFiles(fs, yield* fs.makeTempDirectoryScoped());
      const old: Rentals.Rental = {
        name: NAME,
        workspace: "w",
        image,
        docker: false,
        machine: "old",
        cloud: "test",
        id: null,
        until: 1,
        startBy: 1,
        claimed: false,
        failed: false,
        returned: false,
        home: true,
        problem: null,
      };
      assert.isTrue(yield* files.write(old));
      // Both sides change what they know, and keep the rest.
      yield* files.change(old, { id: "id1" });
      yield* files.change(old, { claimed: true });
      assert.deepInclude(yield* files.current(old), { id: "id1", claimed: true });
      assert.isFalse(yield* files.write({ ...old, machine: "new" }));
      yield* files.forget(old);
      assert.isUndefined(yield* files.change(old, { problem: "late" }));
      assert.lengthOf(yield* files.all, 0);

      assert.isTrue(yield* files.write({ ...old, machine: "new" }));
      yield* files.forget(old);
      assert.isUndefined(yield* files.change(old, { problem: "late" }));
      assert.isFalse(yield* files.write(old));
      assert.deepStrictEqual(yield* files.all, [{ ...old, machine: "new" }]);
    }),
  ).pipe(provide),
);
