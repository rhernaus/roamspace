import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { makeApprovals } from "../src/approvals.ts";
import { type AgentPorts, answerAsk, endUnready, forbid, FREE, makeBudgetPort, money } from "../src/agents.ts";
import type { Answer, Ask } from "../src/asks.ts";
import { type Budget, makeBudgets, spentIn, whyNot } from "../src/budget.ts";
import { CloudError, type Offers } from "../src/clouds.ts";
import type { WorkspaceStatus } from "../src/Host.ts";
import { StorageUnavailableError } from "../src/Records.ts";
import type { Said } from "../src/t3.ts";
import { isSame, type Rental, type RentalPorts, rent, reported, stop, tend } from "../src/Rentals.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 11, 10, 12);
const PRICE = 36_000;
const OFFERS: Offers = {
  currency: "$",
  left: "5 hours are left",
  offers: [
    { size: "small", cpus: 2, memoryGb: 4, price: PRICE / 2, unavailable: null },
    { size: "default", cpus: 4, memoryGb: 8, price: PRICE, unavailable: null },
    { size: "large", cpus: 8, memoryGb: 16, price: 2 * PRICE, unavailable: "needs another plan" },
    { size: "odd", cpus: 1, memoryGb: 1, price: null, unavailable: null },
  ],
};
const offline = new StorageUnavailableError({ detail: "no answer", rejected: false });
const RENT: Ask = { at: 0, ask: "rent", size: "default", hours: 1 };

/**
 * A provider, a bucket and this machine's files, which outlive the service. `start` starts one. It
 * dies at its call number `crashAt`: just before it, or when it has had its effect.
 */
const makeWorld = (crashAt = 0, after = false) => {
  const world = {
    now: START,
    calls: 0,
    machines: [] as Array<{ id: string; name: string; from: number; until: number; to: number | null }>,
    budget: {
      policies: [{ name: "demo", workspace: "w1", month: 5_000_000, sizes: ["small", "default", "large", "odd"], hours: 2 }],
      rentals: [],
    } as Budget,
    /** Of the provider "d", which is only there in some tests. */
    second: { policies: [], rentals: [] } as Budget,
    clouds: ["c"],
    /** What each provider offers, if it is not `offers`. */
    others: {} as Record<string, Offers | undefined>,
    caps: [] as Array<{ name: string; workspace: string; month: number }>,
    chat: [] as Said[],
    etag: 1,
    files: new Map<string, Rental>(),
    doors: new Map<string, { usedAt: number }>(),
    /** For tests with one machine. */
    get file(): Rental | undefined {
      return [...this.files.values()].at(-1);
    },
    set file(rental: Rental | undefined) {
      this.files.clear();
      if (rental !== undefined) this.files.set(rental.machine, rental);
    },
    get door(): { usedAt: number } | null {
      return [...this.doors.values()].at(-1) ?? null;
    },
    record: { state: "active", workspace: "w1", machine: "home" } as Record<string, string> | undefined,
    owned: true,
    own: [] as Offers["offers"],
    /** What the service wanted to get, and where. */
    wanted: [] as string[],
    answers: [] as Answer[],
    offers: OFFERS,
    seconds: undefined as number | undefined,
    create: undefined as Effect.Effect<never, CloudError> | undefined,
    providerDown: false,
    /** Whether the provider's next list fails, and nothing else. */
    isBlindOnce: false,
    bucketDown: false,
    report: "ready ssh-ed25519 AAAA" as string | undefined,
    slow: undefined as Duration.Input | undefined,
    slowCreate: undefined as Duration.Input | undefined,
    slowFiles: undefined as Duration.Input | undefined,
    /** Called when the budget is written. */
    onBudget: () => {},
    /** Why a rented machine could not report. */
    silence: null as string | null,
    /** What `burst` checks before the rental has a file. */
    slowStart: undefined as Duration.Input | undefined,
    /** Called when the provider has made a machine, and when a rental gets its file. */
    onMade: () => {},
    onFile: () => {},
  };
  const start = () => {
    const service = { dead: false };
    const approvals = makeApprovals();
    const call = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.suspend(() => {
        if (service.dead) return Effect.never;
        world.calls += 1;
        if (world.calls !== crashAt) return effect;
        service.dead = true;
        return after ? Effect.andThen(effect, Effect.never) : Effect.never;
      });
    const provider = <A>(effect: Effect.Effect<A, CloudError>) =>
      call(Effect.suspend(() => (world.providerDown ? Effect.fail(new CloudError({ detail: "down" })) : effect)));
    const alive = (now: number) => world.machines.filter((one) => one.to === null && now < one.until);
    const mine = ({ machine }: Rental) => world.files.get(machine);
    const store = (rental: Rental) => (world.files.set(rental.machine, rental), rental);
    const budgets = makeBudgets(
      {
        readShared: (key) =>
          call(
            Effect.suspend(() => {
              if (world.bucketDown) return Effect.fail(offline);
              const stored = key === "budgets/c" ? world.budget : key === "budgets/d" ? world.second : { caps: world.caps };
              return Effect.succeed({ text: JSON.stringify(stored), etag: String(world.etag) });
            }),
          ),
        writeShared: (key, text, etag) =>
          call(
            Effect.sync(() => {
              if (etag !== String(world.etag)) return false;
              if (key === "budgets/c") world.budget = JSON.parse(text);
              else world.second = JSON.parse(text);
              world.onBudget();
              world.etag += 1;
              return true;
            }),
          ),
      },
      ["c", "d"],
    );
    const workspaces = {
      status: () =>
        call(
          Effect.sync(
            () => ({ record: world.record, owned: world.owned, directory: "/d" }) as unknown as WorkspaceStatus,
          ),
        ),
    };
    const offers = Effect.suspend(() =>
          Effect.andThen(world.slow ? Effect.sleep(world.slow) : Effect.void, provider(Effect.sync(() => world.offers))),
        );
    const create = (name: string, seconds: number) =>
          provider(
            Effect.flatMap(Effect.andThen(Effect.sleep(world.slowCreate ?? 0), Clock.currentTimeMillis), (now) => {
              if (world.create) return world.create;
              const id = `id${world.machines.length}`;
              const lasts = world.seconds ?? seconds;
              world.machines.push({ id, name, from: now, until: now + lasts * 1000, to: null });
              world.onMade();
              return Effect.succeed({ id, seconds: lasts });
            }),
          );
    const ports: RentalPorts = {
      workspaces,
      ready: reported(
        { report: () => call(Effect.sync(() => world.report)) },
        { address: () => provider(Effect.succeed({ host: "h", port: 22, user: "u" })) },
      ),
      forgetReport: () => Effect.void,
      answers: () => call(Effect.succeed(true)),
      cloud: {
        find: (name) =>
          provider(
            Effect.flatMap(Clock.currentTimeMillis, (now) => {
              if (!world.isBlindOnce) return Effect.succeed(alive(now).find((one) => one.name === name)?.id);
              world.isBlindOnce = false;
              return Effect.fail(new CloudError({ detail: "no list now" }));
            }),
          ),
        remove: (id) =>
          provider(
            Effect.map(Clock.currentTimeMillis, (now) => {
              const found = world.machines.find((one) => one.id === id);
              if (found) found.to ??= Math.min(now, found.until);
            }),
          ),
      },
      files: {
        write: (rental) => call(Effect.sync(() => void store(rental))),
        change: (rental, change) =>
          call(Effect.sync(() => (mine(rental) ? store({ ...mine(rental)!, ...change }) : undefined))),
        current: (rental) => call(Effect.sync(() => mine(rental))),
        unlessEnded: (rental, use) =>
          Effect.suspend(() => (mine(rental) && !mine(rental)!.stop && !mine(rental)!.ending ? use : Effect.void)),
        forget: ({ machine }) => call(Effect.sync(() => void world.files.delete(machine))),
      },
      door: {
        open: ({ machine }) =>
          call(Effect.map(Clock.currentTimeMillis, (now) => void (world.doors.has(machine) || world.doors.set(machine, { usedAt: now })))),
        close: ({ machine }) => call(Effect.sync(() => void world.doors.delete(machine))),
        clear: ({ machine }) => call(Effect.sync(() => void world.doors.delete(machine))),
        isOpen: ({ machine }) => call(Effect.sync(() => world.doors.has(machine))),
        usedAt: ({ machine }) => Effect.sync(() => world.doors.get(machine)?.usedAt),
      },
      budget: makeBudgetPort(budgets, "home"),
    };
    /** For the owner's own machines there is no budget. */
    const portsOf = (cloud: string) => (cloud === "own" ? { ...ports, budget: FREE } : ports);
    const all = call(
      Effect.suspend(() => {
        // What it finds is from when it began to look.
        const found = [...world.files.values()];
        return Effect.as(Effect.sleep(world.slowFiles ?? 0), found);
      }),
    );
    const agentPorts: AgentPorts = {
      machine: "home",
      workspaces,
      relay: () => Effect.succeed(undefined),
      rentals: all,
      getting: new Set(),
      stops: new Map(),
      clouds: Effect.sync(() => world.clouds),
      offers: (cloud) => (cloud === "c" ? offers : call(Effect.suspend(() => (world.others[cloud] ? Effect.succeed(world.others[cloud]) : Effect.fail(new CloudError({ detail: "down" })))))),
      approvals,
      chat: () => Effect.sync(() => world.chat),
      own: Effect.sync(() => world.own),
      budgets,
      cannotReport: Effect.sync(() => world.silence),
      stop: (rental) => stop(ports, rental),
      isOpen: ({ machine }) => Effect.sync(() => world.doors.has(machine)),
      // What `burst` in src/Machine.ts does.
      burst: ({ name, cloud, size, hours, idleMinutes, agent, another, onFile, tell }) =>
        Effect.gen(function* () {
          world.wanted.push(`${agent.size} from ${cloud}`);
          if (world.slowStart) yield* Effect.sleep(world.slowStart);
          const now = yield* Clock.currentTimeMillis;
          world.onFile();
          const others = [...world.files.values()];
          if (!another && others.some((one) => isSame(one, size, cloud === "own") && !one.ending && !one.stop))
            return yield* new CloudError({ detail: "taken" });
          const taken = others.map((one) => one.label!);
          const base = cloud === "own" ? size : `rented-${size}`;
          const label = [base, `${base}-2`, `${base}-3`].find((one) => !taken.includes(one))!;
          const rental: Rental = {
            ...{ name, label, size, workspace: "w1", cloud, machine: `m${world.calls}`, id: null, access: null },
            ...{ until: now + hours * HOUR, startBy: now + 30 * MINUTE, idleMs: idleMinutes * MINUTE },
            ...{ ending: false, stop: false, seenAt: now, problem: null, agent: { ...agent, from: now } },
          };
          yield* ports.files.write(rental);
          if (!onFile()) {
            yield* ports.files.forget(rental);
            return yield* new CloudError({ detail: "It was ended before it was there." });
          }
          return yield* rent(portsOf(cloud), rental, { seconds: hours * 3600, create: create(rental.machine, hours * 3600) }, "KEY", tell);
        }),
    };
    const hear = (heard: Answer[]) => (answer: Answer) =>
      Effect.sync(() => {
        // Whoever hears this puts the next command there.
        if (answer.state === "ready") assert.isNotNull(world.door);
        heard.push(answer);
      });
    return Object.assign(service, {
      /** What the service does first. */
      begin: endUnready({ ...ports.files, all }),
      forbid: (cloud: string, names: string[] | null = null) => forbid(budgets, { ...ports.files, all }, cloud, names),
      look: Effect.suspend(() => Effect.forEach([...world.files.values()], (one) => Effect.ignore(tend(portsOf(one.cloud), one)))),
      ask: (ask: Ask | null) =>
        answerAsk(agentPorts, "demo", ask, hear(world.answers)),
      askFor: (ask: Ask, heard: Answer[]) =>
        answerAsk(agentPorts, "demo", ask, hear(heard)),
    });
  };
  return Object.assign(world, { start });
};
type World = ReturnType<typeof makeWorld>;
type Service = ReturnType<World["start"]>;

