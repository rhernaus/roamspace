import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import packageJson from "../package.json" with { type: "json" };
import { makeApprovals } from "../src/approvals.ts";
import { type AgentPorts, answerAsk, endUnready, FREE } from "../src/agents.ts";
import type { Answer, Ask } from "../src/asks.ts";
import { CloudError } from "../src/clouds.ts";
import type { WorkspaceStatus } from "../src/Host.ts";
import { type Lending, makeLender } from "../src/lending.ts";
import { ASKED_WITHIN_MS, makeOwn, makePool, type Pool } from "../src/pool.ts";
import { StorageUnavailableError } from "../src/Records.ts";
import { type Rental, type RentalPorts, rent, stop, tend } from "../src/Rentals.ts";
import { seal, unseal } from "../src/secrets.ts";

const MINUTE = 60_000;
const KEY = "the save key";
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 11, 10, 12);
const RENT: Ask = { at: 0, ask: "rent", size: "big" };
const STOP: Ask = { at: 0, ask: "stop" };
const offline = new StorageUnavailableError({ detail: "no answer", rejected: false });
const failed = (detail: string) => new CloudError({ detail });

type Side = "home" | "big";
/**
 * Two machines of one owner and their bucket. A workspace on `home` uses `big`. The service of `side`
 * dies at its call number `at`: just before it, or when it has had its effect.
 */
