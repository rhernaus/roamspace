import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import { BudgetError } from "../src/budget.ts";
import { type Cloud, CloudError } from "../src/clouds.ts";
import type { WorkspaceStatus } from "../src/Host.ts";
import { makeAsks } from "../src/asks.ts";
import * as Rentals from "../src/Rentals.ts";

const HOUR = 3_600_000;
const READY = "ready ssh-ed25519 AAAA";

/** A provider, a workspace that runs here, and the file that the command and the service share. */
const makeWorld = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const machines = new Map<string, string>();
  const world = {
    machines,
    down: false,
    record: { state: "active", workspace: "w1", machine: "home" } as Record<string, string> | undefined,
    report: Effect.succeed(READY) as Effect.Effect<string | undefined>,
    answers: true,
    allows: Effect.succeed(true) as Effect.Effect<boolean, BudgetError>,
    create: Effect.sync(() => {
      machines.set("id1", "rented");
      return { id: "id1", seconds: 3600 };
    }) as ReturnType<Cloud["create"]>,
  };
  yield* fs.makeDirectory(`${root}/one/cache`, { recursive: true });
  const answer = <A>(effect: Effect.Effect<A, CloudError>) =>
    Effect.suspend(() => (world.down ? Effect.fail(new CloudError({ detail: "down" })) : effect));
  const files = Rentals.makeFiles(fs, `${root}/rentals`);
  const asks = makeAsks(`${root}/asks`);
  yield* asks.prepare("demo");
  const { in: into, out } = asks.folders("demo");
  const door = Rentals.makeDoor(fs, asks.folders);
  const ports: Rentals.RentalPorts = {
    // See test/agents.test.ts for what agents rent.
    budget: { reserve: () => Effect.void, raise: () => Effect.void, settle: () => Effect.void, allows: () => Effect.suspend(() => world.allows) },
    ready: Rentals.reported(
      { report: () => Effect.suspend(() => world.report) },
      { address: () => answer(Effect.succeed({ host: "h", port: 22, user: "u" })) },
    ),
    forgetReport: () => Effect.void,
    cloud: {
      find: (name) => answer(Effect.sync(() => [...machines].find(([, one]) => one === name)?.[0])),
      remove: (id) => answer(Effect.sync(() => void machines.delete(id))),
    },
    workspaces: {
      status: () =>
        Effect.sync(
          () =>
            ({
              record: world.record,
              owned: world.record?.machine === "home",
            }) as unknown as WorkspaceStatus,
        ),
    },
    files: {
      ...files,
      // While the command waits, the service works.
      current: (rental) => Effect.andThen(Effect.exit(tend), files.current(rental)),
    },
    door,
    answers: () => Effect.sync(() => world.answers),
  };
  const asked = Effect.map(
    Clock.currentTimeMillis,
    (now): Rentals.Rental => ({
      name: "demo",
      workspace: "w1",
      machine: "rented",
      label: "large",
      cloud: "test",
      id: null,
      until: now + HOUR,
      startBy: now + Rentals.PREPARED_WITHIN_MS,
      idleMs: HOUR / 2,
      access: null,
      ending: false,
      stop: false,
      seenAt: now,
      problem: null,
    }),
  );
  const file = Effect.map(files.all, ([one]) => one);
  const tend = Effect.flatMap(file, (rental) =>
    rental === undefined ? Effect.void : Rentals.tend(ports, rental),
  );
  const rent = Effect.gen(function* () {
    const rental = yield* asked;
    yield* files.write(rental);
    const request = { seconds: 3600, create: answer(Effect.suspend(() => world.create)) };
    const renting = yield* Effect.forkChild(
      Effect.exit(Rentals.rent(ports, rental, request, "KEY", () => Effect.void)),
    );
    while (renting.pollUnsafe() === undefined) {
      // It also waits for this disk, which has its own time.
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
      yield* TestClock.adjust("2 seconds");
    }
    return (yield* Fiber.join(renting))._tag;
  });
  /** What `away` would do: here or there. */
  const goesThere = () => Effect.orDie(fs.exists(`${out}/rented/rented/ssh_config`));
  /** The clock of the files is the real one, so a use is a time that the test sets. */
  const use = Effect.gen(function* () {
    const now = new Date(yield* Clock.currentTimeMillis);
    yield* Effect.orDie(fs.makeDirectory(`${into}/used`, { recursive: true }));
    yield* Effect.orDie(fs.writeFileString(`${into}/used/rented`, ""));
    for (const file of [`${into}/used/rented`, `${out}/rented/rented/known_hosts`])
      yield* Effect.orDie(fs.utimes(file, now, now));
  });
  return Object.assign(world, { folder: `${root}/rentals`, into, out, ports, files, door, file, tend, rent, goesThere, use });
});