const pause = Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
/** Runs a service with a look every 10 seconds, and starts a new one half a minute after a crash. */
const pass = Effect.fnUntraced(function* (world: World, service: Service, ms: number, used = false) {
  let current = service;
  for (let done = 0; done < ms; done += 10_000) {
    if (current.dead) {
      yield* TestClock.adjust("30 seconds");
      current = world.start();
      yield* Effect.forkDetach(current.begin);
    }
    yield* Effect.forkDetach(current.look);
    for (let i = 0; i < 5; i += 1) {
      yield* TestClock.adjust("2 seconds");
      yield* pause;
    }
    if (used) for (const door of world.doors.values()) door.usedAt = yield* Clock.currentTimeMillis;
  }
  return current;
});
const last = (world: World) => world.answers.at(-1)!;

it.effect("an agent hears that data can cost extra, where that is not in the price", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    world.offers = { ...world.offers, withoutTraffic: true };
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, MINUTE, true);
    assert.include(last(world).text, "$0.036 at most, and data that it sends out can cost extra.");
  }),
);

it.effect("an agent rents, uses and ends a machine, and pays for the time", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, MINUTE, true);
    assert.deepStrictEqual(world.answers.map(({ state }) => state), ["working", "working", "ready"]);
    assert.include(last(world).text, "$0.036 at most");
    assert.isNotNull(world.door);
    assert.strictEqual(world.budget.rentals[0]!.cost, PRICE);

    // The machine is for the whole workspace, so asking again rents no second one.
    yield* service.ask(RENT);
    assert.strictEqual(last(world).state, "ready");
    assert.include(last(world).text, "This workspace has rented-default already. It can be used until 13:00 UTC at the latest. It costs money.");
    assert.strictEqual(world.machines.length, 1);

    yield* pass(world, service, 20 * MINUTE, true);
    yield* Effect.forkDetach(service.ask({ at: 0, ask: "stop" }));
    yield* pass(world, service, 4 * MINUTE);
    assert.strictEqual(last(world).state, "done");
    assert.isNotNull(world.machines[0]!.to);
    assert.isUndefined(world.file);
    const [entry] = world.budget.rentals;
    const minutes = (world.machines[0]!.to! - world.machines[0]!.from) / MINUTE;
    assert.isTrue(entry!.settled);
    assert.isAtLeast(entry!.cost, (PRICE * minutes) / 60);
    assert.isBelow(entry!.cost, (PRICE * (minutes + 2)) / 60);
  }),
);