const makeWorld = (crash?: { readonly side: Side; readonly at: number; readonly after: boolean }) => {
  const world = {
    text: undefined as string | undefined,
    etag: 0,
    /** Who cannot reach the bucket. */
    offline: new Set<Side>(),
    /** The next write of `loser` gets no answer, and did or did not take effect. */
    lose: undefined as "before" | "after" | undefined,
    loser: "home" as Side,
    /** Just before the next write of `big`. */
    onWrite: undefined as (() => void) | undefined,
    calls: { home: 0, big: 0 },
    writes: { home: 0, big: 0 },
    lending: { address: "100.1.1.1" } as Lending | undefined,
    /** Containers on `big`. They end by themselves, and lose what runs when the machine restarts. */
    containers: new Map<string, { running: boolean; until: number; publicKey: string; hostKey: string; idleMinutes: number; memoryGb: number }>(),
    started: 0,
    broken: undefined as string | undefined,
    slowStart: 0,
    isPreparing: false,
    unreachable: false,
    /** How long the bucket takes to answer `big`. */
    slowBucket: 0,
    overloaded: false,
    memoryGb: 15,
    /** What nobody uses now. */
    free: 60,
    file: undefined as Rental | undefined,
    door: null as null | { usedAt: number; hostKey: string },
    answers: [] as Answer[],
  };
  const opened = () => unseal(KEY, world.text!, "lending")!;
  const put = (text: string) => void (world.text = seal(KEY, text, "lending"));
  const pool = (): Pool => (world.text === undefined ? { lenders: {} } : JSON.parse(opened()));
  const loan = () => pool().lenders.big?.loans[0] ?? null;
  const serviceOf = (side: Side) => {
    const service = { dead: false };
    const call = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.suspend(() => {
        if (service.dead) return Effect.never;
        world.calls[side] += 1;
        if (crash?.side !== side || world.calls[side] !== crash.at) return effect;
        service.dead = true;
        return crash.after ? Effect.andThen(effect, Effect.never) : Effect.never;
      });
    const bucket = <A>(effect: Effect.Effect<A>) =>
      call(
        Effect.suspend(() => {
          const answer = world.offline.has(side) ? Effect.fail(offline) : effect;
          // What it tells is from when it was asked.
          return side === "big" && world.slowBucket > 0
            ? Effect.flatMap(Effect.exit(answer), (exit) => Effect.andThen(Effect.sleep(world.slowBucket), exit))
            : answer;
        }),
      );
    const shared = makePool({
      readShared: () =>
        bucket(Effect.sync(() => (world.text === undefined ? undefined : { text: world.text, etag: String(world.etag) }))),
      writeShared: (_key, text, etag) =>
        call(
          Effect.suspend(() => {
            const { onWrite } = world;
            if (side === "big" && onWrite) {
              world.onWrite = undefined;
              onWrite();
            }
            const lose = side === world.loser ? world.lose : undefined;
            if (lose !== undefined) world.lose = undefined;
            if (world.offline.has(side) || lose === "before") return Effect.fail(offline);
            if (etag !== (world.text === undefined ? null : String(world.etag))) return Effect.succeed(false);
            world.text = text;
            world.etag += 1;
            world.writes[side] += 1;
            return lose === "after" ? Effect.fail(offline) : Effect.succeed(true);
          }),
        ),
    }, Effect.succeed(KEY));
    return { service, call, shared };
  };

  const startBig = () => {
    const { service, call, shared } = serviceOf("big");
    const lender = makeLender({
      host: "big",
      lending: Effect.sync(() => world.lending),
      pool: shared,
      prepare: () =>
        call(
          Effect.gen(function* () {
            assert.isFalse(world.isPreparing);
            world.isPreparing = true;
            yield* Effect.sleep(world.slowStart);
            world.isPreparing = false;
          }),
        ),
      kept: call(
        Effect.map(Clock.currentTimeMillis, (now) =>
          [...world.containers].map(([machine, one]) => ({ machine, running: one.running && now < one.until })),
        ),
      ),
      start: ({ machine, publicKey, idleMinutes }, { seconds, memoryGb }) =>
        call(
          Effect.gen(function* () {
            if (world.broken) return yield* Effect.fail(failed(world.broken));
            const until = (yield* Clock.currentTimeMillis) + seconds * 1000;
            const hostKey = `ssh-ed25519 HOST${(world.started += 1)}`;
            world.containers.set(machine, { running: true, until, publicKey, hostKey, idleMinutes, memoryGb });
            return { port: 40_000 + world.started, hostKey };
          }),
        ),
      end: (machine) => call(Effect.sync(() => void world.containers.delete(machine))),
      load: Effect.sync(() => ({ cpus: 16, memoryGb: Math.min(world.memoryGb, world.free), memory: { total: 31, used: 6 }, load: [2, 3.5, 1] as const, overloaded: world.overloaded })),
    });
    let looking = false;
    return Object.assign(service, {
      // One at a time, as in src/Machine.ts.
      look: Effect.suspend(() => {
        if (looking) return Effect.void;
        looking = true;
        return Effect.ensuring(Effect.ignore(lender.look), Effect.sync(() => void (looking = false)));
      }),
    });
  };

  const startHome = () => {
    const { service, call, shared } = serviceOf("home");
    // What src/Machine.ts does with SSH.
    const answers = (machine: string) =>
      Effect.sync(() => world.containers.get(machine)?.running === true && !world.unreachable);
    const own = makeOwn(shared, "home", new Map(), answers);
    const mine = (rental: Rental) => (world.file?.machine === rental.machine ? world.file : undefined);
    const all = call(Effect.sync(() => (world.file ? [world.file] : [])));
    const workspaces = {
      status: () =>
        Effect.succeed({ record: { state: "active", workspace: "w1" }, owned: true } as unknown as WorkspaceStatus),
    };
    const ports: RentalPorts = {
      workspaces,
      cloud: own,
      ready: own.ready,
      forgetReport: () => Effect.void,
      budget: FREE,
      // The door says how to get in: here without Docker.
      answers: ({ hostKey, own }) =>
        call(Effect.sync(() => own === "big" && [...world.containers.values()].some((one) => one.running && one.hostKey === hostKey))),
      files: {
        write: (rental) =>
          call(Effect.sync(() => void (world.file = rental))),
        change: (rental, change) =>
          call(Effect.sync(() => (mine(rental) ? (world.file = { ...world.file!, ...change }) : undefined))),
        current: (rental) => call(Effect.sync(() => mine(rental))),
        unlessEnded: (rental, use) =>
          Effect.suspend(() => (mine(rental) && !world.file!.stop && !world.file!.ending ? use : Effect.void)),
        forget: (rental) => call(Effect.sync(() => void (mine(rental) && (world.file = undefined)))),
      },
      door: {
        open: (_place, _label, { hostKey }) =>
          call(Effect.map(Clock.currentTimeMillis, (now) => void (world.door ??= { usedAt: now, hostKey }))),
        close: () => call(Effect.sync(() => void (world.door = null))),
        clear: () => call(Effect.sync(() => void (world.door = null))),
        isOpen: () => Effect.sync(() => world.door !== null),
        usedAt: () => Effect.sync(() => world.door?.usedAt),
      },
    };
    let asked = 0;
    const agentPorts: AgentPorts = {
      machine: "home",
      workspaces,
      relay: () => Effect.succeed(undefined),
      cannotReport: Effect.succeed(null),
      rentals: all,
      getting: new Set(),
      stops: new Map(),
      clouds: Effect.succeed([]),
      offers: () => Effect.die("no cloud"),
      own: own.offers,
      budgets: { read: () => Effect.die("no budget"), total: () => Effect.die("no budget") },
      approvals: makeApprovals(),
      chat: () => Effect.die("no chat"),
      isOpen: () => Effect.sync(() => world.door !== null),
      stop: (rental) => stop(ports, rental),
      // What `burst` in src/Machine.ts does.
      burst: ({ name, cloud, size, hours, idleMinutes, agent, tell }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const machine = `roamspace-${String((asked += 1)).padStart(8, "0")}`;
          const until = now + hours * HOUR;
          const rental: Rental = {
            ...{ name, workspace: "w1", cloud, machine, label: size!, id: null, access: null, until },
            ...{ startBy: now + ASKED_WITHIN_MS, idleMs: idleMinutes * MINUTE },
            ...{ ending: false, stop: false, seenAt: now, problem: null, agent: { ...agent, from: now } },
          };
          yield* ports.files.write(rental);
          const create = Effect.as(
            own.create(size, { machine, name, image: "i", publicKey: "ssh-ed25519 MINE roamspace", until, idleMinutes }),
            { id: machine, seconds: hours * 3600 },
          );
          return yield* rent(ports, rental, { seconds: hours * 3600, create }, "KEY", tell);
        }),
    };
    return Object.assign(service, {
      own,
      begin: endUnready({ ...ports.files, all }),
      look: Effect.suspend(() => (world.file ? Effect.ignore(tend(ports, world.file)) : Effect.void)),
      ask: (ask: Ask) =>
        answerAsk(agentPorts, "demo", ask, (answer) =>
          Effect.sync(() => {
            if (answer.state === "ready") assert.isNotNull(world.door);
            world.answers.push(answer);
          }),
        ),
    });
  };
  return Object.assign(world, { pool, put, opened, loan, startBig, startHome });
};
type World = ReturnType<typeof makeWorld>;
interface Running {
  home: ReturnType<World["startHome"]>;
  big: ReturnType<World["startBig"]> | null;
}

