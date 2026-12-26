import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { type Budget, costOf, makeBudgets, spentIn, whyNot, whyNotTotal } from "../src/budget.ts";
import { StorageUnavailableError } from "../src/Records.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 10, 12);
const PRICE = 36_000;
const LIMITS = { month: 5_000_000, sizes: ["small", "default"], hours: 2 };
const POLICY = { name: "demo", workspace: "w1", ...LIMITS };
const entry = (machine: string, more: object = {}) => ({
  ...{ machine, name: "demo", workspace: "w1", host: "home", size: "default" },
  ...{ price: PRICE, from: NOW, hours: 2, ...more },
});

/** A bucket with conditional writes. `lose` makes the next ones break off, before or after they count. */
const makeBucket = () => {
  const files = new Map<string, { text: string; version: number }>();
  const bucket = {
    files,
    /** Of the first provider. */
    get text() {
      return files.get("budgets/c")?.text;
    },
    set text(text: string | undefined) {
      if (text !== undefined) files.set("budgets/c", { text, version: (files.get("budgets/c")?.version ?? 0) + 1 });
    },
    lose: [] as Array<"before" | "after" | "down">,
    before: undefined as ((key: string) => void) | undefined,
  };
  const down = () => new StorageUnavailableError({ detail: "no answer", rejected: false });
  const budgets = makeBudgets(
    {
      readShared: (key) =>
        Effect.suspend(() => {
          if (bucket.lose[0] === "down") return Effect.fail(down());
          const file = files.get(key);
          return Effect.succeed(file && { text: file.text, etag: String(file.version) });
        }),
      writeShared: (key, text, etag) =>
        Effect.suspend(() => {
          bucket.before?.(key);
          const lost = bucket.lose[0] === "down" ? "before" : bucket.lose.shift();
          if (lost === "before") return Effect.fail(down());
          const file = files.get(key);
          if (etag !== (file === undefined ? null : String(file.version))) return Effect.succeed(false);
          files.set(key, { text, version: (file?.version ?? 0) + 1 });
          return lost === "after" ? Effect.fail(down()) : Effect.succeed(true);
        }),
    },
    ["c", "d"],
  );
  return Object.assign(bucket, { budgets });
};
/** Time is not real in the tests, so it has to be moved for everything that waits. */
const settled = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.result(effect));
    while (fiber.pollUnsafe() === undefined) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
      yield* TestClock.adjust("1 second");
    }
    return yield* Fiber.join(fiber);
  });

it("costs are rounded up, never down", () => {
  assert.strictEqual(costOf(PRICE, 2 * HOUR), 72_000);
  assert.strictEqual(costOf(PRICE, 1), 600);
  assert.strictEqual(costOf(1, 60_000), 1);
  assert.strictEqual(costOf(PRICE, -5), 0);
});

it("refuses what the owner did not allow", () => {
  const budget: Budget = { policies: [POLICY], rentals: [] };
  const check = (more: object, from: Budget = budget) => whyNot(from, entry("m", more));
  assert.isUndefined(check({}));
  assert.include(check({}, { policies: [], rentals: [] }), "not set a budget");
  // Deleted and made again under the same name.
  assert.include(check({ workspace: "w2" }), "not set a budget for this workspace");
  assert.include(check({ size: "large" }), "only these sizes: small, default");
  for (const hours of [0, -1, 1.5, 3, Number.NaN, Infinity])
    assert.include(check({ hours }), "whole hours", String(hours));
  assert.include(check({ price: 2_500_001 }), "left of the budget for 2026-12");
  assert.isUndefined(check({ price: 2_500_000 }));
});