it.effect("whenever the service crashes, no machine is left and none is forgotten in the budget", () =>
  Effect.gen(function* () {
    let steps = 0;
    for (const after of [false, true])
      for (let crashAt = 1; ; crashAt += 1) {
        const label = `${after ? "after" : "before"} call ${crashAt}`;
        const world = makeWorld(crashAt, after);
        world.caps = [{ name: "demo", workspace: "w1", month: 5_000_000 }];
        const began = yield* Clock.currentTimeMillis;
        let service = world.start();
        yield* Effect.forkDetach(service.ask(RENT));
        service = yield* pass(world, service, 2 * MINUTE, true);
        yield* Effect.forkDetach(service.ask({ at: 0, ask: "stop" }));
        // At most the time that a machine may take to show up, and some more.
        for (let i = 0; i < 45 && (i < 3 || world.file !== undefined); i += 1)
          service = yield* pass(world, service, MINUTE);
        if (world.calls < crashAt) break;
        steps += 1;
        assert.isUndefined(world.file, label);
        assert.isNull(world.door, label);
        assert.isAtMost(world.machines.length, 1, label);
        assert.isAtMost(world.budget.rentals.length, 1, label);
        assert.isTrue(world.budget.rentals.every(({ settled }) => settled), label);
        const [machine] = world.machines;
        if (machine === undefined) continue;
        assert.isNotNull(machine.to, label);
        const [entry] = world.budget.rentals;
        assert.isDefined(entry, label);
        assert.isTrue(entry!.settled, label);
        assert.isAtLeast(entry!.from, began, label);
        assert.isAtLeast(entry!.cost, (PRICE * (machine.to! - machine.from)) / HOUR, label);
        assert.isAtMost(entry!.cost, PRICE, label);
      }
    // Both ways, at least 30 steps each.
    assert.isAbove(steps, 60);
  }),
  120_000,
);

it.effect("nothing is rented without a budget, for another workspace or above the limits", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    const refused = Effect.fnUntraced(function* (ask: Partial<Ask>, text: string) {
      yield* service.ask({ ...RENT, ...ask });
      assert.strictEqual(last(world).state, "refused", text);
      assert.include(last(world).text, text);
    });
    yield* refused({ size: "large" }, "needs another plan");
    yield* refused({ size: "odd" }, "known price");
    yield* refused({ size: "huge" }, "no size huge");
    yield* refused({ hours: 3 }, "whole hours");
    const { policies } = world.budget;
    world.budget = { policies: [{ ...policies[0]!, month: PRICE - 1 }], rentals: [] };
    yield* refused({}, "left of the budget");
    world.budget = { policies: [{ ...policies[0]!, workspace: "old" }], rentals: [] };
    yield* refused({}, "has not allowed");
    world.budget = { policies: [], rentals: [] };
    yield* refused({}, "has not allowed");
    world.budget = { policies, rentals: [] };
    world.owned = false;
    yield* refused({}, "not active here");
    world.owned = true;
    world.record = undefined;
    yield* refused({}, "storage does not answer");
    world.record = { state: "active", workspace: "w1", machine: "home" };
    world.providerDown = true;
    yield* refused({}, "c cannot be used now: down.");
    assert.deepStrictEqual([world.machines.length, world.budget.rentals.length, world.file], [0, 0, undefined]);
  }),
);

it.effect("a machine that lasts longer than asked is ended, and a refused one costs nothing", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    for (const seconds of [24 * 3600, 1800, 0]) {
      const world = makeWorld();
      world.seconds = seconds;
      const service = world.start();
      yield* Effect.forkDetach(service.ask(RENT));
      yield* pass(world, service, 5 * MINUTE);
      assert.strictEqual(last(world).state, "failed", String(seconds));
      assert.isTrue(world.machines.every(({ to, until, from }) => to !== null || until === from));
      assert.isUndefined(world.file);
      assert.isAtMost(world.budget.rentals[0]!.cost, PRICE / 6);
    }
    const world = makeWorld();
    world.create = Effect.fail(new CloudError({ detail: "no", refused: true }));
    const service = world.start();
    yield* service.ask(RENT);
    assert.strictEqual(last(world).state, "failed");
    assert.deepStrictEqual([world.file, world.budget.rentals.length], [undefined, 0]);
    // Without an answer it can still have been made, so the price stays.
    world.create = Effect.fail(new CloudError({ detail: "?" }));
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, 40 * MINUTE);
    assert.isUndefined(world.file);
    assert.deepStrictEqual(world.budget.rentals.map(({ cost, settled }) => [cost, settled]), [[PRICE, true]]);
  }),
);

it.effect("a machine that lasts longer and cannot be deleted is paid for as long as it was there", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    world.seconds = 24 * 3600;
    world.onMade = () => {
      world.providerDown = true;
    };
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    // The one who asked hears it after a while.
    yield* pass(world, service, 5 * MINUTE);
    assert.include(last(world).text, "being deleted");
    // Until it is gone, no other machine of the owner counts on that money.
    const other = { workspace: "w1", size: "default", price: PRICE, from: START, hours: 1 };
    const tight = { ...world.budget, policies: [{ ...world.budget.policies[0]!, month: 24 * PRICE }] };
    assert.include(whyNot(tight, other), "left of the budget");
    yield* pass(world, service, 3 * HOUR);
    world.providerDown = false;
    yield* pass(world, service, 5 * MINUTE);
    const [machine] = world.machines;
    assert.isNotNull(machine!.to);
    assert.isAtLeast(world.budget.rentals[0]!.cost, (PRICE * (machine!.to! - machine!.from)) / HOUR);
  }),
);

it.effect("a machine that ended while nobody looked costs no more when the provider fails once", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, 30 * MINUTE, true);
    // Home was off for hours, and the first look afterwards gets no answer.
    yield* TestClock.setTime(START + 10 * HOUR);
    world.isBlindOnce = true;
    yield* pass(world, service, 2 * MINUTE);
    assert.isFalse(world.isBlindOnce);
    assert.isTrue(world.budget.rentals[0]!.settled);
    assert.isAtMost(world.budget.rentals[0]!.cost, PRICE);
  }),
);