const pause = Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
/** Both services look every 10 seconds, and one that died starts again. */
const pass = Effect.fnUntraced(function* (world: World, running: Running, ms: number, used = false) {
  for (let done = 0; done < ms; done += 10_000) {
    if (running.home.dead) {
      running.home = world.startHome();
      yield* Effect.forkDetach(running.home.begin);
    }
    if (running.big?.dead) running.big = world.startBig();
    yield* Effect.forkDetach(running.home.look);
    if (running.big) yield* Effect.forkDetach(running.big.look);
    for (let i = 0; i < 5; i += 1) {
      yield* TestClock.adjust("2 seconds");
      yield* pause;
    }
    if (used && world.door) world.door.usedAt = yield* Clock.currentTimeMillis;
  }
});
const last = (world: World) => world.answers.at(-1)!;
const begin = Effect.fnUntraced(function* (world: World) {
  const running: Running = { home: world.startHome(), big: world.startBig() };
  yield* pass(world, running, 10_000);
  return running;
});

it.effect("an agent uses another machine of the owner, for free, and nothing stays behind", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    yield* running.home.ask({ at: 0, ask: "status" });
    const { own, closed } = last(world).status!;
    assert.deepStrictEqual(own, [{ size: "big", cpus: 16, memoryGb: 15, memory: { total: 31, used: 6 }, price: 0, busy: 2, load: [2, 3.5, 1], unavailable: null }]);
    assert.include(closed, "not added a cloud provider");

    yield* Effect.forkDetach(running.home.ask(RENT));
    yield* pass(world, running, MINUTE, true);
    assert.strictEqual(last(world).state, "ready");
    assert.include(last(world).text, "free");
    const [machine, container] = [...world.containers][0]!;
    // Only the key of this loan enters, and only this server is the right one.
    assert.strictEqual(container.publicKey, "ssh-ed25519 MINE");
    assert.strictEqual(world.door!.hostKey, container.hostKey);
    assert.deepInclude(world.file!.access!.address, { host: "100.1.1.1", user: "t3" });
    assert.strictEqual(world.loan()!.machine, machine);
    assert.notInclude(world.opened(), "KEY");
    yield* running.home.ask({ at: 0, ask: "status" });
    assert.deepStrictEqual(last(world).status!.used, [{ label: "big", isOwn: true, text: "can be used until 00:00 UTC at the latest." }]);

    // An hour of work, and then hours without. It stays ready until its last hour is over.
    yield* pass(world, running, HOUR, true);
    yield* pass(world, running, 10 * HOUR);
    assert.deepStrictEqual([[...world.containers.keys()], world.door?.hostKey], [[machine], container.hostKey]);
    yield* pass(world, running, HOUR);
    assert.deepStrictEqual([world.containers.size, world.file, world.door, world.loan()], [0, undefined, null, null]);

    // The next one gets a new container.
    yield* Effect.forkDetach(running.home.ask(RENT));
    yield* pass(world, running, MINUTE, true);
    assert.strictEqual(world.started, 2);
    yield* Effect.forkDetach(running.home.ask(STOP));
    yield* pass(world, running, 2 * MINUTE);
    assert.include(last(world).text, "No new commands go to big anymore");
    assert.deepStrictEqual([world.containers.size, world.file, world.loan()], [0, undefined, null]);
  }),
);