type World = Effect.Success<typeof makeWorld>;
const withWorld = <E>(test: (world: World) => Effect.Effect<void, E, FileSystem.FileSystem>) =>
  Effect.scoped(Effect.flatMap(makeWorld, test)).pipe(Effect.provide(NodeServices.layer));

it.effect("a rented machine takes commands as long as someone uses it", () =>
  withWorld(({ machines, file, tend, rent, goesThere, use }) =>
    Effect.gen(function* () {
      assert.strictEqual(yield* rent, "Success");
      assert.isTrue(yield* goesThere());
      for (let round = 0; round < 2; round += 1) {
        yield* use;
        yield* TestClock.adjust("25 minutes");
        yield* tend;
        assert.isTrue(yield* goesThere());
        assert.strictEqual(machines.size, 1);
        assert.isNull((yield* file)!.problem);
      }
    }),
  ),
);

it.effect("a wrong time on a file of the workspace does not keep a machine", () =>
  withWorld(({ machines, files, file, tend, rent, use, into }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const later = new Date("2099-01-01");
      yield* rent;
      yield* use;
      yield* fs.utimes(`${into}/used/rented`, later, later);
      yield* TestClock.adjust("20 minutes");
      yield* tend;
      assert.strictEqual(machines.size, 1);
      yield* files.change((yield* file)!, { stop: true });
      yield* tend;
      assert.strictEqual(machines.size, 0);
      // The next one starts with the same file.
      yield* rent;
      yield* use;
      yield* fs.utimes(`${into}/used/rented`, later, later);
      yield* TestClock.adjust("31 minutes");
      yield* tend;
      assert.strictEqual(machines.size, 0);
    }),
  ),
);

it.effect("a machine that is gone is noticed, also after the clock was set back", () =>
  withWorld(({ machines, file, tend, rent, use }) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("2 hours");
      yield* rent;
      yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 90 * 60_000);
      yield* use;
      machines.clear();
      yield* tend;
      assert.isUndefined(yield* file);
    }),
  ),
);

it.effect("an idle machine is deleted", () =>
  withWorld(({ machines, file, tend, rent, goesThere, use }) =>
    Effect.gen(function* () {
      yield* rent;
      yield* use;
      yield* TestClock.adjust("31 minutes");
      yield* tend;
      assert.strictEqual(machines.size, 0);
      assert.isFalse(yield* goesThere());
      assert.isUndefined(yield* file);
    }),
  ),
);

it.effect("at the owner's word and near the end, new commands stay here and old ones may finish", () =>
  withWorld(({ machines, files, file, tend, rent, goesThere, use }) =>
    Effect.gen(function* () {
      yield* rent;
      yield* files.change((yield* file)!, { stop: true });
      yield* use;
      yield* tend;
      assert.isFalse(yield* goesThere());
      assert.strictEqual(machines.size, 1);
      yield* TestClock.adjust("2 minutes");
      yield* tend;
      assert.strictEqual(machines.size, 0);
      assert.isUndefined(yield* file);

      const start = yield* Clock.currentTimeMillis;
      yield* rent;
      for (let now = yield* Clock.currentTimeMillis; now < start + HOUR - 100_000; now += 20 * 60_000) {
        yield* use;
        yield* TestClock.setTime(Math.min(now + 20 * 60_000, start + HOUR - 100_000));
      }
      yield* use;
      yield* tend;
      assert.isFalse(yield* goesThere());
      assert.strictEqual(machines.size, 1);
      // Whatever still runs.
      yield* TestClock.setTime(start + HOUR + 1);
      yield* use;
      yield* tend;
      assert.strictEqual(machines.size, 0);
    }),
  ),
);

