/** The message when a workspace is no longer saved: who sends it, and that each is sent once. With a stand-in for the address. */
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { type AllSaid, makeMachines, type Said } from "../src/machines.ts";
import { type Kept, makeNotify, makeWatch, MESSAGES, wrongAddress } from "../src/notify.ts";
import { StorageUnavailableError } from "../src/Records.ts";
import { type Objects, recordsOn } from "./storage.ts";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-31T12:00:00Z");
const TOPIC = "https://ntfy.example.com/topic";

it("takes https, and http only on the tailnet or the local network", () => {
  for (const one of [TOPIC, "http://192.168.1.4:8080/a", "http://100.101.2.3/a", "http://my-server/a", "http://nas.example.ts.net/a", "http://nas.local/a", "http://[fd7a:115c:a1e0::1]/a"]) assert.isUndefined(wrongAddress(one), one);
  for (const one of ["topic", "ftp://nas/a", "http://ntfy.sh/a", "http://100.200.2.3/a", "http://10.example.com/a", "http://localhost/a", "http://127.0.0.1/a", "https://me:secret@ntfy.sh/a"]) assert.isString(wrongAddress(one), one);
});

/** Machines that look once a minute, with one storage and one phone. */
const world = Effect.gen(function* () {
  yield* TestClock.setTime(NOW);
  const objects: Objects = new Map<string, Uint8Array>();
  const now = { storage: true, phone: true };
  const phone: string[] = [];
  const records = recordsOn(objects);
  const down = new StorageUnavailableError({ detail: "no answer", rejected: false });
  const [notify, machines] = [makeNotify(records), makeMachines(records)];
  yield* notify.set(TOPIC);
  interface Machine {
    isOn: boolean;
    /** It reaches the storage and the phone. */
    isOnline: boolean;
    /** Its saves work. */
    saves: boolean;
    /** Its disk takes nothing. */
    isReadOnly: boolean;
    workspaces: string[];
    file: Kept | undefined;
    watch: ReturnType<typeof makeWatch>;
  }
  const all = new Map<string, Machine>();
  /** Null for one without a first save. */
  const savedAt = new Map<string, number | null>();
  const recordOf = (machine: string, name: string) => {
    const at = savedAt.get(name)!;
    return { machine, state: "active", savedAt: at === null ? null : new Date(at).toISOString() } as never;
  };
  const reaches = (name: string) => now.storage && all.get(name)!.isOnline;
  /** The storage, as this machine sees it. */
  const sharedOf = (name: string) => {
    const reached = <A>(ask: Effect.Effect<A>) => Effect.suspend((): Effect.Effect<A, StorageUnavailableError> => (reaches(name) ? ask : Effect.fail(down)));
    return { readShared: (key: string) => reached(records.readShared(key)), writeShared: (...of: Parameters<typeof records.writeShared>) => reached(records.writeShared(...of)) };
  };
  const start = (name: string) => {
    const machine = all.get(name)!;
    machine.watch = makeWatch({
      ...{ here: name, notify: makeNotify(sharedOf(name)), said: makeMachines(sharedOf(name)).read },
      all: Effect.sync(() => ({ missing: reaches(name) ? null : "no answer", workspaces: [...all].flatMap(([on, one]) => one.workspaces.map((workspace) => ({ record: recordOf(on, workspace) }))) })),
      load: Effect.sync(() => machine.file),
      keep: (kept) => Effect.sync(() => void (machine.isReadOnly || (machine.file = kept))),
      send: (address, text) => (now.phone && machine.isOnline ? Effect.sync(() => void phone.push(`${address} ${text}`)) : Effect.fail(new Error("no answer"))),
    });
  };
  const add = (name: string, ...workspaces: string[]) => {
    const machine = { isOn: true, isOnline: true, saves: true, isReadOnly: false, workspaces, file: undefined } as unknown as Machine;
    all.set(name, machine);
    for (const one of workspaces) savedAt.set(one, NOW);
    start(name);
    return machine;
  };
  /** Each saves, looks, and says how it is, as the service does. */
  const pass = Effect.fnUntraced(function* (minutes: number) {
    for (let i = 0; i < minutes; i += 1) {
      yield* TestClock.adjust("1 minute");
      const at = yield* Clock.currentTimeMillis;
      for (const [name, one] of all) {
        if (!one.isOn) continue;
        if (one.saves && reaches(name)) for (const workspace of one.workspaces) savedAt.set(workspace, at);
        yield* one.watch(one.workspaces.map((workspace) => ({ name: workspace, owned: reaches(name), container: "running" as const, record: reaches(name) ? recordOf(name, workspace) : undefined })));
        const said: Said = { at, version: "1.0.0", problems: [], waits: [] };
        if (reaches(name)) yield* machines.set(name, said);
      }
    }
    return phone.splice(0).map((text) => text.replace(`${TOPIC} `, ""));
  });
  return { now, add, start, pass, notify, objects, machines, savedAt };
});
const { lost, back } = MESSAGES;