it.effect("whichever side crashes, nothing stays behind and the machine can be used again", () =>
  Effect.gen(function* () {
    let steps = 0;
    for (const side of ["home", "big"] as const)
      for (const after of [false, true])
        for (let at = 1; at < 200; at += 1) {
          const label = `${side} ${after ? "after" : "before"} call ${at}`;
          const world = makeWorld({ side, at, after });
          const running = yield* begin(world);
          yield* Effect.forkDetach(running.home.ask(RENT));
          yield* pass(world, running, MINUTE, true);
          // A door always leads to the container that is there.
          if (world.door) assert.isTrue([...world.containers.values()].some((one) => one.hostKey === world.door!.hostKey), label);
          yield* Effect.forkDetach(running.home.ask(STOP));
          yield* pass(world, running, 3 * MINUTE);
          // If the crash took the request to stop along, it stays until its last hour is over.
          for (let i = 0; i < 12 * 60 && world.file !== undefined; i += 1) yield* pass(world, running, MINUTE);
          yield* pass(world, running, 20_000);
          assert.deepStrictEqual([world.file, world.door, world.loan(), world.containers.size], [undefined, null, null, 0], label);
          const crashed = world.calls[side] >= at;
          if (crashed) {
            steps += 1;
            yield* Effect.forkDetach(running.home.ask(RENT));
            yield* pass(world, running, 90_000, true);
            assert.strictEqual(last(world).state, "ready", label);
          } else break;
        }
    assert.isAbove(steps, 80);
  }),
  120_000,
);

it.effect("says why a machine cannot be used, and asks for nothing then", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    const refused = Effect.fnUntraced(function* (text: string, size = "big") {
      yield* running.home.ask({ ...RENT, size });
      assert.strictEqual(last(world).state, "refused", text);
      assert.include(last(world).text, text);
      assert.isUndefined(world.file);
    });
    yield* refused("These are free: big", "small");
    const known = world.pool().lenders.big!;
    const set = (change: object) => {
      world.put(JSON.stringify({ lenders: { big: { ...known, ...change } } }));
    };
    set({ version: "0.0.1" });
    yield* refused(`it has roamspace 0.0.1, and this machine ${packageJson.version}`);
    set({ overloaded: true });
    yield* refused("overloaded itself");
    set({ memoryGb: 2 });
    yield* refused("too little free memory");
    set({ at: START - 5 * MINUTE });
    yield* refused("nothing was heard of it for 5 minutes");
    // After a day, it is not worth telling.
    set({ at: START - 25 * HOUR });
    yield* running.home.ask({ at: 0, ask: "status" });
    assert.deepStrictEqual(last(world).status!.own, []);
    // A free one with a name like this could be taken for one that costs money.
    world.put(JSON.stringify({ lenders: { "rented-default": known } }));
    yield* running.home.ask({ at: 0, ask: "status" });
    assert.deepStrictEqual(last(world).status!.own, []);
    const named = { machine: "roamspace-000000ab", name: "x", image: "i", publicKey: "ssh-ed25519 A", until: START + HOUR, idleMinutes: 60 };
    assert.include((yield* Effect.flip(running.home.own.create("rented-default", named))).message, "does not lend");
    // This machine is no other one.
    world.put(JSON.stringify({ lenders: { home: known } }));
    yield* refused("has not added a cloud provider", "home");
    const itself = { machine: "roamspace-000000aa", name: "x", image: "i", publicKey: "ssh-ed25519 A", until: START + HOUR, idleMinutes: 60 };
    assert.include((yield* Effect.flip(running.home.own.create("home", itself))).message, "does not lend");
    assert.strictEqual(world.started, 0);
  }),
);