it("counts a rental that crosses into the next month in both", () => {
  const from = Date.UTC(2026, 11, 31, 23);
  const made = (machine: string, at: number, hours: number, cost: number) => {
    const { hours: _, ...rest } = entry(machine, { from: at });
    return { ...rest, until: at + hours * HOUR, cost, settled: false };
  };
  const crossing = made("m", from, 2, 4_990_000);
  const budget: Budget = { policies: [POLICY], rentals: [crossing] };
  assert.strictEqual(spentIn(budget, "w1", from), 4_990_000);
  assert.strictEqual(spentIn(budget, "w1", from + 5 * HOUR), 4_990_000);
  assert.strictEqual(spentIn(budget, "w1", from - 40 * 24 * HOUR), 0);
  const next = Date.UTC(2027, 0, 5);
  assert.include(whyNot(budget, entry("n", { from: next, hours: 1 })), "2027-01");
  // The other way around: what is left in December does not help when January is full.
  const january = { policies: [POLICY], rentals: [made("j", next, 1, 5_000_000)] };
  assert.include(whyNot(january, entry("n", { from, hours: 2 })), "2027-01");
  // Its hour begins when the provider has made it, which can be a while later.
  const midnight = Date.UTC(2027, 0, 1);
  assert.include(whyNot(january, entry("n", { from: midnight - HOUR - 1000, hours: 1 })), "2027-01");
  assert.isUndefined(whyNot(january, entry("n", { from: midnight - 2 * HOUR, hours: 1 })));
});

it("stops an agent that rents again and again", () => {
  const rentals = Array.from({ length: 10 }, (_, i) => {
    const { hours: _hours, ...rest } = entry(`m${i}`, { from: NOW - HOUR });
    return { ...rest, until: NOW, cost: 1, settled: true };
  });
  assert.include(whyNot({ policies: [POLICY], rentals }, entry("m")), "10 machines");
  assert.isUndefined(whyNot({ policies: [POLICY], rentals: rentals.slice(1) }, entry("m")));
  const later = NOW + 24 * HOUR;
  assert.isUndefined(whyNot({ policies: [POLICY], rentals }, entry("m", { from: later })));
});

it.effect("two machines cannot both spend the last of it", () =>
  Effect.gen(function* () {
    const bucket = makeBucket();
    const { budgets } = bucket;
    yield* budgets.allow("c", NOW, [{ ...POLICY, month: 100_000 }]);
    // Between the look and the write of the first one, the second one is done.
    let raced = false;
    bucket.before = () => {
      if (raced) return;
      raced = true;
      const other = JSON.parse(bucket.text!);
      const { hours: _, ...rest } = entry("other");
      other.rentals.push({ ...rest, until: NOW + 2 * HOUR, cost: 72_000, settled: false });
      bucket.text = JSON.stringify(other);
    };
    const result = yield* settled(budgets.reserve("c", entry("mine")));
    assert.strictEqual(result._tag, "Failure");
    assert.deepStrictEqual((yield* budgets.read("c")).rentals.map(({ machine }) => machine), ["other"]);
  }),
);

it.effect("a write without an answer sets the price aside once", () =>
  Effect.gen(function* () {
    for (const lost of ["before", "after"] as const) {
      const bucket = makeBucket();
      yield* bucket.budgets.allow("c", NOW, [POLICY]);
      bucket.lose = [lost];
      assert.strictEqual((yield* settled(bucket.budgets.reserve("c", entry("m"))))._tag, "Success", lost);
      const { rentals } = yield* bucket.budgets.read("c");
      assert.deepStrictEqual(rentals.map(({ machine, cost }) => [machine, cost]), [["m", 72_000]]);
    }
    // Nobody rents without the bucket.
    const bucket = makeBucket();
    yield* bucket.budgets.allow("c", NOW, [POLICY]);
    bucket.lose = ["down"];
    const result = yield* settled(bucket.budgets.reserve("c", entry("m")));
    assert.isTrue(result._tag === "Failure" && !result.failure.refused);
  }),
);

it.effect("settles once, and keeps the full price when nobody knows", () =>
  Effect.gen(function* () {
    const { budgets } = makeBucket();
    yield* budgets.allow("c", NOW, [POLICY]);
    for (const machine of ["a", "b", "c"]) yield* budgets.reserve("c", entry(machine));
    yield* budgets.settle("c", NOW + HOUR / 2, "a", { cost: 18_000, until: NOW + HOUR / 2 });
    yield* budgets.settle("c", NOW + HOUR, "a", { cost: 99_000, until: NOW + HOUR });
    const { until } = (yield* budgets.read("c")).rentals[1]!;
    // The provider's two hours start a little later.
    assert.strictEqual(until, NOW + 2 * HOUR + HOUR / 4);
    yield* budgets.settle("c", NOW + HOUR, "b", "unknown");
    // It can still be there, also in the next month.
    assert.strictEqual((yield* budgets.read("c")).rentals[1]!.until, until);
    // It was never made.
    yield* budgets.settle("c", NOW + HOUR, "c", "free");
    yield* budgets.settle("c", NOW + HOUR, "never-heard-of", "unknown");
    const budget = yield* budgets.read("c");
    assert.deepStrictEqual(budget.rentals.map(({ machine, cost, settled }) => [machine, cost, settled]), [
      ["a", 18_000, true],
      ["b", 72_000, true],
    ]);
    assert.strictEqual(spentIn(budget, "w1", NOW), 90_000);
    // Ending the permission forgets nothing.
    yield* budgets.forbid("c", NOW, null);
    assert.strictEqual(spentIn(yield* budgets.read("c"), "w1", NOW), 90_000);
  }),
);