it.effect("commands run here again when the machine or the workspace is gone", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const { machines, file, tend, rent, goesThere, use } = world;
      yield* rent;
      machines.clear();
      yield* use;
      yield* TestClock.adjust("2 minutes");
      yield* tend;
      assert.isFalse(yield* goesThere());
      assert.isUndefined(yield* file);

      for (const record of [
        { state: "active", workspace: "w1", machine: "elsewhere" },
        { state: "saved", workspace: "w1", machine: "home" },
        { state: "active", workspace: "another", machine: "home" },
      ]) {
        world.record = { state: "active", workspace: "w1", machine: "home" };
        yield* rent;
        assert.strictEqual(machines.size, 1);
        world.record = record;
        yield* tend;
        assert.strictEqual(machines.size, 0, JSON.stringify(record));
      }
      // Work here goes on without the bucket, so it goes on there too.
      world.record = { state: "active", workspace: "w1", machine: "home" };
      yield* rent;
      world.record = undefined;
      yield* tend;
      assert.isTrue(yield* goesThere());
    }),
  ),
);

it.effect("the service writes only where the workspace cannot, whatever that puts in its own folder", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { into, out, rent, tend, goesThere, use } = world;
      yield* fs.writeFileString(`${into}/../mine`, "mine");
      for (const file of ["used", "ssh_config", "doors"]) yield* fs.symlink("../mine", `${into}/${file}`);
      yield* rent;
      yield* tend;
      assert.isTrue(yield* goesThere());
      assert.strictEqual(yield* fs.readFileString(`${into}/../mine`), "mine");
      assert.deepStrictEqual((yield* fs.readDirectory(into)).sort(), ["doors", "ssh_config", "used"]);
      // Only this user may read the key.
      assert.strictEqual((yield* fs.stat(`${out}/rented/rented/id`)).mode & 0o077, 0);

      // Closed by accident, or after a restore: the next look opens it again.
      assert.strictEqual(yield* fs.readFileString(`${out}/rented/rented/label`), "large");
      yield* world.door.clear((yield* world.file)!);
      // Until 0.7.1, there was one door. An `away` from then must not try that anymore.
      yield* fs.makeDirectory(`${out}/door`);
      yield* fs.writeFileString(`${out}/door/ssh_config`, "old");
      yield* fs.remove(`${into}/used`);
      yield* tend;
      yield* use;
      assert.isTrue(yield* goesThere());
      assert.isFalse(yield* fs.exists(`${out}/door`));

      // Until 0.18.1, a rented machine was beside the owner's own, and an `away` from then would go there by itself.
      const old = `${out}/doors/rented`;
      yield* fs.makeDirectory(old, { recursive: true });
      for (const file of ["ssh_config", "id"]) yield* fs.writeFileString(`${old}/${file}`, "old");
      yield* tend;
      assert.isTrue(yield* goesThere());
      assert.isFalse(yield* fs.exists(`${old}/ssh_config`));
      // For the commands that run there now.
      assert.isTrue(yield* fs.exists(`${old}/id`));
      yield* world.door.clear((yield* world.file)!);
      assert.isFalse(yield* fs.exists(old));
      const own = { name: "demo", machine: "mine", cloud: "own" };
      yield* world.door.open(own, "big", { address: { host: "h", port: 22, user: "u" }, key: "k", hostKey: "ssh-ed25519 A", own: "big" });
      assert.isTrue(yield* fs.exists(`${out}/doors/mine/ssh_config`));
    }),
  ),
);

