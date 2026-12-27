import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { type Checked, makeChecking } from "../src/checking.ts";
import { CHECK_PARTS } from "../src/Saves.ts";

/** Two workspaces, and what the service does with them. */
const makeWorld = () => {
  const world = {
    /** What is wrong with the saves of `one`, and in which part of the data. */
    damage: null as { part: number; what: string } | null,
    fails: false,
    is: "here" as "here" | "elsewhere" | "later",
    done: [] as string[],
    files: new Map<string, Checked>(),
    problems: new Map<string, string | null>(),
  };
  const restart = () =>
    makeChecking({
      names: Effect.succeed(["one", "two"]),
      last: (name) => Effect.sync(() => world.files.get(name)),
      keep: (name, checked) => Effect.sync(() => void (checked === undefined ? world.files.delete(name) : world.files.set(name, checked))),
      check: (name, part) =>
        Effect.suspend((): ReturnType<Parameters<typeof makeChecking>[0]["check"]> => {
          if (world.is !== "here") return Effect.succeed(world.is);
          world.done.push(`${name} ${part}`);
          if (world.fails && name === "one") return Effect.fail({ message: "The connection was lost." });
          return Effect.succeed({ damage: name === "one" && world.damage?.part === part ? world.damage.what : null });
        }),
      report: (name, problem) => Effect.sync(() => void world.problems.set(name, problem)),
    });
  let round = restart();
  const look = Effect.gen(function* () {
    world.done = [];
    yield* round;
    return world.done;
  });
  return { world, look, restart: () => void (round = restart()) };
};

it.effect("checks each workspace once a week, also after a restart, and reads all data in half a year", () =>
  Effect.gen(function* () {
    const { world, look, restart } = makeWorld();
    const parts = new Set<string>();
    for (let week = 0; week < CHECK_PARTS; week += 1) {
      const done = yield* look;
      assert.deepStrictEqual(done, [`one ${week}`, `two ${week}`]);
      parts.add(done[0]!);
      restart();
      yield* TestClock.adjust("6 days");
      assert.deepStrictEqual(yield* look, []);
      yield* TestClock.adjust("1 day");
    }
    assert.strictEqual(parts.size, CHECK_PARTS);
    assert.deepStrictEqual(yield* look, ["one 0", "two 0"]);
    assert.isNull(world.problems.get("one"));
  }),
);

it.effect("damage stays in sight until the same part is fine again", () =>
  Effect.gen(function* () {
    const { world, look, restart } = makeWorld();
    world.damage = { part: 0, what: "saves-1: pack 12: does not exist" };
    yield* look;
    assert.match(world.problems.get("one")!, /damaged.*guide\.md#damaged-saves\. The damage is in saves-1: pack 12: does not exist$/u);
    assert.isNull(world.problems.get("two"));
    // Another part would be fine.
    yield* TestClock.adjust("8 days");
    assert.deepStrictEqual(yield* look, ["one 0", "two 1"]);
    assert.deepStrictEqual(yield* look, []);
    // The owner made new saves, and restarted the service.
    world.damage = null;
    restart();
    assert.deepStrictEqual(yield* look, ["one 0"]);
    assert.isNull(world.problems.get("one"));
    assert.deepStrictEqual(yield* look, ["one 1"]);
    assert.deepStrictEqual(yield* look, []);
  }),
);

it.effect("tries again after an hour if a check did not finish, and says so meanwhile", () =>
  Effect.gen(function* () {
    const { world, look } = makeWorld();
    world.fails = true;
    assert.deepStrictEqual(yield* look, ["one 0", "two 0"]);
    assert.include(world.problems.get("one"), "did not finish, and this tries again every hour. The connection was lost.");
    world.fails = false;
    assert.deepStrictEqual(yield* look, []);
    yield* TestClock.adjust("1 hour");
    assert.deepStrictEqual(yield* look, ["one 0"]);
    assert.isNull(world.problems.get("one"));
  }),
);

it.effect("waits for a quiet moment, and forgets a workspace that went elsewhere", () =>
  Effect.gen(function* () {
    const { world, look } = makeWorld();
    world.is = "later";
    yield* look;
    world.is = "here";
    assert.deepStrictEqual(yield* look, ["one 0", "two 0"]);
    world.files.set("one", { week: 0, problem: "damaged" });
    world.is = "elsewhere";
    yield* look;
    assert.isFalse(world.files.has("one"));
    assert.isNull(world.problems.get("one"));
  }),
);