it.effect("a clock that is set back does not give money back", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, 30 * MINUTE, true);
    yield* TestClock.setTime(START + 2 * MINUTE);
    yield* Effect.forkDetach(service.ask({ at: 0, ask: "stop" }));
    world.door!.usedAt = START - HOUR;
    yield* pass(world, service, 3 * MINUTE);
    assert.isAtLeast(world.budget.rentals[0]!.cost, (PRICE * 28) / 60);
    assert.isTrue(world.budget.rentals[0]!.settled);
  }),
);

it.effect("whenever the clock is set back, the price is not too low", () =>
  Effect.gen(function* () {
    // Before it is ready, and while it runs on for longer than was seen before.
    for (const [ready, before, back, later] of [[false, 20, 1, 1], [true, 10, 1, 12]] as const) {
      yield* TestClock.setTime(START);
      const world = makeWorld();
      if (!ready) world.report = undefined;
      const service = world.start();
      yield* Effect.forkDetach(service.ask(RENT));
      yield* pass(world, service, before * MINUTE, true);
      yield* TestClock.setTime(START + back * MINUTE);
      yield* pass(world, service, later * MINUTE, true);
      yield* service.forbid("c");
      yield* pass(world, service, MINUTE);
      const [entry] = world.budget.rentals;
      assert.isTrue(entry!.settled);
      assert.isAtLeast(entry!.cost, (PRICE * (before + later)) / 60, String(ready));
      assert.isAtMost(entry!.cost, PRICE);
    }
  }),
);

it.effect("a machine that ends just after midnight also counts in the new month", () =>
  Effect.gen(function* () {
    const midnight = Date.UTC(2027, 0, 1);
    yield* TestClock.setTime(midnight - HOUR - 10_000);
    const world = makeWorld();
    // The provider's hour starts when it has made the machine.
    world.slowCreate = "1 minute";
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, 50 * MINUTE, true);
    world.providerDown = true;
    yield* pass(world, service, 20 * MINUTE, true);
    assert.strictEqual(world.machines[0]!.until, midnight + 50_000);
    world.providerDown = false;
    yield* pass(world, service, MINUTE);
    assert.isTrue(world.budget.rentals[0]!.settled);
    for (const at of [midnight - 1, midnight]) assert.strictEqual(spentIn(world.budget, "w1", at), PRICE);
  }),
);

it.effect("whenever the service crashes, a machine that lasts longer than asked is paid for", () =>
  Effect.gen(function* () {
    for (const after of [false, true])
      for (let crashAt = 1; crashAt < 40; crashAt += 1) {
        const world = makeWorld(crashAt, after);
        world.seconds = 24 * 3600;
        world.onMade = () => {
          world.providerDown = true;
        };
        let service = world.start();
        yield* Effect.forkDetach(service.ask(RENT));
        service = yield* pass(world, service, 5 * MINUTE);
        yield* TestClock.adjust("3 hours");
        world.providerDown = false;
        yield* pass(world, service, 5 * MINUTE);
        const [machine] = world.machines;
        if (machine === undefined) continue;
        const label = `${after ? "after" : "before"} call ${crashAt}`;
        assert.isNotNull(machine.to, label);
        assert.isAtLeast(world.budget.rentals[0]!.cost, (PRICE * (machine.to! - machine.from)) / HOUR, label);
      }
  }),
  120_000,
);

it.effect("tells about a machine from the moment that it is decided", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    world.slowStart = "45 seconds";
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, 20_000);
    assert.isUndefined(world.file);
    const heard: Answer[] = [];
    yield* service.askFor({ at: 0, ask: "status" }, heard);
    assert.deepStrictEqual(heard[0]!.status!.used, [{ label: "rented-default", isOwn: false, text: "is getting ready." }]);
    yield* pass(world, service, MINUTE, true);
    assert.strictEqual(last(world).state, "ready");
    // Nobody looks after it now, so the door stays open.
    yield* Effect.forkDetach(service.askFor({ at: 0, ask: "stop" }, heard));
    for (let i = 0; i < 20; i += 1) {
      yield* TestClock.adjust("2 seconds");
      yield* pause;
    }
    assert.include(heard.at(-1)!.text, "can still go there");
  }),
);

it.effect("ending the permission also stops a machine that is still getting ready", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    world.report = undefined;
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, MINUTE);
    world.budget = { ...world.budget, policies: [] };
    yield* pass(world, service, MINUTE);
    assert.isNotNull(world.machines[0]!.to);
    world.report = "ready ssh-ed25519 AAAA";
    yield* pass(world, service, MINUTE);
    assert.isNull(world.door);
    assert.strictEqual(last(world).state, "failed");
  }),
);

it.effect("when others were faster and the budget is gone, nothing stays behind", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    world.onFile = () => {
      world.budget = { ...world.budget, policies: [{ ...world.budget.policies[0]!, month: 1 }] };
    };
    yield* world.start().ask(RENT);
    assert.strictEqual(last(world).state, "refused");
    assert.include(last(world).text, "left of the budget");
    assert.deepStrictEqual([world.file, world.machines.length, world.budget.rentals.length], [undefined, 0, 0]);
  }),
);

it.effect("a refused machine is free, also when the bucket is down at that moment", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    world.create = Effect.suspend(() => {
      world.bucketDown = true;
      return Effect.fail(new CloudError({ detail: "no", refused: true }));
    });
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, MINUTE);
    assert.strictEqual(world.budget.rentals.length, 1);
    world.bucketDown = false;
    yield* pass(world, service, MINUTE);
    assert.deepStrictEqual([world.budget.rentals.length, world.file], [0, undefined]);
  }),
);

it.effect("answers at once, and says that it is over only when it is", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    // The provider thinks about it for longer than anyone waits for an answer.
    const { offers } = world;
    world.slow = "25 seconds";
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, 10_000);
    assert.deepStrictEqual(world.answers, [{ state: "working" }]);
    world.slow = undefined;
    world.offers = offers;
    yield* pass(world, service, 2 * MINUTE, true);
    assert.strictEqual(last(world).state, "ready");
    yield* Effect.forkDetach(service.ask({ at: 0, ask: "stop" }));
    while (last(world).state !== "done") {
      assert.isNotNull(world.door);
      yield* pass(world, service, 10_000, true);
    }
    assert.isNull(world.door);
  }),
);

it.effect("says when nothing fits in the budget anymore", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    world.budget = { ...world.budget, policies: [{ ...world.budget.policies[0]!, month: PRICE - 1 }] };
    yield* world.start().ask({ at: 0, ask: "status" });
    const reasons = Object.fromEntries(last(world).status!.providers[0]!.offers.map((one) => [one.size, one.unavailable]));
    assert.isNull(reasons.small);
    assert.include(reasons.default, "over the budget, so the user has to approve it");
    // They cannot do anything about this one.
    assert.include(reasons.large, "needs another plan");
    assert.include(reasons.odd, "nobody knows");
  }),
);

it.effect("what the machine printed at its start stays with the owner", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    world.report = "exit code 1 https://secret.example/?X-Amz-Signature=abc";
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, 3 * MINUTE);
    assert.strictEqual(last(world).state, "failed");
    assert.notInclude(JSON.stringify(world.answers), "secret");
    assert.isNotNull(world.machines[0]!.to);
  }),
);