it.effect("sets more aside for a machine that lasts longer, never less", () =>
  Effect.gen(function* () {
    const { budgets } = makeBucket();
    yield* budgets.allow("c", NOW, [POLICY]);
    yield* budgets.reserve("c", entry("m1"));
    const now = Effect.map(budgets.read("c"), ({ rentals }) => rentals.map(({ cost, until, settled }) => [cost, until, settled]));
    const before = yield* now;
    yield* budgets.raise("c", NOW, "m1", { cost: PRICE, until: NOW });
    yield* budgets.raise("c", NOW, "other", { cost: 9 * PRICE, until: NOW });
    assert.deepStrictEqual(yield* now, before);
    yield* budgets.raise("c", NOW, "m1", { cost: 9 * PRICE, until: NOW + 9 * HOUR });
    assert.deepStrictEqual(yield* now, [[9 * PRICE, NOW + 9 * HOUR, false]]);
    // What it did cost is final.
    yield* budgets.settle("c", NOW, "m1", { cost: PRICE, until: NOW + HOUR });
    yield* budgets.raise("c", NOW, "m1", { cost: 9 * PRICE, until: NOW + 9 * HOUR });
    assert.deepStrictEqual(yield* now, [[PRICE, NOW + HOUR, true]]);
  }),
);

it.effect("ending what was never allowed writes nothing", () =>
  Effect.gen(function* () {
    const bucket = makeBucket();
    yield* bucket.budgets.forbid("c", NOW, null);
    assert.isUndefined(bucket.text);
  }),
);

it.effect("an unreadable budget is never replaced by an empty one", () =>
  Effect.gen(function* () {
    const bucket = makeBucket();
    bucket.text = '{"policy":{"month":-1}}';
    for (const effect of [bucket.budgets.allow("c", NOW, [POLICY]), bucket.budgets.reserve("c", entry("m"))])
      assert.strictEqual((yield* settled(effect))._tag, "Failure");
    assert.strictEqual(bucket.text, '{"policy":{"month":-1}}');
  }),
);

it.effect("each workspace has its own amount, sizes and number of rentals", () =>
  Effect.gen(function* () {
    const { budgets } = makeBucket();
    const site = { name: "site", workspace: "w2", month: 100_000, sizes: ["small"], hours: 1 };
    yield* budgets.allow("c", NOW, [POLICY, site]);
    const small = { name: "site", workspace: "w2", size: "small", hours: 1 };
    yield* budgets.reserve("c", entry("a", { ...small, price: 90_000 }));
    // One that is almost used up, or has rented often, does not limit the other one.
    const { rentals } = yield* budgets.read("c");
    const many = { policies: [POLICY, site], rentals: Array.from({ length: 10 }, () => rentals[0]!) };
    assert.isUndefined(whyNot(many, entry("b")));
    assert.include(whyNot(many, entry("b", small)), "10 machines");
    assert.include(whyNot(yield* budgets.read("c"), entry("b", small)), "left of the budget");
    assert.include(whyNot(many, entry("b", { ...small, size: "default" })), "only these sizes: small");
    assert.deepStrictEqual([spentIn({ rentals }, "w1", NOW), spentIn({ rentals }, "w2", NOW)], [0, 90_000]);

    // Another amount for one keeps the other one, and so does ending it.
    yield* budgets.allow("c", NOW, [{ ...site, month: 7 }]);
    assert.deepStrictEqual((yield* budgets.read("c")).policies, [POLICY, { ...site, month: 7 }]);
    // The name now belongs to a new workspace.
    yield* budgets.allow("c", NOW, [{ ...site, workspace: "w3" }]);
    assert.deepStrictEqual((yield* budgets.read("c")).policies.map((one) => one.workspace), ["w1", "w3"]);
    yield* budgets.forbid("c", NOW, ["site", "never-heard-of"]);
    assert.deepStrictEqual((yield* budgets.read("c")).policies, [POLICY]);
  }),
);