it.effect("a machine tells once that a workspace is not saved, and once that it is again, also alone", () =>
  Effect.gen(function* () {
    const { add, pass, notify } = yield* world;
    const home = add("home", "demo", "lab");
    assert.deepStrictEqual(yield* pass(60), []);
    home.saves = false;
    assert.deepStrictEqual(yield* pass(44), []);
    assert.deepStrictEqual(yield* pass(200), [lost]);
    home.saves = true;
    assert.deepStrictEqual(yield* pass(120), [back]);
    // And again the next time.
    home.saves = false;
    assert.deepStrictEqual(yield* pass(60), [lost]);
    yield* notify.set(null);
    // It hears that within five minutes.
    yield* pass(5);
    home.saves = true;
    assert.deepStrictEqual(yield* pass(120), []);
    assert.isUndefined(home.file);
  }),
);

it.effect("with a disk that is read-only, it does not tell it again each minute, nor after a restart, and still tells when all is well", () =>
  Effect.gen(function* () {
    const { add, pass, start } = yield* world;
    const home = add("home", "demo");
    yield* pass(10);
    Object.assign(home, { saves: false, isReadOnly: true });
    assert.deepStrictEqual(yield* pass(120), [lost]);
    assert.isNull(home.file!.toldAt);
    start("home");
    assert.deepStrictEqual(yield* pass(120), []);
    // Someone restarts the machine, which solves it.
    Object.assign(home, { saves: true, isReadOnly: false });
    start("home");
    assert.deepStrictEqual(yield* pass(60), [back]);
  }),
);

it.effect("while the storage does not answer, each machine tells it once, also one without a workspace, and one of them that all is well", () =>
  Effect.gen(function* () {
    const { add, pass, start, now } = yield* world;
    add("home", "demo");
    add("office", "lab");
    add("spare");
    yield* pass(10);
    now.storage = false;
    assert.deepStrictEqual(yield* pass(300), [lost, lost, lost]);
    // Its service starts again meanwhile.
    start("home");
    assert.deepStrictEqual(yield* pass(100), []);
    now.storage = true;
    assert.deepStrictEqual(yield* pass(200), [back]);
  }),
);

it.effect("another machine tells it if the one with the storage and the only workspace is off", () =>
  Effect.gen(function* () {
    const { add, pass, now } = yield* world;
    const first = add("first", "demo");
    add("lends");
    yield* pass(120);
    now.storage = first.isOn = false;
    assert.deepStrictEqual(yield* pass(24 * 60), [lost]);
    now.storage = first.isOn = true;
    assert.deepStrictEqual(yield* pass(60), [back]);
  }),
);

it.effect("a workspace that never had a first save counts too", () =>
  Effect.gen(function* () {
    const { add, pass, savedAt } = yield* world;
    const home = add("home");
    yield* pass(120);
    home.saves = false;
    home.workspaces.push("new");
    savedAt.set("new", null);
    assert.deepStrictEqual(yield* pass(40), []);
    assert.deepStrictEqual(yield* pass(120), [lost]);
    home.saves = true;
    assert.deepStrictEqual(yield* pass(60), [back]);
  }),
);

it.effect("a workspace that starts from an old save, or goes back to one, first gets the time for a new save", () =>
  Effect.gen(function* () {
    const { add, pass, savedAt } = yield* world;
    const home = add("home");
    yield* pass(300);
    // It was released hours ago.
    home.saves = false;
    home.workspaces.push("demo");
    savedAt.set("demo", NOW);
    assert.deepStrictEqual(yield* pass(30), []);
    home.saves = true;
    assert.deepStrictEqual(yield* pass(120), []);
    home.saves = false;
    savedAt.set("demo", NOW - 24 * 60 * MINUTE);
    assert.deepStrictEqual(yield* pass(30), []);
    home.saves = true;
    assert.deepStrictEqual(yield* pass(60), []);
  }),
);

it.effect("a machine that was without a connection does not tell again what another one told already", () =>
  Effect.gen(function* () {
    const { add, pass } = yield* world;
    const laptop = add("laptop", "demo");
    add("home", "lab");
    yield* pass(10);
    laptop.isOnline = false;
    assert.deepStrictEqual(yield* pass(122), [lost]);
    laptop.isOnline = true;
    assert.deepStrictEqual(yield* pass(60), [back]);
  }),
);