it.effect("ending the permission deletes the machine, also while a command runs", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, MINUTE, true);
    // On another machine of the owner, so this one has to find out.
    world.budget = { ...world.budget, policies: [] };
    yield* pass(world, service, 2 * MINUTE, true);
    assert.isNotNull(world.machines[0]!.to);
    assert.isNull(world.door);
    assert.isTrue(world.budget.rentals[0]!.settled);
  }),
);

it.effect("the owner's emergency stop does not wait for a command, nor for the bucket", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, MINUTE, true);
    // Without the bucket, work there goes on.
    world.bucketDown = true;
    yield* pass(world, service, 2 * MINUTE, true);
    assert.isNull(world.machines[0]!.to);
    assert.isNotNull(world.door);
    assert.strictEqual((yield* Effect.exit(service.forbid("another")))._tag, "Failure");
    // That is for another provider, and this one for another workspace.
    assert.strictEqual((yield* Effect.exit(service.forbid("c", ["site"])))._tag, "Failure");
    assert.isFalse(world.file!.ending);
    // The owner hears that agents may still rent, but what is there ends.
    const told = yield* Effect.flip(service.forbid("c"));
    assert.include(told.message, "may still rent");
    yield* pass(world, service, 20_000, true);
    assert.isNotNull(world.machines[0]!.to);
    // Its file stays until the books are right. The machine is gone, so waiting costs nothing.
    yield* pass(world, service, 40 * MINUTE);
    assert.isDefined(world.file);
    world.bucketDown = false;
    yield* pass(world, service, 20_000);
    assert.deepStrictEqual([world.file, world.budget.rentals[0]!.settled], [undefined, true]);
    assert.isAtMost(world.budget.rentals[0]!.cost, PRICE / 10);
  }),
);

it.effect("agents that ask at the same time share one machine, and all hear the truth", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    world.slow = "3 seconds";
    world.report = undefined;
    const service = world.start();
    const heard = [[], [], []] as Answer[][];
    for (const one of heard) yield* Effect.forkDetach(service.askFor(RENT, one));
    yield* pass(world, service, MINUTE);
    world.report = "ready ssh-ed25519 AAAA";
    yield* pass(world, service, 30_000, true);
    assert.strictEqual(world.machines.length, 1);
    assert.deepStrictEqual(heard.map((one) => one.at(-1)!.state), ["ready", "ready", "ready"]);
    // Whoever asks later than anyone waits gets no machine.
    const late = makeWorld();
    late.slow = "65 seconds";
    const slow = late.start();
    yield* Effect.forkDetach(slow.ask(RENT));
    yield* pass(late, slow, 2 * MINUTE);
    assert.include(last(late).text, "too long");
    assert.strictEqual(late.machines.length, 0);
    yield* slow.ask(null);
    assert.include(last(late).text, "does not understand");
  }),
);

it.effect("an agent that waits for the provider shares what another one got meanwhile", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    const heard: Answer[] = [];
    world.slow = "40 seconds";
    yield* Effect.forkDetach(service.askFor(RENT, heard));
    yield* pass(world, service, 10_000);
    world.slow = undefined;
    world.slowStart = "15 seconds";
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, 10_000);
    yield* pass(world, service, MINUTE, true);
    assert.strictEqual(heard.at(-1)!.state, "ready");
    assert.strictEqual(world.machines.length, 1);
  }),
);

it.effect("a machine that is only borrowed is never rented, whatever its name is", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    const borrow = (above: number) => service.ask({ at: 0, ask: "borrow", above });
    // The provider has a size with this name too, and the budget allows it.
    const lender = { size: "default", cpus: 16, memoryGb: 15, price: 0, busy: 4, unavailable: null };
    for (const own of [[], [{ ...lender, unavailable: "it is overloaded itself" }], [lender]]) {
      world.own = own;
      yield* borrow(12);
      assert.strictEqual(last(world).state, "refused");
      assert.include(last(world).text, "No other machine of the owner");
    }
    assert.deepStrictEqual(world.wanted, []);
    // The one with the most to offer.
    world.own = [lender, { ...lender, size: "big", busy: 1 }];
    yield* Effect.forkDetach(borrow(11));
    yield* pass(world, service, 10_000);
    assert.deepStrictEqual(world.wanted, ["big from own"]);
  }),
);

it.effect("a workspace uses several machines, and nobody pays for a second one by accident", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    const lender = { size: "big", cpus: 16, memoryGb: 15, price: 0, busy: 1, unavailable: null };
    world.own = [lender, { ...lender, size: "other", busy: 3 }];
    // All at the same time.
    const heard = Array.from({ length: 5 }, () => [] as Answer[]);
    const asks: Ask[] = [
      { at: 0, ask: "borrow", size: "big" },
      { at: 0, ask: "borrow", size: "other" },
      RENT,
      RENT,
      { ...RENT, another: true },
    ];
    for (const [i, ask] of asks.entries()) yield* Effect.forkDetach(service.askFor(ask, heard[i]!));
    yield* pass(world, service, MINUTE, true);
    assert.deepStrictEqual(heard.map((one) => one.at(-1)!.state), ["ready", "ready", "ready", "ready", "ready"]);
    const labels = () => [...world.files.values()].map(({ label }) => label).sort();
    assert.deepStrictEqual(labels(), ["big", "other", "rented-default", "rented-default-2"]);
    assert.include(heard[3]!.at(-1)!.text, "add --another");
    // The budget knows both.
    assert.strictEqual(world.budget.rentals.length, 2);
    yield* service.ask({ at: 0, ask: "status" });
    assert.deepStrictEqual(last(world).status!.used.map(({ label, isOwn }) => `${label} ${isOwn}`).sort(), ["big true", "other true", "rented-default false", "rented-default-2 false"]);
    // By itself, it only gets one that is not in use yet.
    yield* service.ask({ at: 0, ask: "borrow", above: 1 });
    assert.include(last(world).text, "No other machine of the owner");

    // One ends, and the others go on.
    yield* Effect.forkDetach(service.ask({ at: 0, ask: "stop", size: "rented-default" }));
    yield* pass(world, service, 2 * MINUTE);
    assert.include(last(world).text, "No new commands go to rented-default anymore.");
    assert.deepStrictEqual(labels(), ["big", "other", "rented-default-2"]);
    yield* service.ask({ at: 0, ask: "stop", size: "rented-default" });
    assert.include(last(world).text, "no machine rented-default");
    // There still is one of that size, so nobody pays for another one.
    yield* service.ask(RENT);
    assert.include(last(world).text, "This workspace has rented-default-2 already.");
    assert.strictEqual(world.budget.rentals.length, 2);
    yield* Effect.forkDetach(service.ask({ at: 0, ask: "stop" }));
    yield* pass(world, service, 2 * MINUTE);
    assert.deepStrictEqual([labels(), world.doors.size], [[], 0]);
    assert.isTrue(world.budget.rentals.every((one) => one.settled));
  }),
);