it.effect("a rental from before an update closes its old door whatever the bucket says, and keeps the commands there", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { out, machines, files, door, file, rent, tend, use, goesThere } = world;
      const old = `${out}/doors/rented`;
      yield* rent;
      yield* use;
      yield* fs.makeDirectory(`${out}/doors`, { recursive: true });
      yield* fs.rename(`${out}/rented/rented`, old);
      const rental = (yield* file)!;
      assert.isTrue(yield* door.isOpen(rental));
      const { record } = world;
      world.record = undefined;
      yield* tend;
      assert.isFalse(yield* fs.exists(`${old}/ssh_config`));
      assert.isTrue(yield* fs.exists(`${old}/id`));
      assert.isFalse(yield* door.isOpen(rental));

      // For one that an agent rented, it reads the budget. That can take a while, and the door is closed by then.
      yield* fs.writeFileString(`${old}/ssh_config`, "old");
      yield* files.change(rental, { agent: { size: "small", price: 1, from: yield* Clock.currentTimeMillis } });
      let wasOpen: boolean | undefined;
      world.allows = Effect.gen(function* () {
        wasOpen = yield* Effect.orDie(fs.exists(`${old}/ssh_config`));
        return true;
      });
      yield* tend;
      assert.isFalse(wasOpen);

      // It stops already at the first look after the update, while a command runs.
      world.record = record;
      yield* fs.writeFileString(`${old}/ssh_config`, "old");
      yield* files.change(rental, { stop: true });
      yield* tend;
      assert.strictEqual(machines.size, 1);
      assert.isFalse(yield* goesThere());
      assert.isFalse(yield* fs.exists(`${old}/ssh_config`));
      yield* TestClock.adjust("2 minutes");
      yield* tend;
      assert.strictEqual(machines.size, 0);
      assert.isFalse(yield* fs.exists(old));
    }),
  ),
);

it.effect("what an agent rented ends if nobody can read the budget, but not while the bucket is silent", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      yield* world.rent;
      yield* world.files.change((yield* world.file)!, { agent: { size: "small", price: 1, from: yield* Clock.currentTimeMillis } });
      for (const [refused, left] of [[false, 1], [true, 0]] as const) {
        world.allows = Effect.fail(new BudgetError({ detail: "x", refused }));
        yield* world.use;
        yield* world.tend;
        assert.strictEqual(world.machines.size, left, String(refused));
      }
    }),
  ),
);

it.effect("a machine that does not get ready is deleted", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const { machines, file, rent, goesThere } = world;
      world.report = Effect.succeed("exit code 1");
      assert.strictEqual(yield* rent, "Failure");
      assert.strictEqual(machines.size, 0);
      assert.isUndefined(yield* file);

      world.report = Effect.succeed(READY);
      world.answers = false;
      assert.strictEqual(yield* rent, "Failure");
      assert.strictEqual(machines.size, 0);

      world.answers = true;
      world.create = Effect.sync(() => {
        machines.set("id1", "rented");
        return { id: "id1", seconds: 1800 };
      });
      assert.strictEqual(yield* rent, "Failure");
      assert.strictEqual(machines.size, 0);
      assert.isFalse(yield* goesThere());
    }),
  ),
);

it.effect("a machine whose creation got no answer is found and deleted later", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const { machines, file, tend, rent } = world;
      world.create = Effect.fail(new CloudError({ detail: "no answer" }));
      yield* rent;
      assert.isTrue((yield* file)!.ending);
      yield* Effect.flip(tend);
      machines.set("late", "rented");
      yield* tend;
      assert.strictEqual(machines.size, 0);
      assert.isUndefined(yield* file);

      // One that never comes is forgotten in the end.
      yield* rent;
      yield* TestClock.adjust(Rentals.PREPARED_WITHIN_MS + 1);
      yield* tend;
      assert.isUndefined(yield* file);

      world.create = Effect.fail(new CloudError({ detail: "no such size", refused: true }));
      yield* rent;
      assert.isUndefined(yield* file);
    }),
  ),
);