it.effect("a loan that its own workspace does not know anymore keeps nobody out", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    yield* Effect.forkDetach(running.home.ask(RENT));
    yield* pass(world, running, MINUTE, true);
    const [old] = world.containers.keys();
    // Such as after a restore of the machine.
    [world.file, world.door] = [undefined, null];
    yield* Effect.forkDetach(running.home.ask(RENT));
    yield* pass(world, running, MINUTE, true);
    assert.strictEqual(last(world).state, "ready");
    assert.strictEqual(world.containers.size, 1);
    assert.isFalse(world.containers.has(old!));
  }),
);

it.effect("several workspaces use a machine at the same time, and none disturbs another", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    const loans = () => world.pool().lenders.big!.loans;
    const machineOf = (n: number) => `roamspace-0000000${n}`;
    const ask = (n: number, name = `w${n}`) =>
      Effect.exit(running.home.own.create("big", { machine: machineOf(n), name, image: "i", publicKey: "ssh-ed25519 A", until: START + n * HOUR, idleMinutes: 60 }));
    const three = yield* Effect.forkChild(Effect.all([ask(1), ask(2), ask(3)], { concurrency: 3 }));
    while (three.pollUnsafe() === undefined) {
      yield* TestClock.adjust("1 second");
      yield* pause;
    }
    const results = three.pollUnsafe()!;
    assert.deepStrictEqual(results._tag === "Success" ? results.value.map(({ _tag }) => _tag) : [], ["Success", "Success", "Success"]);
    // They get the image one after the other.
    world.slowStart = 15_000;
    yield* pass(world, running, 80_000);
    assert.strictEqual(world.containers.size, 3);
    assert.isTrue(loans().every((one) => one.ready !== null));
    assert.strictEqual(new Set(loans().map((one) => one.ready!.hostKey)).size, 3);
    // Asking again after an unclear answer is safe.
    const before = loans();
    assert.strictEqual((yield* ask(2))._tag, "Success");
    assert.deepStrictEqual(loans(), before);

    // If only 2 GB is free, a new one does not get in, and the others stay.
    world.free = 2;
    yield* pass(world, running, 70_000);
    assert.strictEqual((yield* ask(4))._tag, "Failure");
    assert.strictEqual(world.containers.size, 3);
    world.free = 60;
    // One that cannot start is told, and disturbs nobody.
    yield* pass(world, running, 70_000);
    world.broken = "Its disk is almost full.";
    yield* ask(4);
    yield* pass(world, running, 50_000);
    assert.deepStrictEqual(loans().map((one) => one.problem), [null, null, null, world.broken]);
    assert.strictEqual(world.containers.size, 3);
    // Each ends by itself: taken back, stopped, and after its time.
    yield* running.home.own.remove(machineOf(2));
    world.containers.get(machineOf(3))!.running = false;
    yield* pass(world, running, 20_000);
    assert.deepStrictEqual([...world.containers.keys()], [machineOf(1)]);
    assert.deepStrictEqual(loans().filter((one) => one.problem === null).map((one) => one.machine), [machineOf(1)]);
    yield* pass(world, running, HOUR);
    assert.deepStrictEqual([loans().filter((one) => one.problem === null), world.containers.size], [[], 0]);
  }),
);

it.effect("two containers with large limits that use little do not keep a third workspace out", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    world.free = 20;
    for (const n of [1, 2, 3]) {
      yield* running.home.own.create("big", { machine: `roamspace-0000000${n}`, name: `w${n}`, image: "i", publicKey: "ssh-ed25519 A", until: START + HOUR, idleMinutes: 60 });
      // It tells once a minute what it has.
      yield* pass(world, running, 70_000);
      // What a container uses is not free anymore.
      world.free -= 1;
    }
    assert.deepStrictEqual([...world.containers.values()].map((one) => one.memoryGb), [15, 15, 15]);
  }),
);

it.effect("a container that cannot start is told, and does not keep the machine", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    world.broken = "Its disk is almost full.";
    yield* Effect.forkDetach(running.home.ask(RENT));
    yield* pass(world, running, 2 * MINUTE);
    assert.strictEqual(last(world).state, "refused");
    assert.include(last(world).text, "big could not start it: Its disk is almost full.");
    assert.deepStrictEqual([world.loan(), world.file], [null, undefined]);
    // The one that asked is gone, so nobody takes it back.
    yield* running.home.own.create("big", { machine: "roamspace-000000aa", name: "x", image: "i", publicKey: "ssh-ed25519 A", until: START + 9 * HOUR, idleMinutes: 60 });
    yield* pass(world, running, 4 * MINUTE);
    assert.isNotNull(world.loan()!.problem);
    yield* pass(world, running, 3 * MINUTE);
    assert.isNull(world.loan());
  }),
);