it.effect("ending all also ends what is only asked for, and nobody pays for that", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, MINUTE, true);
    // The second one has no file yet.
    world.slowStart = "15 seconds";
    const heard: Answer[] = [];
    yield* Effect.forkDetach(service.askFor({ ...RENT, size: "small" }, heard));
    yield* pass(world, service, 10_000, true);
    yield* Effect.forkDetach(service.ask({ at: 0, ask: "stop" }));
    yield* pass(world, service, 2 * MINUTE);
    assert.strictEqual(last(world).state, "done");
    assert.include(last(world).text, "rented-small");
    assert.include(["failed", "refused"], heard.at(-1)!.state);
    assert.deepStrictEqual([world.machines.length, world.files.size, world.budget.rentals.length], [1, 0, 1]);
    // Also if it is the only one.
    yield* Effect.forkDetach(service.askFor({ ...RENT, size: "small" }, heard));
    yield* pass(world, service, 10_000);
    yield* service.ask({ at: 0, ask: "stop", size: "rented-small" });
    yield* pass(world, service, MINUTE);
    assert.deepStrictEqual([world.machines.length, world.files.size], [1, 0]);
  }),
);

it.effect("whoever ends all is heard at any moment, and nobody pays after that", () =>
  Effect.gen(function* () {
    // While another agent waits for the provider, and while its money is set aside.
    for (const moment of ["provider", "budget"] as const) {
      yield* TestClock.setTime(START);
      const world = makeWorld();
      const service = world.start();
      const heard: Answer[] = [];
      if (moment === "provider") world.slow = "20 seconds";
      else
        world.onBudget = () => {
          world.onBudget = () => {};
          for (const [machine, one] of world.files) world.files.set(machine, { ...one, stop: true });
        };
      yield* Effect.forkDetach(service.askFor(RENT, heard));
      yield* pass(world, service, 10_000);
      if (moment === "provider") yield* Effect.forkDetach(service.ask({ at: 0, ask: "stop" }));
      yield* pass(world, service, 3 * MINUTE);
      assert.include(["refused", "failed"], heard.at(-1)!.state, moment);
      assert.deepStrictEqual([world.machines.length, world.files.size], [0, 0], moment);
      assert.strictEqual(world.budget.rentals.reduce((sum, one) => sum + one.cost, 0), 0, moment);
    }
  }),
);

it.effect("two that ask for the same get one, however slow this machine's disk is", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    // The first one gets its file while the second one is looking at the files.
    world.slowStart = "7 seconds";
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, 0);
    yield* TestClock.adjust("5 seconds");
    yield* pause;
    world.slowFiles = "5 seconds";
    const heard: Answer[] = [];
    yield* Effect.forkDetach(service.askFor(RENT, heard));
    yield* pass(world, service, 40_000, true);
    world.slowFiles = undefined;
    yield* pass(world, service, MINUTE, true);
    assert.strictEqual(heard.at(-1)!.state, "ready");
    assert.deepStrictEqual([world.machines.length, world.budget.rentals.length], [1, 1]);
  }),
);

it.effect("a machine that the owner rented counts too, and ending one leaves the next alone", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    const access = { address: { host: "h", port: 22, user: "u" }, key: "k", hostKey: "ssh-ed25519 A" };
    world.files.set("m", {
      ...{ name: "demo", label: "rented-default-2", size: "default", workspace: "w1", cloud: "c", machine: "m", id: "id" },
      ...{ until: START + HOUR, startBy: START, idleMs: HOUR, ending: false, stop: false, seenAt: START, problem: null, access },
    });
    world.doors.set("m", { usedAt: START });
    yield* service.ask(RENT);
    assert.include(last(world).text, "This workspace has rented-default-2 already.");
    assert.deepStrictEqual(world.wanted, []);
    // Also if nobody knows its size, because the owner did not name one.
    const { size: _, ...unknown } = world.files.get("m")!;
    world.files.set("m", unknown);
    yield* service.ask({ ...RENT, size: "small" });
    assert.include(last(world).text, "This workspace has rented-default-2 already.");
    assert.deepStrictEqual(world.wanted, []);
    // One more, on purpose. Ending the first one of that size does not touch it.
    yield* Effect.forkDetach(service.ask({ ...RENT, another: true }));
    yield* pass(world, service, MINUTE, true);
    world.slowStart = "15 seconds";
    const heard: Answer[] = [];
    yield* Effect.forkDetach(service.askFor({ ...RENT, another: true }, heard));
    yield* pass(world, service, 10_000, true);
    yield* Effect.forkDetach(service.ask({ at: 0, ask: "stop", size: "rented-default" }));
    yield* pass(world, service, MINUTE, true);
    assert.include(last(world).text, "No new commands go to rented-default anymore.");
    assert.strictEqual(heard.at(-1)!.state, "ready");
    // Whoever names one waits for exactly that one.
    world.report = undefined;
    world.slowStart = undefined;
    yield* Effect.forkDetach(service.ask({ ...RENT, another: true }));
    yield* pass(world, service, 20_000, true);
    const labels = () => [...world.files.values()].map(({ label }) => label);
    const next = labels().at(-1)!;
    const waiting: Answer[] = [];
    yield* Effect.forkDetach(service.askFor({ at: 0, ask: "borrow", size: next }, waiting));
    yield* pass(world, service, 20_000, true);
    assert.strictEqual(waiting.at(-1)!.state, "working");
    world.report = "ready ssh-ed25519 AAAA";
    yield* pass(world, service, 30_000, true);
    assert.include(waiting.at(-1)!.text, `This workspace has ${next} already.`);
  }),
);

it.effect("a free machine and a rented one of the same name are never confused", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, MINUTE, true);
    // Only then, a machine of the owner with that name starts to lend.
    world.own = [{ size: "default", cpus: 16, memoryGb: 15, price: 0, busy: 1, unavailable: null }];
    yield* Effect.forkDetach(service.ask({ at: 0, ask: "borrow", size: "default" }));
    yield* pass(world, service, MINUTE, true);
    assert.include(last(world).text, "default is ready. It is a machine of the owner, so it is free.");
    assert.deepStrictEqual(world.wanted, ["default from c", "default from own"]);
    yield* service.ask({ at: 0, ask: "borrow", size: "rented-other" });
    assert.strictEqual(last(world).state, "refused");
    // One that is rented and not there yet: this waits, and rents nothing.
    world.slowStart = "15 seconds";
    yield* Effect.forkDetach(service.ask({ ...RENT, size: "small" }));
    yield* pass(world, service, 10_000, true);
    const heard: Answer[] = [];
    yield* Effect.forkDetach(service.askFor({ at: 0, ask: "borrow", size: "rented-small" }, heard));
    yield* pass(world, service, MINUTE, true);
    assert.include(heard.at(-1)!.text, "This workspace has rented-small already.");
    assert.deepStrictEqual(world.wanted, ["default from c", "default from own", "small from c"]);
  }),
);