it.effect("a machine that could not be deleted takes no commands again", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const { machines, tend, rent, goesThere, use } = world;
      yield* rent;
      yield* use;
      yield* TestClock.adjust("31 minutes");
      world.down = true;
      yield* Effect.flip(tend);
      assert.isFalse(yield* goesThere());
      world.down = false;
      yield* tend;
      assert.isFalse(yield* goesThere());
      assert.strictEqual(machines.size, 0);
    }),
  ),
);

it.effect("a workspace that changed while the machine got ready does not get it", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const { machines, files, file, rent, goesThere } = world;
      world.report = Effect.sync(() => {
        world.record = { state: "active", workspace: "another", machine: "home" };
        return READY;
      });
      assert.strictEqual(yield* rent, "Failure");
      assert.isFalse(yield* goesThere());
      assert.strictEqual(machines.size, 0);

      // Nor does one whose owner changed their mind.
      world.record = { state: "active", workspace: "w1", machine: "home" };
      let looks = 0;
      world.report = Effect.gen(function* () {
        looks += 1;
        if (looks === 1) yield* Effect.orDie(files.change((yield* file)!, { stop: true }));
        return undefined;
      });
      assert.strictEqual(yield* rent, "Failure");
      assert.isBelow(looks, 5);
      assert.strictEqual(machines.size, 0);
    }),
  ),
);

it.effect("stopping waits until new commands stay here", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const { ports, files, file, tend, rent, goesThere, use } = world;
      yield* rent;
      yield* use;
      const stop = Effect.gen(function* () {
        const stopping = yield* Effect.forkChild(Rentals.stop(ports, (yield* file)!));
        return Effect.gen(function* () {
          while (stopping.pollUnsafe() === undefined) {
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
            yield* TestClock.adjust("2 seconds");
          }
          return yield* Fiber.join(stopping);
        });
      });
      // Without a service, nothing happens.
      assert.isFalse(yield* yield* stop);
      assert.isTrue(yield* goesThere());
      yield* use;
      yield* files.change((yield* file)!, { stop: false });
      const stopping = yield* stop;
      while (!(yield* file)!.stop) yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
      yield* tend;
      assert.isTrue(yield* stopping);
      assert.isFalse(yield* goesThere());
    }),
  ),
);

it.effect("a look that began before the owner stopped it does not open the door", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const { ports, files, door, file, rent, goesThere } = world;
      yield* rent;
      const seen = (yield* file)!;
      yield* door.close(seen);
      yield* files.change(seen, { stop: true });
      yield* Rentals.tend(ports, seen);
      assert.isFalse(yield* goesThere());

      // Nor does one without an answer from the bucket, in a folder that it does not know.
      yield* files.change(seen, { stop: false });
      world.record = undefined;
      yield* Rentals.tend(ports, seen);
      assert.isFalse(yield* goesThere());
    }),
  ),
);

it.effect("while the provider is down, commands run here and the deletion is repeated", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const { machines, files, file, tend, rent, goesThere } = world;
      yield* rent;
      yield* files.change((yield* file)!, { ending: true });
      world.down = true;
      yield* Effect.flip(tend);
      assert.isFalse(yield* goesThere());
      assert.isDefined(yield* file);
      world.down = false;
      yield* tend;
      assert.strictEqual(machines.size, 0);
      assert.isUndefined(yield* file);
    }),
  ),
);

it.effect("a machine is deleted by its ID, also while the provider cannot say what there is", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const { machines, files, file, ports, rent } = world;
      yield* rent;
      yield* files.change((yield* file)!, { ending: true });
      const blind = { ...ports, cloud: { ...ports.cloud, find: () => Effect.fail(new CloudError({ detail: "down" })) } };
      yield* Effect.flip(Rentals.tend(blind, (yield* file)!));
      assert.strictEqual(machines.size, 0);
      // Until the provider says that it is gone.
      assert.isDefined(yield* file);
      yield* world.tend;
      assert.isUndefined(yield* file);
    }),
  ),
);