it.effect("a request without an answer keeps nobody waiting", () =>
  Effect.gen(function* () {
    for (const lose of ["before", "after"] as const) {
      yield* TestClock.setTime(START);
      const world = makeWorld();
      const running = yield* begin(world);
      world.lose = lose;
      yield* Effect.forkDetach(running.home.ask(RENT));
      yield* pass(world, running, ASKED_WITHIN_MS + 2 * MINUTE);
      assert.deepStrictEqual([world.loan(), world.file, world.containers.size], [null, undefined, 0], lose);
      assert.strictEqual(last(world).state, "refused", lose);
    }
  }),
);

it.effect("a hiccup of the bucket does not end a container that is starting, a silent machine does", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    world.slowStart = MINUTE;
    yield* Effect.forkDetach(running.home.ask(RENT));
    yield* pass(world, running, 20_000);
    world.offline.add("home");
    yield* pass(world, running, 10_000);
    world.offline.clear();
    yield* pass(world, running, 90_000, true);
    assert.strictEqual(last(world).state, "ready");

    const other = makeWorld();
    const both = yield* begin(other);
    other.slowStart = HOUR;
    yield* Effect.forkDetach(both.home.ask(RENT));
    yield* pass(other, both, 20_000);
    both.big = null;
    other.unreachable = true;
    yield* pass(other, both, 6 * MINUTE);
    assert.deepStrictEqual([other.file, other.loan()], [undefined, null]);
  }),
);

it.effect("one that is taken back while it starts is deleted", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    world.slowStart = 3 * MINUTE;
    yield* Effect.forkDetach(running.home.ask(RENT));
    yield* pass(world, running, MINUTE);
    yield* Effect.forkDetach(running.home.ask(STOP));
    yield* pass(world, running, MINUTE);
    assert.deepStrictEqual([world.loan(), world.file], [null, undefined]);
    yield* pass(world, running, 3 * MINUTE);
    assert.deepStrictEqual([world.loan(), world.started, world.containers.size], [null, 0, 0]);
  }),
);

it.effect("a container that is gone does not come back empty", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    yield* Effect.forkDetach(running.home.ask(RENT));
    yield* pass(world, running, MINUTE, true);
    // The machine restarted.
    for (const one of world.containers.values()) one.running = false;
    yield* pass(world, running, 90_000, true);
    assert.strictEqual(world.started, 1);
    assert.deepStrictEqual([world.loan(), world.containers.size, world.door, world.file], [null, 0, null, undefined]);
  }),
);

it.effect("when one side is gone, the other one goes on without it", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    // The machine that lends is off. Commands run at home again.
    const world = makeWorld();
    world.unreachable = true;
    const running = yield* begin(world);
    yield* Effect.forkDetach(running.home.ask(RENT));
    yield* pass(world, running, MINUTE, true);
    running.big = null;
    yield* pass(world, running, 3 * MINUTE, true);
    assert.isNotNull(world.door);
    yield* pass(world, running, 4 * MINUTE, true);
    assert.deepStrictEqual([world.door, world.file, world.loan()], [null, undefined, null]);
    // It cleans up when it is back.
    running.big = world.startBig();
    yield* pass(world, running, 20_000);
    assert.strictEqual(world.containers.size, 0);

    // The one that borrows is off. The container ends by itself, also if the lender's service is gone too.
    const other = makeWorld();
    const both = yield* begin(other);
    yield* Effect.forkDetach(both.home.ask({ ...RENT, hours: 2 }));
    yield* pass(other, both, MINUTE, true);
    other.offline.add("home");
    yield* TestClock.adjust("2 hours");
    yield* pass(other, both, 20_000);
    assert.deepStrictEqual([other.loan(), other.containers.size], [null, 0]);
  }),
);

it.effect("without the bucket, work under way goes on", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    yield* Effect.forkDetach(running.home.ask(RENT));
    yield* pass(world, running, MINUTE, true);
    world.offline = new Set(["home", "big"]);
    yield* pass(world, running, 20 * MINUTE, true);
    assert.strictEqual(world.containers.size, 1);
    assert.isNotNull(world.door);
    world.offline.clear();
    yield* pass(world, running, 2 * MINUTE, true);
    assert.strictEqual(world.containers.size, 1);
    assert.isNotNull(world.door);
  }),
);

