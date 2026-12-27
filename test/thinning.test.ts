import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { type Keep, KEEP, makePolicy, makeThinning } from "../src/thinning.ts";

/** Two workspaces, and what the service does with them. */
const makeWorld = () => {
  const world = {
    policy: KEEP as Keep | null,
    fails: false,
    busy: false,
    mine: true,
    /** While it deletes old saves of this one, the owner decides to keep all. */
    stopsAt: "",
    /** Each time that old saves were deleted: of which workspace, and by which choice. */
    done: [] as Array<string>,
    problems: new Map<string, string | null>(),
  };
  const round = makeThinning({
    policy: Effect.suspend(() => Effect.succeed(world.policy)),
    names: Effect.succeed(["one", "two"]),
    thin: (name, keep) =>
      Effect.suspend(() => {
        if (world.stopsAt === name) world.policy = null;
        if (world.fails && name === "one") return Effect.fail({ message: "The bucket is locked." });
        if (!world.mine) return Effect.succeed(null);
        world.done.push(`${name} ${keep.days}`);
        return Effect.succeed(1);
      }),
    alone: (_name, work) => (world.busy ? Effect.succeed(false) : Effect.as(work, true)),
    report: (name, problem) => Effect.sync(() => void world.problems.set(name, problem)),
  });
  /** What it does in this round. */
  const look = Effect.gen(function* () {
    world.done = [];
    yield* round;
    return world.done;
  });
  return { world, look };
};

it.effect("does what the owner chose every day, in each workspace, and at once after another choice", () =>
  Effect.gen(function* () {
    const { world, look } = makeWorld();
    assert.deepStrictEqual(yield* look, ["one 2", "two 2"]);
    yield* TestClock.adjust("23 hours");
    assert.deepStrictEqual(yield* look, []);
    yield* TestClock.adjust("1 hour");
    assert.deepStrictEqual(yield* look, ["one 2", "two 2"]);
    world.policy = { ...KEEP, days: 5 };
    assert.deepStrictEqual(yield* look, ["one 5", "two 5"]);
    world.policy = null;
    yield* TestClock.adjust("2 days");
    assert.deepStrictEqual(yield* look, []);
  }),
);

it.effect("stops when the owner wants to keep all, also halfway", () =>
  Effect.gen(function* () {
    const { world, look } = makeWorld();
    world.stopsAt = "one";
    assert.deepStrictEqual(yield* look, ["one 2"]);
  }),
);

it.effect("tries again until it worked, and says so meanwhile", () =>
  Effect.gen(function* () {
    const { world, look } = makeWorld();
    world.fails = true;
    // The trouble of one does not hold up the other.
    assert.deepStrictEqual(yield* look, ["two 2"]);
    assert.include(world.problems.get("one"), "The bucket is locked.");
    assert.isNull(world.problems.get("two"));
    world.fails = false;
    yield* TestClock.adjust("59 minutes");
    assert.deepStrictEqual(yield* look, []);
    yield* TestClock.adjust("1 minute");
    assert.deepStrictEqual(yield* look, ["one 2"]);
    assert.isNull(world.problems.get("one"));
  }),
);

it.effect("does not count a day on which it could not begin", () =>
  Effect.gen(function* () {
    const { world, look } = makeWorld();
    world.busy = true;
    assert.deepStrictEqual(yield* look, []);
    world.busy = false;
    world.mine = false;
    assert.deepStrictEqual(yield* look, []);
    world.mine = true;
    assert.deepStrictEqual(yield* look, ["one 2", "two 2"]);
  }),
);

it.effect("the choice is in the bucket, for all machines", () =>
  Effect.gen(function* () {
    let stored: { text: string; etag: string } | undefined;
    const machine = () =>
      makePolicy({
        readShared: () => Effect.sync(() => stored),
        writeShared: (_key, text, etag) =>
          Effect.sync(() => {
            if ((stored?.etag ?? null) !== etag) return false;
            stored = { text, etag: `${Math.random()}` };
            return true;
          }),
      });
    assert.isNull(yield* machine().read);
    // A new setup begins with one. It never replaces a choice, also not to keep all.
    yield* machine().begin;
    assert.deepStrictEqual(yield* machine().read, { days: 2, daily: 30, monthly: 12 });
    yield* machine().write(null);
    yield* machine().begin;
    assert.isNull(yield* machine().read);
    yield* machine().write(KEEP);
    assert.deepStrictEqual(yield* machine().read, KEEP);
    yield* machine().write(null);
    assert.isNull(yield* machine().read);
    // Nobody deletes anything because of a choice that cannot be read.
    stored = { text: "{}", etag: "x" };
    assert.include((yield* Effect.flip(machine().read)).message, "unreadable");
  }),
);