it.effect("one of the others tells about a silent machine, and it tells itself once its workspaces are saved again", () =>
  Effect.gen(function* () {
    const { add, pass, start } = yield* world;
    const laptop = add("laptop", "demo");
    add("home", "lab");
    // It only lends. That it is off is no reason for a message.
    const spare = add("spare");
    yield* pass(10);
    spare.isOn = false;
    laptop.isOn = false;
    assert.deepStrictEqual(yield* pass(44), []);
    assert.deepStrictEqual(yield* pass(24 * 60), [lost]);
    // It is on, and its first save takes a while.
    Object.assign(laptop, { isOn: true, saves: false });
    start("laptop");
    assert.deepStrictEqual(yield* pass(20), []);
    laptop.saves = true;
    assert.deepStrictEqual(yield* pass(60), [back]);
  }),
);

it.effect("a machine that saved after it last wrote, and then went off, gives one message and no more", () =>
  Effect.gen(function* () {
    // A machine that has nothing new to say writes every ten minutes.
    for (let later = 0; later <= 10; later += 1) {
      const { add, pass, savedAt } = yield* world;
      const laptop = add("laptop", "demo");
      add("home", "lab");
      add("office", "docs");
      yield* pass(10);
      laptop.isOn = false;
      savedAt.set("demo", (yield* Clock.currentTimeMillis) + later * MINUTE);
      assert.deepStrictEqual(yield* pass(44 + later), []);
      assert.deepStrictEqual(yield* pass(5 * 60), [lost], `${later}`);
      laptop.isOn = true;
      assert.deepStrictEqual(yield* pass(60), [back]);
    }
  }),
);

it.effect("all are saved again once the workspaces of a lost machine go on elsewhere", () =>
  Effect.gen(function* () {
    const { add, pass } = yield* world;
    const [laptop, home] = [add("laptop", "demo"), add("home", "lab")];
    add("office");
    yield* pass(10);
    laptop.isOn = false;
    assert.deepStrictEqual(yield* pass(90), [lost]);
    // Another one with a problem that ends meanwhile does not make all well.
    home.saves = false;
    assert.deepStrictEqual(yield* pass(60), [lost]);
    home.saves = true;
    assert.deepStrictEqual(yield* pass(60), []);
    // The next one there is a new problem, although the laptop is still off.
    home.saves = false;
    assert.deepStrictEqual(yield* pass(60), [lost]);
    home.saves = true;
    assert.deepStrictEqual(yield* pass(60), []);
    home.workspaces.push(...laptop.workspaces.splice(0));
    assert.deepStrictEqual(yield* pass(60), [back]);
  }),
);

it.effect("a machine that slept does not tell it, because it saves again in a moment", () =>
  Effect.gen(function* () {
    const { add, pass } = yield* world;
    const home = add("home", "demo");
    yield* pass(10);
    yield* TestClock.adjust("8 hours");
    home.saves = false;
    assert.deepStrictEqual(yield* pass(30), []);
    home.saves = true;
    assert.deepStrictEqual(yield* pass(60), []);
  }),
);

it.effect("a message that does not get through is tried again", () =>
  Effect.gen(function* () {
    const { add, pass, now } = yield* world;
    const [laptop, home] = [add("laptop", "demo"), add("home", "lab")];
    yield* pass(10);
    now.phone = false;
    laptop.isOn = false;
    home.saves = false;
    assert.deepStrictEqual(yield* pass(120), []);
    now.phone = true;
    assert.deepStrictEqual(yield* pass(10), [lost, lost]);
    now.phone = false;
    home.workspaces.push(...laptop.workspaces.splice(0));
    home.saves = true;
    assert.deepStrictEqual(yield* pass(60), []);
    now.phone = true;
    assert.deepStrictEqual(yield* pass(10), [back]);
  }),
);

it.effect("the storage has only the address, names and times", () =>
  Effect.gen(function* () {
    const { add, pass, objects, machines } = yield* world;
    add("home", "demo").saves = false;
    yield* pass(60);
    const { told, ...rest } = JSON.parse(new TextDecoder().decode(objects.get("notify.json")!));
    assert.deepStrictEqual([rest, Object.keys(told), told.home.by], [{ address: TOPIC, isOpen: true, wellAt: 0 }, ["home"], "home"]);
    assert.deepStrictEqual(Object.keys((yield* machines.read) satisfies AllSaid), ["home"]);
  }),
);