it.effect("a machine that stops lending starts nothing anymore, also when it was about to", () =>
  Effect.gen(function* () {
    for (const how of ["off", "taken back", "busy", "over"] as const) {
      yield* TestClock.setTime(START);
      const world = makeWorld();
      const running = yield* begin(world);
      world.slowStart = how === "over" ? 2 * HOUR : 3 * MINUTE;
      yield* Effect.forkDetach(running.home.ask({ ...RENT, hours: 1 }));
      yield* pass(world, running, 30_000);
      assert.isNotNull(world.loan(), how);
      if (how === "off") world.lending = undefined;
      else if (how === "taken back") yield* Effect.forkDetach(running.home.ask(STOP));
      else if (how === "busy") world.overloaded = true;
      else yield* TestClock.adjust("2 hours");
      yield* pass(world, running, 6 * MINUTE);
      assert.strictEqual(world.started, 0, how);
      assert.strictEqual(world.containers.size, 0, how);
    }
  }),
);

it.effect("a lost answer to the lender does not end a container that is in use", () =>
  Effect.gen(function* () {
    for (const lose of ["before", "after"] as const) {
      yield* TestClock.setTime(START);
      const world = makeWorld();
      const running = yield* begin(world);
      yield* Effect.forkDetach(running.home.ask(RENT));
      while (world.loan() === null) yield* pause;
      // The next thing that it writes is how to reach the container.
      Object.assign(world, { lose, loser: "big" });
      yield* pass(world, running, 2 * MINUTE, true);
      assert.strictEqual(last(world).state, "ready", lose);
      assert.isNull(world.loan()!.problem, lose);
      assert.strictEqual([...world.containers.values()][0]?.hostKey, world.door!.hostKey, lose);
      if (lose === "after") assert.strictEqual(world.started, 1);
    }
  }),
);

it.effect("a lender without the bucket is used as long as it answers", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    yield* Effect.forkDetach(running.home.ask(RENT));
    yield* pass(world, running, MINUTE, true);
    world.offline.add("big");
    yield* pass(world, running, 20 * MINUTE, true);
    assert.isNotNull(world.door);
    world.offline.clear();
    yield* pass(world, running, 2 * MINUTE, true);
    assert.deepStrictEqual([world.containers.size, world.started], [1, 1]);
    assert.isNotNull(world.door);
    // Without either, commands run at home again.
    world.offline.add("big");
    world.unreachable = true;
    yield* pass(world, running, 7 * MINUTE, true);
    assert.deepStrictEqual([world.door, world.file], [null, undefined]);
  }),
);

it.effect("a machine that lends writes once a minute, and never over a request that just came in", () =>
  Effect.gen(function* () {
    for (let wait = 0; wait <= 60_000; wait += 10_000) {
      yield* TestClock.setTime(START);
      const world = makeWorld();
      const running = yield* begin(world);
      yield* pass(world, running, 5 * MINUTE);
      assert.isAtMost(world.writes.big, 6);
      assert.isAtLeast(world.writes.big, 5);
      // It reads, and then the request comes, and then it writes.
      world.slowBucket = 4000;
      yield* pass(world, running, wait);
      yield* Effect.forkDetach(running.home.ask(RENT));
      yield* pass(world, running, 2 * MINUTE, true);
      assert.strictEqual(last(world).state, "ready", String(wait));
    }
  }),
);

it.effect("nobody ends the loan of another, and one that never started does not stay", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    running.big = null;
    yield* running.home.own.create("big", { machine: "roamspace-000000aa", name: "x", image: "i", publicKey: "ssh-ed25519 A", until: START + HOUR, idleMinutes: 60 });
    yield* running.home.own.remove("roamspace-000000bb");
    assert.strictEqual(world.loan()!.machine, "roamspace-000000aa");
    yield* TestClock.adjust("2 hours");
    running.big = world.startBig();
    yield* pass(world, running, 20_000);
    assert.deepStrictEqual([world.loan(), world.started], [null, 0]);
  }),
);

it.effect("the time of a container counts from when it starts, not from when it is asked for", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    world.slowStart = 10 * MINUTE;
    yield* Effect.forkDetach(running.home.ask({ ...RENT, hours: 1 }));
    yield* pass(world, running, 12 * MINUTE, true);
    const [container] = world.containers.values();
    assert.isAtMost(container!.until, world.file!.until + 1000);
    // It also ends by itself when nobody comes.
    assert.strictEqual(container!.idleMinutes, 60);
  }),
);

it.effect("a slow answer of the bucket does not start a container twice, or end a new one", () =>
  Effect.gen(function* () {
    for (const slow of [4000, 9000, 14_000]) {
      yield* TestClock.setTime(START);
      const world = makeWorld();
      const running = yield* begin(world);
      world.slowBucket = slow;
      world.slowStart = 5000;
      yield* Effect.forkDetach(running.home.ask(RENT));
      yield* pass(world, running, 5 * MINUTE, true);
      assert.strictEqual(last(world).state, "ready", String(slow));
      assert.strictEqual(world.started, 1, String(slow));
      assert.strictEqual([...world.containers.values()][0]!.hostKey, world.door!.hostKey);
    }
  }),
);