it.effect("keeps the budget of 0.6.1, unless other workspaces shared it or spent of it", () =>
  Effect.gen(function* () {
    const { hours: _, ...rest } = entry("m");
    const spent = (more: object = {}) => [{ ...rest, until: NOW + HOUR, cost: 9, settled: true, ...more }];
    const demo = { name: "demo", workspace: "w1" };
    for (const [whose, rentals, policies] of [
      [[demo], spent(), [POLICY]],
      // Otherwise, each would get what was meant for all together.
      [[demo, { name: "site", workspace: "w2" }], spent(), []],
      [[demo], [...spent(), ...spent({ workspace: "w2" })], []],
    ] as const) {
      const bucket = makeBucket();
      const old = JSON.stringify({ policy: { ...LIMITS, for: whose }, rentals });
      bucket.text = old;
      assert.deepStrictEqual(yield* bucket.budgets.read("c"), { policies, rentals });
      // The old one also ends for a machine that still has 0.6.1.
      yield* bucket.budgets.forbid("c", NOW, null);
      assert.notInclude(bucket.text, '"policy"');
      bucket.text = old;
      yield* bucket.budgets.allow("c", NOW, [{ name: "new", workspace: "w4", ...LIMITS }]);
      assert.deepStrictEqual((yield* bucket.budgets.read("c")).policies.map(({ name }) => name), [...policies.map(({ name }) => name), "new"]);
      assert.notInclude(bucket.text, '"policy"');
    }
    const none = makeBucket();
    none.text = JSON.stringify({ policy: null, rentals: spent() });
    assert.deepStrictEqual(yield* none.budgets.read("c"), { policies: [], rentals: spent() });
  }),
);

const CAP = { name: "demo", workspace: "w1", month: 100_000 };
const machinesOf = (budgets: ReturnType<typeof makeBucket>["budgets"], cloud: string) =>
  Effect.map(budgets.read(cloud), ({ rentals }) => rentals.map(({ machine }) => machine));

it.effect("the maximum of a workspace counts what it rents at all providers", () =>
  Effect.gen(function* () {
    const { budgets } = makeBucket();
    for (const cloud of ["c", "d"]) yield* budgets.allow(cloud, NOW, [POLICY, { ...POLICY, name: "site", workspace: "w2" }]);
    assert.isUndefined(yield* budgets.total("w1"));
    // What was rented before there was a maximum counts too.
    yield* budgets.reserve("c", entry("a"));
    yield* budgets.cap([CAP]);
    const total = (yield* budgets.total("w1"))!;
    assert.deepStrictEqual([total.month, total.at(NOW)], [100_000, 72_000]);
    assert.isUndefined(whyNotTotal(total, entry("b", { hours: 0.5 })));
    assert.include(whyNotTotal(total, entry("b")), "maximum of this workspace for 2026-12, for all providers together");
    assert.isUndefined(whyNotTotal(undefined, entry("b")));
    // At the other provider, there would be enough.
    const no = yield* settled(budgets.reserve("d", entry("b")));
    assert.isTrue(no._tag === "Failure" && no.failure.refused && no.failure.message.includes("for all providers together"));
    yield* budgets.settle("d", NOW, "b", "free");
    // It names the month that is full.
    const night = Date.UTC(2026, 11, 31, 23, 30);
    yield* budgets.reserve("c", entry("jan", { from: Date.UTC(2027, 0, 1, 1), approved: true, hours: 2, price: 45_000 }));
    const full = yield* settled(budgets.reserve("d", entry("late", { from: night, hours: 1, price: 20_000 })));
    assert.isTrue(full._tag === "Failure" && full.failure.message.includes("for 2027-01"), JSON.stringify(full));
    yield* budgets.settle("d", NOW, "late", "free");
    yield* budgets.settle("c", NOW, "jan", "free");
    // Another workspace is not limited by it, and the user can go over it.
    assert.strictEqual((yield* settled(budgets.reserve("d", entry("s", { workspace: "w2" }))))._tag, "Success");
    assert.strictEqual((yield* settled(budgets.reserve("d", entry("ok", { approved: true }))))._tag, "Success");
    assert.strictEqual((yield* budgets.total("w1"))!.at(NOW), 144_000);
    assert.notInclude(JSON.stringify(yield* budgets.read("d")), "approved");
    // It ends only for those that are named.
    yield* budgets.cap([{ ...CAP, name: "site", workspace: "w2" }, { ...CAP, month: 7 }]);
    assert.deepStrictEqual((yield* budgets.caps).map(({ name, month }) => [name, month]), [["site", 100_000], ["demo", 7]]);
    yield* budgets.uncap(["demo", "never-heard-of"]);
    assert.isUndefined(yield* budgets.total("w1"));
    yield* budgets.uncap(null);
    assert.deepStrictEqual(yield* budgets.caps, []);
  }),
);