it.effect("agents get a machine of the owner for 12 hours at most", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    for (const [hours, most] of [[72, 12], [2, 2], [undefined, 12]] as const) {
      const world = makeWorld();
      world.own = [{ size: "big", cpus: 16, memoryGb: 15, price: 0, busy: 1, unavailable: null }];
      const service = world.start();
      const from = yield* Clock.currentTimeMillis;
      yield* Effect.forkDetach(service.ask({ at: 0, ask: "rent", size: "big", ...(hours && { hours }) }));
      yield* pass(world, service, 10_000, true);
      assert.deepStrictEqual([...world.files.values()].map(({ until }) => (until - from) / HOUR), [most]);
    }
  }),
);

it.effect("a name that the owner has no machine for is not rented either", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    world.own = [{ size: "big", cpus: 16, memoryGb: 15, price: 0, busy: 1, unavailable: null }, { size: "full", cpus: 16, memoryGb: 2, price: 0, busy: 1, unavailable: "it has too little free memory" }];
    const service = world.start();
    yield* service.ask({ at: 0, ask: "borrow", size: "default" });
    assert.deepInclude(last(world), { state: "refused" });
    assert.include(last(world).text, "These are free: big.");
    yield* service.ask({ at: 0, ask: "borrow", size: "full" });
    assert.include(last(world).text, "full cannot be used now: it has too little free memory.");
    assert.deepStrictEqual(world.wanted, []);
  }),
);

it.effect("whoever shares a machine that fails hears it at once", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    world.report = undefined;
    const service = world.start();
    const heard: Answer[] = [];
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, 20_000);
    yield* Effect.forkDetach(service.askFor(RENT, heard));
    yield* pass(world, service, 10_000);
    // It cannot be deleted either, which takes the first one a while.
    world.providerDown = true;
    world.report = "exit code 1";
    yield* pass(world, service, 20_000);
    assert.isTrue(world.file!.ending);
    assert.strictEqual(last(world).state, "working");
    assert.strictEqual(heard.at(-1)!.state, "failed");
  }),
);

it.effect("answers, also when something breaks that nobody thought of", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    world.onFile = () => {
      throw new Error("a mistake with https://secret.example in it");
    };
    yield* world.start().ask(RENT);
    assert.strictEqual(last(world).state, "failed");
    assert.notInclude(last(world).text, "secret");
  }),
);

it.effect("the owner's own machine is not for agents to end", () =>
  Effect.gen(function* () {
    const world = makeWorld();
    const service = world.start();
    world.file = {
      ...{ name: "demo", label: "rented-default", size: "default", workspace: "w1", cloud: "c", machine: "m", id: "id" },
      ...{ access: null, problem: null },
      ...{ until: START + HOUR, startBy: START, idleMs: HOUR, ending: false, stop: false, seenAt: START },
    };
    yield* service.ask({ at: 0, ask: "stop" });
    assert.include(last(world).text, "only the owner");
    assert.isFalse(world.file.stop);
    world.file = { ...world.file, access: { address: { host: "h", port: 22, user: "u" }, key: "k", hostKey: "ssh-ed25519 A" } };
    world.doors.set("m", { usedAt: START });
    yield* TestClock.setTime(START);
    yield* service.ask(RENT);
    assert.include(last(world).text, "This workspace has rented-default already.");
    assert.include(last(world).text, "The owner got it.");
    assert.deepStrictEqual(world.wanted, []);
  }),
);

/** A second provider, "d". */
const SECOND: Offers = { currency: "$", left: null, offers: [{ size: "big", cpus: 16, memoryGb: 32, price: 10 * PRICE, unavailable: null }] };
const addSecond = (world: World, month = 5_000_000) => {
  world.clouds = ["c", "d"];
  world.others = { d: SECOND };
  world.second = { policies: [{ name: "demo", workspace: "w1", month, sizes: ["big"], hours: 2 }], rentals: [] };
};
const optionIn = (text: string | undefined) => /^ {2}(Approve .*)$/mu.exec(text ?? "")![1]!;

it.effect("an agent rents from the provider that has the size, and sees all of them", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    addSecond(world);
    world.caps = [{ name: "demo", workspace: "w1", month: 1_000_000 }];
    const service = world.start();
    const status = Effect.map(service.ask({ at: 0, ask: "status" }), () => last(world).status!);
    let known = yield* status;
    assert.deepStrictEqual(
      known.providers.map(({ cloud, currency, left, offers }) => [cloud, currency, left, offers.map(({ size }) => size).join(" ")]),
      [
        ["c", "$", 5_000_000, "small default large odd"],
        ["d", "$", 5_000_000, "big"],
      ],
    );
    assert.deepStrictEqual(known.total, { left: 1_000_000, month: 1_000_000, currency: "$" });
    assert.isNull(known.closed);
    assert.deepInclude(known.providers[0], { hours: 2, note: "5 hours are left" });

    yield* Effect.forkDetach(service.ask({ ...RENT, size: "big" }));
    yield* pass(world, service, MINUTE, true);
    assert.deepStrictEqual(world.wanted, ["big from d"]);
    assert.include(last(world).text, "It is from d, and costs $0.36 at most.");
    assert.strictEqual(world.budget.rentals.length, 0);
    assert.strictEqual(world.second.rentals.length, 1);
    known = yield* status;
    assert.strictEqual(known.total!.left, 1_000_000 - 10 * PRICE);
    assert.deepStrictEqual(known.providers.map(({ left }) => left), [5_000_000, 5_000_000 - 10 * PRICE]);

    yield* service.ask({ ...RENT, size: "huge" });
    assert.include(last(world).text, "only these sizes: small (c), default (c), large (c), odd (c), big (d).");
    // One without a budget is there too.
    const { budget } = world;
    world.budget = { policies: [], rentals: [] };
    known = yield* status;
    assert.deepStrictEqual(known.providers.map(({ cloud, month }) => [cloud, month]), [["c", undefined], ["d", 5_000_000]]);
    assert.isNull(known.closed);
    world.budget = budget;
    // One that does not answer does not hide the other one.
    world.others = {};
    known = yield* status;
    assert.isNull(known.closed);
    assert.deepStrictEqual(known.providers.map(({ currency, problem }) => [currency, problem]), [["$", undefined], [undefined, "down"]]);
    yield* service.ask({ ...RENT, size: "big", another: true });
    assert.include(last(world).text, "d cannot be used now: down.");
  }),
);