it.effect("what ended by itself is deleted, also without the bucket", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    yield* Effect.forkDetach(running.home.ask({ ...RENT, hours: 1 }));
    yield* pass(world, running, MINUTE, true);
    world.offline = new Set(["home", "big"]);
    running.big = null;
    yield* TestClock.adjust("2 hours");
    assert.strictEqual(world.containers.size, 1);
    running.big = world.startBig();
    yield* pass(world, running, 10_000);
    assert.strictEqual(world.containers.size, 0);
  }),
);

it.effect("an update of the lender in between is told, because both ends must be the same", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    running.big = null;
    world.put(world.opened().replace(packageJson.version, "0.0.1"));
    const asked = { machine: "roamspace-000000aa", name: "x", image: "i", publicKey: "ssh-ed25519 A", from: "home" };
    const { big } = world.pool().lenders;
    const loan = { ...asked, until: START + HOUR, idleMinutes: 60, ready: null, problem: null };
    world.put(JSON.stringify({ lenders: { big: { ...big, loans: [loan] } } }));
    running.big = world.startBig();
    yield* pass(world, running, 20_000);
    assert.include(world.loan()!.problem, "updated");
    assert.strictEqual(world.started, 0);

    // Also if the request comes in just before the new version tells about itself.
    const other = makeWorld();
    const both = yield* begin(other);
    both.big = null;
    other.put(other.opened().replace(packageJson.version, "0.0.1"));
    other.onWrite = () => {
      const { big: known } = other.pool().lenders;
      other.put(JSON.stringify({ lenders: { big: { ...known, loans: [loan] } } }));
      other.etag += 1;
    };
    both.big = other.startBig();
    yield* pass(other, both, 30_000);
    assert.include(other.loan()!.problem, "updated");
    assert.strictEqual(other.started, 0);
  }),
);

it.effect("a restarted service still takes its machine out of the list", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    running.big = world.startBig();
    yield* pass(world, running, 10_000);
    // The command could not do it.
    world.offline.add("big");
    world.lending = undefined;
    yield* pass(world, running, 20_000);
    assert.isDefined(world.pool().lenders.big);
    world.offline.clear();
    yield* pass(world, running, 20_000);
    assert.deepStrictEqual(world.pool().lenders, {});
  }),
);

it.effect("a machine that stops lending deletes what is there, also without the bucket", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const world = makeWorld();
    const running = yield* begin(world);
    yield* Effect.forkDetach(running.home.ask(RENT));
    yield* pass(world, running, MINUTE, true);
    world.lending = undefined;
    world.offline.add("big");
    yield* pass(world, running, 10_000, true);
    assert.strictEqual(world.containers.size, 0);
    // It takes back its offer when it can. And then asks nothing anymore, neither the bucket nor Docker.
    world.offline.clear();
    yield* pass(world, running, 20_000);
    assert.deepStrictEqual(world.pool().lenders, {});
    const { big } = world.calls;
    yield* pass(world, running, 10 * MINUTE);
    assert.strictEqual(world.calls.big, big);
    world.lending = { address: "100.1.1.1" };
    yield* pass(world, running, 20_000);
    assert.deepStrictEqual(world.pool().lenders.big!.loans, []);
    assert.isAbove(world.calls.big, big);
  }),
);

it.effect("believes nothing in the list of machines that lend from someone without the save key", () =>
  Effect.gen(function* () {
    let text = "";
    const pool = makePool({ readShared: () => Effect.sync(() => ({ text, etag: "1" })), writeShared: (_key, next) => Effect.sync(() => ((text = next), true)) }, Effect.succeed(KEY));
    const lenders = { lenders: {} };
    // As it was up to 0.30.0, with another key, and what the same key encrypted for something else.
    for (const wrong of [JSON.stringify(lenders), seal("another key", JSON.stringify(lenders), "lending"), seal(KEY, JSON.stringify(lenders))]) {
      text = wrong;
      for (const use of [pool.read, pool.change("big", () => undefined), pool.change("big", (known) => known)]) assert.include((yield* Effect.flip(use)).message, "The list of machines that lend is unreadable.");
      assert.strictEqual(text, wrong);
    }
    text = seal(KEY, JSON.stringify(lenders), "lending");
    assert.deepStrictEqual(yield* pool.read, lenders);
  }),
);