it.effect("a problem that is over is not shown anymore", () =>
  withWorld(({ files, file, tend, rent, use }) =>
    Effect.gen(function* () {
      yield* rent;
      yield* files.change((yield* file)!, { problem: "down" });
      yield* use;
      yield* TestClock.adjust("2 minutes");
      yield* tend;
      assert.isNull((yield* file)!.problem);
    }),
  ),
);

it.effect("a command that died while renting leaves nothing behind", () =>
  withWorld(({ machines, files, file, tend }) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      machines.set("id1", "rented");
      yield* files.write({
        name: "demo",
        workspace: "w1",
        machine: "rented",
        cloud: "test",
        id: "id1",
        until: now + HOUR,
        startBy: now + Rentals.PREPARED_WITHIN_MS,
        idleMs: HOUR,
        access: null,
        ending: false,
        stop: false,
        seenAt: now,
        problem: null,
      });
      yield* tend;
      assert.strictEqual(machines.size, 1);
      yield* TestClock.adjust(Rentals.PREPARED_WITHIN_MS + 3 * 60_000);
      yield* tend;
      assert.strictEqual(machines.size, 0);
      assert.isUndefined(yield* file);
    }),
  ),
);

it.effect("machines that are added at the same time get different names", () =>
  withWorld(({ files, rent, file, folder }) =>
    Effect.gen(function* () {
      yield* rent;
      const { label: _, ...known } = (yield* file)!;
      const add = (machine: string, cloud: string, size: string) => files.add({ ...known, machine, cloud, size }, cloud === "c");
      const added = yield* Effect.all(
        [add("a", "c", "small"), add("b", "c", "small"), add("c", "c", "small"), add("d", "own", "big"), add("e", "own", "big")],
        { concurrency: 5 },
      );
      assert.deepStrictEqual(added.slice(0, 3).map((one) => one?.label).sort(), ["rented-small", "rented-small-2", "rented-small-3"]);
      // If one of that size is enough, it stays with what is there, whoever got that.
      assert.isUndefined(yield* files.add({ ...known, machine: "f", cloud: "c", size: "small" }, false));
      assert.isUndefined(yield* files.add({ ...known, machine: "g", cloud: "own", size: "rented-small" }, false));
      // The owner has only one with that name.
      assert.strictEqual(added.slice(3).filter((one) => one?.label === "big").length, 1);
      assert.strictEqual((yield* files.all).length, 5);
      const fs = yield* FileSystem.FileSystem;
      assert.isTrue((yield* fs.readDirectory(folder)).every((one) => one.endsWith(".json")));
    }),
  ),
);

it.effect("each rental has its own file, also one from before 0.8.0", () =>
  withWorld(({ files, rent, file, folder }) =>
    Effect.gen(function* () {
      yield* rent;
      const old = (yield* file)!;
      // Both sides change what they know, and keep the rest.
      yield* files.change(old, { problem: "p" });
      assert.deepInclude(yield* file, { problem: "p", id: "id1" });
      const newer = { ...old, machine: "newer" };
      yield* files.write(newer);
      yield* files.forget(old);
      assert.isUndefined(yield* files.change(old, { problem: "late" }));
      assert.deepStrictEqual(yield* files.all, [newer]);

      // Then the file had the name of the workspace, and the rental no label.
      const fs = yield* FileSystem.FileSystem;
      const { label: _, ...before } = newer;
      yield* fs.remove(`${folder}/newer.json`);
      yield* fs.writeFileString(`${folder}/demo.json`, JSON.stringify(before));
      assert.deepStrictEqual(yield* files.all, [before]);
      assert.strictEqual(Rentals.labelOf(before), "rented-machine");
      yield* files.forget(before);
      assert.deepStrictEqual(yield* files.all, []);
    }),
  ),
);