it.effect("above a budget or the maximum, only the user can say yes, and once", () =>
  Effect.gen(function* () {
    for (const isTotal of [false, true]) {
      yield* TestClock.setTime(START);
      const world = makeWorld();
      addSecond(world, isTotal ? undefined : PRICE);
      if (isTotal) world.caps = [{ name: "demo", workspace: "w1", month: PRICE }];
      const service = world.start();
      const ask = { ...RENT, size: "big", thread: "t1" };
      // Nobody could answer that.
      yield* service.ask({ ...RENT, size: "big" });
      assert.include(last(world).text, "only for an agent in a thread");
      assert.include(last(world).text, "T3CODE_THREAD_ID is not set");
      // Then the user has nothing to approve, and the agent hears what to do.
      world.silence = "A rented machine has to report to your storage.";
      yield* service.ask(ask);
      assert.deepInclude(last(world), { state: "refused", text: world.silence });
      world.silence = null;
      yield* service.ask(ask);
      assert.strictEqual(last(world).state, "refused");
      assert.include(last(world).text, isTotal ? "for all providers together" : "left of the budget");
      const option = optionIn(last(world).text);
      assert.match(option, /^Approve \$0\.36 for big at d, 1 h \([A-Z0-9]{4}\)$/u);
      const at = START;
      for (const said of [{ at, from: "agent", text: `Rent?\n${option}` }, { at, from: "user", text: `Shall I\n${option}`, answers: ["No"] }] as const) {
        world.chat = [said];
        yield* service.ask(ask);
        assert.strictEqual(last(world).state, "refused");
        // The same text, so that the card that the user has still counts.
        assert.strictEqual(optionIn(last(world).text), option);
      }
      assert.deepStrictEqual(world.wanted, []);
      world.chat = [{ at, from: "user", text: "Shall I rent one?", answers: [option] }];
      // It is for one hour.
      yield* service.ask({ ...ask, hours: 2 });
      assert.strictEqual(last(world).state, "refused");
      yield* Effect.forkDetach(service.ask(ask));
      yield* pass(world, service, MINUTE, true);
      assert.deepStrictEqual(world.wanted, ["big from d"]);
      assert.include(last(world).text, "costs $0.36 at most. The user approved that.");
      assert.strictEqual(world.machines.length, 1);
      // Not for another one, and what the owner did not allow stays so.
      yield* service.ask({ ...ask, another: true });
      assert.strictEqual(last(world).state, "refused");
      assert.notStrictEqual(optionIn(last(world).text), option);
      yield* service.ask({ ...ask, another: true, hours: 3 });
      assert.include(last(world).text, "1 to 2 whole hours");
      assert.notInclude(last(world).text, "Approve");
      // If there turns out to be money for it, the approval is used too, and not kept for the next one.
      world.chat = [];
      yield* service.ask({ ...ask, another: true });
      const next = optionIn(last(world).text);
      const { second, caps } = world;
      world.second = { ...second, policies: [{ ...second.policies[0]!, month: 9_000_000 }] };
      world.caps = [];
      world.chat = [{ at: START + HOUR, from: "user", text: "Rent it?", answers: [next] }];
      yield* Effect.forkDetach(service.ask({ ...ask, another: true }));
      yield* pass(world, service, MINUTE, true);
      assert.strictEqual(world.machines.length, 2);
      assert.notInclude(last(world).text, "The user approved");
      world.second = { ...world.second, policies: second.policies };
      world.caps = caps;
      yield* service.ask({ ...ask, another: true });
      assert.strictEqual(last(world).state, "refused");
      assert.strictEqual(world.machines.length, 2);
      // It ends as any other one.
      yield* pass(world, service, HOUR + 20 * MINUTE);
      assert.isTrue(world.machines.every(({ to }) => to !== null));
      assert.isTrue(world.second.rentals.every(({ settled }) => settled));
    }
  }),
);

it.effect("tells what there is, and only offers what the owner allows", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const service = world.start();
    const status = Effect.map(service.ask({ at: 0, ask: "status" }), () => last(world).status!);
    world.budget = { ...world.budget, policies: [{ ...world.budget.policies[0]!, sizes: ["small"] }] };
    let known = yield* status;
    assert.deepInclude(known, { machine: "home", used: [], closed: null });
    assert.deepInclude(known.providers[0], { left: 5_000_000, hours: 2 });
    assert.deepStrictEqual(known.providers[0]!.offers.map(({ size }) => size), ["small"]);
    // What they may not rent, they can still suggest.
    assert.deepStrictEqual(known.providers[0]!.others, ["default", "large", "odd"]);
    yield* Effect.forkDetach(service.ask({ ...RENT, size: "small" }));
    yield* pass(world, service, 10 * MINUTE, true);
    known = yield* status;
    assert.deepStrictEqual(known.used, [{ label: "rented-small", isOwn: false, text: "can be used until 13:00 UTC at the latest. It cost $0.003 so far." }]);
    // Without permission, agents can still tell the owner what there is.
    world.budget = { policies: [], rentals: [] };
    known = yield* status;
    assert.include(known.closed, "not allowed");
    assert.strictEqual(known.providers[0]!.offers.length, 4);
    world.providerDown = true;
    assert.strictEqual((yield* status).closed, "c cannot be used now: down.");
    // `away` does not wait as long as a slow provider can take.
    world.providerDown = false;
    world.slow = MINUTE;
    yield* Effect.forkDetach(status);
    yield* pass(world, service, 20_000, true);
    assert.strictEqual(last(world).status!.closed, "c cannot be used now: it took longer than 12 seconds. Try again in a minute.");
  }),
);

it.effect("a brief look at the machines and the budget waits for no provider", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    addSecond(world);
    world.caps = [{ name: "demo", workspace: "w1", month: 1_000_000 }];
    const service = world.start();
    yield* Effect.forkDetach(service.ask(RENT));
    yield* pass(world, service, MINUTE, true);
    const full = Effect.map(service.ask({ at: 0, ask: "status" }), () => last(world).status!);
    const brief = Effect.map(service.ask({ at: 0, ask: "status", brief: true }), () => last(world).status!);
    const known = yield* full;
    // From here on, no price list ever comes.
    world.slow = "Infinity";
    world.others = {};
    // The clock stands still, so any wait would be forever.
    const { providers, ...rest } = yield* brief;
    const { providers: all, ...others } = known;
    assert.deepStrictEqual(rest, others);
    assert.include(rest.used[0]!.text, "It cost $");
    assert.deepStrictEqual(rest.total, { left: 1_000_000 - PRICE, month: 1_000_000, currency: "$" });
    assert.deepStrictEqual(
      providers.map(({ cloud, currency, left, month, offers }) => ({ cloud, currency, left, month, offers })),
      all.map(({ cloud, currency, left, month }) => ({ cloud, currency, left, month, offers: [] })),
    );
    // Without a budget, it says how the user can give one.
    world.budget = { policies: [], rentals: [] };
    world.second = { policies: [], rentals: [] };
    const closed = yield* brief;
    assert.include(closed.closed, "`roamspace cloud budget c`");
    assert.deepStrictEqual(closed.providers.map(({ cloud }) => cloud), ["c", "d"]);
  }),
);

it("shows small amounts", () => {
  assert.deepStrictEqual([0, 600, 18_000, 72_000, 4_100_000, 5_000_000].map((one) => money(one, "$")), [
    "$0.00", "$0.001", "$0.018", "$0.072", "$4.10", "$5.00",
  ]);
});