it.effect("two machines that rent at two providers at once never go over the maximum together", () =>
  Effect.gen(function* () {
    // The other one does all of its work just before or just after each write of this one.
    for (const first of [true, false]) {
      const bucket = makeBucket();
      const { budgets } = bucket;
      for (const cloud of ["c", "d"]) yield* budgets.allow(cloud, NOW, [POLICY]);
      yield* budgets.cap([CAP]);
      const outcomes: string[] = [];
      const rent = (cloud: string, machine: string) =>
        Effect.gen(function* () {
          const { _tag } = yield* Effect.result(budgets.reserve(cloud, entry(machine)));
          outcomes.push(_tag);
          // What `rent` in src/Rentals.ts does then.
          if (_tag === "Failure") yield* budgets.settle(cloud, NOW, machine, "free");
        });
      const both = first
        ? Effect.all([rent("c", "one"), rent("d", "two")], { concurrency: "unbounded" })
        : Effect.andThen(rent("c", "one"), rent("d", "two"));
      yield* settled(both);
      const rented = [...(yield* machinesOf(budgets, "c")), ...(yield* machinesOf(budgets, "d"))];
      assert.isAtMost(rented.length, 1);
      assert.strictEqual(outcomes.filter((one) => one === "Success").length, rented.length);
      assert.isAtMost((yield* budgets.total("w1"))!.at(NOW), CAP.month);
    }
  }),
);

it.effect("two that both wrote before either adds up see each other, and nobody goes over the maximum", () =>
  Effect.gen(function* () {
    const bucket = makeBucket();
    const { budgets } = bucket;
    for (const cloud of ["c", "d"]) yield* budgets.allow(cloud, NOW, [POLICY]);
    yield* budgets.cap([CAP]);
    // Just after the first one wrote, the other one does too.
    let wrote = false;
    bucket.before = (key) => {
      if (key !== "budgets/c" || wrote) return;
      wrote = true;
      const { hours: _, ...rest } = entry("two");
      const { text, version } = bucket.files.get("budgets/d")!;
      const other = JSON.parse(text);
      other.rentals.push({ ...rest, until: NOW + 2 * HOUR, cost: 72_000, settled: false });
      bucket.files.set("budgets/d", { text: JSON.stringify(other), version: version + 1 });
    };
    const one = yield* settled(budgets.reserve("c", entry("one")));
    assert.isTrue(wrote && one._tag === "Failure" && one.failure.refused);
    // The other one adds up later, and sees the first one for as long as that is not taken back.
    assert.include(whyNotTotal((yield* budgets.total("w1"))!, entry("two"), true), "for all providers together");
  }),
);

it("the user can approve money, and not what the owner did not allow", () => {
  const budget = { policies: [{ ...POLICY, month: 1 }], rentals: [] };
  const wish = { ...entry("m"), approved: true };
  assert.include(whyNot(budget, entry("m")), "left of the budget");
  assert.isUndefined(whyNot(budget, wish));
  assert.include(whyNot(budget, { ...wish, size: "huge" }), "only these sizes");
  assert.include(whyNot(budget, { ...wish, hours: 3 }), "1 to 2 whole hours");
  assert.include(whyNot(budget, { ...wish, workspace: "w9" }), "not set a budget");
});
