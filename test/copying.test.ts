/** The second copy, with both storages in memory. test/restic.test.ts does it with real saves. */
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";

import { copyBack, copyStorage, type Every, GONE, GRACE_DAYS, isDue, makePrimaries, OLDER, PLACES, switchPlace, takePrimariesAlong } from "../src/copying.ts";
import { StorageUnavailableError } from "../src/Records.ts";
import { bytesOf, type Objects, recordsOn, textIn } from "./storage.ts";

const DEMO = "00000000-0000-4000-8000-00000000000d";
const SITE = "00000000-0000-4000-8000-00000000000e";
const SOURCE = "https://s3.example.com/b/p";

let count = 0;
const put = (objects: Objects, folder: string, value: object) => {
  const text = JSON.stringify({ ...value, count: (count += 1) });
  const name = NodeCrypto.createHash("sha256").update(text).digest("hex");
  const key = `${folder}${folder.endsWith("data/") ? `${name.slice(0, 2)}/` : ""}${name}`;
  objects.set(key, bytesOf(text));
  return key;
};
/** As restic keeps them: a save needs its index, which needs its data. */
const saves = (objects: Objects, name: string, workspace: string) => {
  const folder = `saves-${workspace}/`;
  const record = (more: object) =>
    objects.set(`workspaces/${name}.json`, bytesOf(JSON.stringify({ version: 2, workspace, epoch: 1, claim: "c", machine: "m", image: "i:1", state: "active", snapshot: null, savedAt: null, ...more })));
  const made: Array<{ data: string; index: string; id: string }> = [];
  return {
    record,
    init: () => {
      objects.set(`${folder}config`, bytesOf(`config ${(count += 1)}`));
      put(objects, `${folder}keys/`, {});
      record({});
    },
    save: (savedAt: string | null = null) => {
      const data = put(objects, `${folder}data/`, {});
      const index = put(objects, `${folder}index/`, { needs: [data] });
      const id = put(objects, `${folder}snapshots/`, { needs: [data] }).split("/").at(-1)!;
      made.push({ data, index, id });
      record({ snapshot: id, savedAt });
    },
    /** The oldest goes. What the others need of it is in new files, and the last file goes last. */
    thin: () => {
      const { id } = made.shift()!;
      objects.delete(`${folder}snapshots/${id}`);
      const data = put(objects, `${folder}data/`, {});
      put(objects, `${folder}index/`, { needs: [data, ...made.map((one) => one.data)] });
      const gone = [...objects.keys()].filter((key) => key.startsWith(`${folder}index/`) && !textIn(objects, key)!.includes(data));
      for (const key of gone) objects.delete(key);
      const needed = made.map((one) => one.data);
      for (const key of [...objects.keys()]) if (key.startsWith(`${folder}data/`) && key !== data && !needed.includes(key)) objects.delete(key);
    },
    delete: () => {
      for (const key of [...objects.keys()]) if (/\/(?:snapshots|index|data)\//u.test(key) && key.startsWith(folder)) objects.delete(key);
      record({ state: "deleted" });
    },
  };
};
/** Every save that a record names is there with all that it needs, and no index names what is gone. */
const mustBeWhole = (objects: Objects, label: string) => {
  for (const key of objects.keys()) {
    const name = /^workspaces\/(.*)\.json$/u.exec(key)?.[1];
    if (name !== undefined) {
      const { state, workspace, snapshot } = JSON.parse(textIn(objects, key)!);
      if (state !== "active" || snapshot === null) continue;
      for (const needed of ["config", `snapshots/${snapshot}`]) assert.isDefined(objects.get(`saves-${workspace}/${needed}`), `${label}: ${name} has ${needed}`);
    }
    if (/\/(?:index|snapshots)\//u.test(key)) for (const needed of JSON.parse(textIn(objects, key)!).needs) assert.isDefined(objects.get(needed), `${label}: ${key} needs ${needed}`);
  }
};
const plain = (objects: Objects) =>
  Object.fromEntries([...objects.keys()].filter((key) => !key.startsWith(OLDER) && ![PLACES, GONE, "copies.json", "settings/copies.json", "machines.json", "update.json"].includes(key)).sort().map((key) => [key, textIn(objects, key)]));
const copy = (from: Objects, to: Objects, more: Partial<Parameters<typeof copyStorage>[0]> = {}) =>
  copyStorage({ from: recordsOn(from), to: recordsOn(to), source: SOURCE, ...more });
const begun = () => {
  const from: Objects = new Map<string, Uint8Array>();
  const [demo, site] = [saves(from, "demo", DEMO), saves(from, "site", SITE)];
  for (const one of [demo, site]) {
    one.init();
    one.save();
    one.save();
  }
  from.set("saves/config", bytesOf("proves the save key"));
  from.set("images/config", bytesOf("config of the images"));
  put(from, "images/snapshots/", { needs: [put(from, "images/data/", {})] });
  from.set("keep.json", bytesOf("{}"));
  from.set("budgets/boat.json", bytesOf("{}"));
  // After a move of the storage, the messages have to go on.
  from.set("notify.json", bytesOf("{}"));
  return { from, to: new Map<string, Uint8Array>() as Objects, demo, site };
};
/** Until the copy follows what went from the storage. */
const week = TestClock.adjust(`${GRACE_DAYS} days`);
/** Runs `act` around the request with number `at` of both sides. Undefined once there are fewer. */
const atStep = (from: Objects, to: Objects, at: number, act: (ask: Effect.Effect<any>) => Effect.Effect<any>) =>
  Effect.gen(function* () {
    let steps = 0;
    const external = <A>(ask: Effect.Effect<A>): Effect.Effect<A> => Effect.suspend(() => ((steps += 1) - 1 === at ? act(ask) : ask));
    const done = yield* Effect.exit(copyStorage({ from: recordsOn(from, external), to: recordsOn(to, external), source: SOURCE }));
    return steps > at ? done : undefined;
  });

it.effect("a copy has all, a second one only what is new, and messages of the moment stay out", () =>
  Effect.gen(function* () {
    const { from, to, demo } = begun();
    from.set(`saves-${DEMO}/locks/${"a".repeat(64)}`, bytesOf("who works there now"));
    from.set("relay/1/in", bytesOf("a message"));
    for (const key of ["copies.json", "settings/copies.json", "machines.json", "update.json", "moved.json"]) from.set(key, bytesOf("{}"));
    const first = yield* copy(from, to);
    assert.deepStrictEqual([first.workspaces, first.problems, first.added], [2, [], first.size]);
    const { [`saves-${DEMO}/locks/${"a".repeat(64)}`]: _lock, "relay/1/in": _message, "moved.json": _moved, ...all } = plain(from);
    assert.deepStrictEqual(plain(to), all);
    for (const key of ["copies.json", "settings/copies.json", "machines.json", "update.json"]) assert.isUndefined(to.get(key));
    assert.deepStrictEqual(JSON.parse(textIn(to, PLACES)!), { from: [SOURCE], copy: { until: first.until } });
    assert.strictEqual((yield* copy(from, to)).added, 0);
    demo.save();
    const next = yield* copy(from, to);
    assert.isAbove(next.added, 0);
    assert.isBelow(next.added, next.size / 2);
    // A copy of the copy also says where it came from first.
    const third: Objects = new Map<string, Uint8Array>();
    yield* copy(to, third, { source: "second" });
    assert.deepStrictEqual(JSON.parse(textIn(third, PLACES)!).from, [SOURCE, "second"]);
  }),
);

it.effect("a copy says until when it has the work of each workspace", () =>
  Effect.gen(function* () {
    const { from, to, demo, site } = begun();
    const [first, second] = ["2026-12-30T02:00:00.000Z", "2026-12-31T02:00:00.000Z"];
    demo.save(first);
    assert.deepStrictEqual((yield* copy(from, to)).saved, { demo: Date.parse(first) });
    demo.save(second);
    site.save(second);
    // What the copy cannot get stays as it was there.
    const damaged = [...from.keys()].find((key) => key.startsWith(`saves-${DEMO}/data/`) && to.get(key) === undefined)!;
    from.get(damaged)![3]! ^= 1;
    const { problems, saved } = yield* copy(from, to);
    assert.lengthOf(problems, 1);
    assert.deepStrictEqual(saved, { demo: Date.parse(first), site: Date.parse(second) });
    site.delete();
    yield* copy(from, to);
    yield* week;
    assert.deepStrictEqual((yield* copy(from, to)).saved, { demo: Date.parse(first) });
  }),
);

it.effect("whoever can only write in the bucket takes nothing from the copy for a week", () =>
  Effect.gen(function* () {
    const { from, to, demo, site } = begun();
    yield* copy(from, to);
    const [record, all] = [textIn(to, "workspaces/site.json"), [...to.keys()].filter((key) => key.startsWith("saves-"))];
    const mustHaveAll = (label: string) => {
      for (const key of all) assert.isDefined(to.get(key), `${label}: ${key}`);
      mustBeWhole(to, label);
    };
    // One that says it was deleted, and one of which only the last save is left.
    site.delete();
    demo.thin();
    // A server takes these for other names, such as `saves-`, `gone.json` and `workspaces/`.
    const strange = [`%73aves-${DEMO}/config`, "%67one.json", "%77orkspaces/demo.json", `settings/../saves-${DEMO}/config`, `settings/%2e%2e/saves-${DEMO}/config`, "settings//x", "a b.json"];
    for (const key of strange) from.set(key, bytesOf("garbage"));
    for (let day = 0; day < GRACE_DAYS; day += 1) {
      yield* copy(from, to);
      mustHaveAll(`day ${day}`);
      for (const key of strange) assert.isUndefined(to.get(key), key);
      // So that the copy can be used as it is.
      assert.strictEqual(textIn(to, "workspaces/site.json"), record);
      yield* TestClock.adjust("1 day");
    }
    yield* copy(from, to);
    for (const key of strange) from.delete(key);
    assert.deepStrictEqual(plain(to), plain(from));
    assert.deepStrictEqual(JSON.parse(textIn(to, GONE)!), {});

    // What came back in time has a whole week again.
    const key = [...from.keys()].find((one) => one.startsWith(`saves-${DEMO}/keys/`))!;
    const bytes = from.get(key)!;
    from.delete(key);
    yield* copy(from, to);
    yield* TestClock.adjust("6 days");
    from.set(key, bytes);
    yield* copy(from, to);
    from.delete(key);
    yield* TestClock.adjust("6 days");
    yield* copy(from, to);
    assert.isDefined(to.get(key));
  }),
);

it.effect("a copy that stops at any moment has each save that its records name, and goes on from there", () =>
  Effect.gen(function* () {
    for (const isFirst of [true, false])
      for (const when of ["before", "after"])
        for (let at = 0; ; at += 1) {
          const { from, to, demo, site } = begun();
          if (!isFirst) {
            yield* copy(from, to);
            demo.save();
            demo.thin();
            site.delete();
            // So that this one removes what went.
            yield* copy(from, to);
            yield* week;
          }
          const label = `${isFirst ? "first" : "later"}, ${when} ${at}`;
          if ((yield* atStep(from, to, at, (ask) => (when === "before" ? Effect.interrupt : Effect.andThen(ask, Effect.interrupt)))) === undefined) {
            assert.isAbove(at, 30);
            break;
          }
          mustBeWhole(to, label);
          // Nobody takes a first one that broke off for a whole one.
          const has = textIn(to, PLACES);
          if (isFirst && has !== undefined && at < 30) assert.isNull(JSON.parse(has).copy.until, label);
          yield* copy(from, to);
          mustBeWhole(to, label);
          yield* week;
          yield* copy(from, to);
          mustBeWhole(to, label);
          assert.deepStrictEqual(plain(to), plain(from), label);
        }
  }),
);

it.effect.each(["a save", "the deletion of old saves", "the deletion of a workspace"])("%s at any moment leaves the copy whole", (what) =>
  Effect.gen(function* () {
    for (let at = 0; ; at += 1) {
      const { from, to, demo } = begun();
      yield* copy(from, to);
      demo.save();
      const act = { "a save": demo.save, "the deletion of old saves": demo.thin, "the deletion of a workspace": demo.delete }[what]!;
      const done = yield* atStep(from, to, at, (ask) => Effect.andThen(Effect.sync(act), ask));
      if (done === undefined) return assert.isAbove(at, 30);
      assert.isTrue(Exit.isSuccess(done) && done.value.problems.length === 0, `${at}`);
      mustBeWhole(to, `${at}`);
      yield* copy(from, to);
      mustBeWhole(to, `${at}`);
      yield* week;
      yield* copy(from, to);
      assert.deepStrictEqual(plain(to), plain(from), `${at}`);
    }
  }),
);

it.effect("a storage that is empty, that lost saves or that was set up again takes nothing from the copy", () =>
  Effect.gen(function* () {
    const { from, to } = begun();
    yield* copy(from, to);
    const before = plain(to);
    const lost = new Map<string, Uint8Array>();
    yield* copy(lost, to);
    assert.deepStrictEqual(plain(to), before);
    for (const key of ["saves/config", "images/config"]) lost.set(key, from.get(key)!);
    yield* copy(lost, to);
    assert.deepStrictEqual(plain(to), before);

    // Its record is still there, and the last save is not, as after step 3 of "Damaged saves" in the guide.
    for (const key of [...from.keys()]) if (key.startsWith(`saves-${DEMO}/`)) from.delete(key);
    assert.deepStrictEqual((yield* copy(from, to)).problems, ["demo: the storage does not have its last save"]);
    assert.deepStrictEqual(plain(to), before);
    // Then it has new saves, with another config.
    const again = saves(from, "demo", DEMO);
    again.init();
    again.save();
    // Beside the older ones, neither could be read. So it waits, and says it.
    const [problem, ...others] = (yield* copy(from, to)).problems;
    assert.include(problem, `demo: its saves in the storage were made anew. This copy keeps the older ones until 1970-01-0${GRACE_DAYS + 1}`);
    assert.deepStrictEqual(others, []);
    assert.deepStrictEqual(plain(to), before);
    yield* week;
    assert.deepStrictEqual((yield* copy(from, to)).problems, []);
    assert.deepStrictEqual(plain(to), plain(from));
  }),
);

it.effect("a deleted workspace goes from the copy, also if its name is in use again, and not while it is being deleted", () =>
  Effect.gen(function* () {
    const has = (objects: Objects, workspace: string) => [...objects.keys()].some((key) => key.startsWith(`saves-${workspace}/snapshots/`));
    const { from, to, demo, site } = begun();
    yield* copy(from, to);
    site.record({ state: "deleting" });
    yield* copy(from, to);
    assert.isTrue(has(to, SITE));
    site.delete();
    demo.delete();
    const next = saves(from, "demo", "00000000-0000-4000-8000-00000000000f");
    next.init();
    next.save();
    assert.strictEqual((yield* copy(from, to)).workspaces, 1);
    assert.deepStrictEqual([has(to, SITE), has(to, DEMO)], [true, true]);
    yield* week;
    yield* copy(from, to);
    assert.deepStrictEqual([has(to, SITE), has(to, DEMO)], [false, false]);
    assert.deepStrictEqual(plain(to), plain(from));
  }),
);

it.effect("whoever changes only the small files in the bucket takes nothing from the copy for a week", () =>
  Effect.gen(function* () {
    const at = "workspaces/demo.json";
    for (const change of [{ state: "deleted" }, { state: "deleted", workspace: "00000000-0000-4000-8000-0000000000ff" }, { state: "saved", snapshot: null }]) {
      const { from, to } = begun();
      from.set("secrets.json", bytesOf("the logins"));
      from.set("settings/keep.json", bytesOf("the choice"));
      yield* copy(from, to);
      const before = textIn(to, at)!;
      from.set(at, bytesOf(JSON.stringify({ ...JSON.parse(before), ...change })));
      for (const key of ["secrets.json", "settings/keep.json"]) from.set(key, bytesOf("{}"));
      const label = JSON.stringify(change);
      const first = new Date(yield* Clock.currentTimeMillis).toISOString().slice(0, 10);
      for (let day = 0; day < GRACE_DAYS; day += 1) {
        yield* copy(from, to);
        assert.strictEqual(textIn(to, at), before, `${label}, day ${day}`);
        for (const [key, text] of [["secrets.json", "the logins"], ["settings/keep.json", "the choice"]]) assert.strictEqual(textIn(to, `${OLDER}${first}/${key}`), text);
        mustBeWhole(to, label);
        yield* TestClock.adjust("1 day");
      }
      yield* copy(from, to);
      assert.notStrictEqual(textIn(to, at), before, label);
      yield* TestClock.adjust("8 days");
      yield* copy(from, to);
      assert.deepStrictEqual([...to.keys()].filter((key) => key.startsWith(OLDER)), []);
    }
  }),
);

it.effect("a config that changes during the copy does not get in", () =>
  Effect.gen(function* () {
    const { from, to, demo } = begun();
    yield* copy(from, to);
    const key = `saves-${DEMO}/config`;
    const config = textIn(from, key);
    for (let at = 0; ; at += 1) {
      demo.save();
      from.set(key, bytesOf(config!));
      const done = yield* atStep(from, to, at, (ask) => Effect.andThen(Effect.sync(() => from.set(key, bytesOf("garbage"))), ask));
      assert.strictEqual(textIn(to, key), config, `${at}`);
      if (done === undefined) return assert.isAbove(at, 30);
    }
  }),
);

it.effect("a damaged file never gets in the copy, and only holds up its own workspace", () =>
  Effect.gen(function* () {
    const { from, to, demo, site } = begun();
    yield* copy(from, to);
    const before = textIn(to, "workspaces/demo.json");
    demo.save();
    site.save();
    const damaged = [...from.keys()].find((key) => key.startsWith(`saves-${DEMO}/data/`) && to.get(key) === undefined)!;
    from.get(damaged)![3]! ^= 1;
    const { problems } = yield* copy(from, to);
    assert.lengthOf(problems, 1);
    assert.isTrue(problems[0]!.startsWith(`demo: ${damaged} is damaged in the storage.`), problems[0]);
    assert.isUndefined(to.get(damaged));
    assert.strictEqual(textIn(to, "workspaces/demo.json"), before);
    assert.strictEqual(textIn(to, "workspaces/site.json"), textIn(from, "workspaces/site.json"));
    mustBeWhole(to, "damaged");
  }),
);

it.effect("it never writes over another storage, or one that is in use, and says it if there is no room", () =>
  Effect.gen(function* () {
    const { from, to } = begun();
    const other = begun().from;
    const refused = (target: Objects, more = {}) =>
      Effect.gen(function* () {
        const before = plain(target);
        const { message } = yield* Effect.flip(copy(from, target, more));
        assert.deepStrictEqual(plain(target), before);
        return message;
      });
    assert.include(yield* refused(other), "has the saves of another storage");
    assert.include(yield* refused(to, { room: 10 }), "There is no room for it");
    yield* copy(from, to, { source: "another" });
    assert.include(yield* refused(to), "has the saves of another storage");
    // `setup` writes this when it becomes the storage.
    to.set(PLACES, bytesOf(JSON.stringify({ from: [SOURCE], copy: null })));
    assert.include(yield* refused(to), "or is one that is in use");
    // Someone copied the folder of this storage by hand.
    other.delete(PLACES);
    yield* copy(from, other, { isKnown: true });
    yield* week;
    yield* copy(from, other);
    assert.deepStrictEqual(plain(other), plain(from));
  }),
);

it.effect("a copy of some workspaces has those and all small files, and what it has of others goes after a week, whenever it stops", () =>
  Effect.gen(function* () {
    const has = (objects: Objects, workspace: string) => [...objects.keys()].filter((key) => key.startsWith(`saves-${workspace}/`)).length;
    for (let at = 0; ; at += 1) {
      const { from, to, demo, site } = begun();
      const first = yield* copy(from, to, { only: ["demo"] });
      assert.deepStrictEqual([first.workspaces, first.problems], [1, []]);
      assert.deepStrictEqual([has(to, SITE), textIn(to, "workspaces/site.json"), textIn(to, "keep.json")], [0, undefined, "{}"]);
      assert.isAbove(has(to, DEMO), 0);
      assert.strictEqual((yield* copy(from, to)).workspaces, 2);
      const all = has(to, SITE);
      // From now on only demo again. Of site, the work until then stays for the week.
      yield* copy(from, to, { only: ["demo"] });
      demo.save();
      site.save();
      yield* TestClock.adjust("6 days");
      yield* copy(from, to, { only: ["demo"] });
      assert.strictEqual(has(to, SITE), all);
      yield* TestClock.adjust("1 day");
      let steps = 0;
      const external = <A>(ask: Effect.Effect<A>): Effect.Effect<A> => Effect.suspend(() => ((steps += 1) - 1 === at ? Effect.interrupt : ask));
      yield* Effect.exit(copyStorage({ from: recordsOn(from), to: recordsOn(to, external), source: SOURCE, only: ["demo"] }));
      mustBeWhole(to, `${at}`);
      yield* copy(from, to, { only: ["demo"] });
      assert.deepStrictEqual([has(to, SITE), textIn(to, "workspaces/site.json"), JSON.parse(textIn(to, GONE)!)], [0, undefined, {}], `${at}`);
      // And it can come back.
      yield* copy(from, to);
      assert.deepStrictEqual(plain(to), plain(from), `${at}`);
      if (steps <= at) return assert.isAbove(at, 30);
    }
  }),
);

it("a copy is made each hour, or each night by the clock of the machine, or only when someone asks", () => {
  const at = (text: string) => new Date(text).getTime();
  const state = (until: string | null, every: Every = "night") => ({ every, until: until === null ? null : at(until) });
  assert.isTrue(isDue(state("2026-12-28T02:59"), at("2026-12-28T03:01")));
  assert.isFalse(isDue(state("2026-12-28T03:00"), at("2026-12-28T23:00")));
  assert.isFalse(isDue(state("2026-12-27T14:00"), at("2026-12-28T02:59")));
  // The machine was off at night.
  assert.isTrue(isDue(state("2026-12-27T03:05"), at("2026-12-28T09:00")));
  assert.isTrue(isDue(state(null), at("2026-12-28T09:00")));
  assert.isFalse(isDue(state(null, "never"), at("2026-12-28T09:00")));
  assert.isFalse(isDue(state("2026-12-28T09:00", "hour"), at("2026-12-28T09:59")));
  assert.isTrue(isDue(state("2026-12-28T09:00", "hour"), at("2026-12-28T10:00")));
});

it.effect("whoever changes the record of a workspace that is left out takes nothing else from the copy", () =>
  Effect.gen(function* () {
    const { from, to } = begun();
    yield* copy(from, to);
    const site = JSON.parse(textIn(to, "workspaces/site.json")!);
    const demos = () => [...to.keys()].filter((key) => key.startsWith(`saves-${DEMO}/`)).length;
    const all = demos();
    // Both before and after it is in the copy, it can name the saves of another one.
    for (const objects of [from, to]) objects.set("workspaces/site.json", bytesOf(JSON.stringify({ ...site, workspace: DEMO })));
    yield* copy(from, to, { only: ["demo"] });
    yield* week;
    for (const key of [...from.keys()]) if (key.startsWith(`saves-${DEMO}/`)) from.delete(key);
    yield* copy(from, to, { only: ["demo"] });
    assert.deepStrictEqual([demos(), textIn(to, "workspaces/site.json")], [all, undefined]);
    mustBeWhole(to, "after the week");
  }),
);

/** The record of a workspace, and what it says of where its saves are. */
const recordIn = (objects: Objects, name: string) => JSON.parse(textIn(objects, `workspaces/${name}.json`)!);
const change = (objects: Objects, name: string, to: object) => objects.set(`workspaces/${name}.json`, bytesOf(JSON.stringify({ ...recordIn(objects, name), ...to })));
/** Two places, of which `to` is a copy named nas. */
const placed = () => {
  const both = begun();
  type Around = <A>(ask: Effect.Effect<A>) => Effect.Effect<A>;
  const move = (name: string, storage: string | undefined, around?: Around) =>
    switchPlace({ records: recordsOn(both.from, around), name, storage, filesOf: (one) => Effect.succeed(recordsOn(one === undefined ? both.from : both.to, around).files) });
  return {
    ...both,
    move,
    nightly: (more: Partial<Parameters<typeof copyStorage>[0]> = {}) => copy(both.from, both.to, { name: "nas", ...more }),
    back: (only?: ReadonlyArray<string>) => copyBack({ records: recordsOn(both.from), place: recordsOn(both.to).files, name: "nas", only }),
  };
};
const keysIn = (objects: Objects, workspace: string) => [...objects.keys()].filter((key) => key.startsWith(`saves-${workspace}/`)).sort();

it.effect("a workspace that gets another place for its saves has its last save there at any moment, and a stop changes nothing or all", () =>
  Effect.gen(function* () {
    for (const way of ["there", "back"])
      for (let at = 0; ; at += 1) {
        const { from, to, move } = placed();
        if (way === "back") yield* move("demo", "nas");
        const [before, after, place] = way === "there" ? [undefined, "nas", to] : ["nas", undefined, from];
        let steps = 0;
        const stop = <A>(ask: Effect.Effect<A>): Effect.Effect<A> => Effect.suspend(() => ((steps += 1) - 1 === at ? Effect.interrupt : ask));
        const done = yield* Effect.exit(move("demo", after, stop));
        const { storage, version } = recordIn(from, "demo");
        assert.deepStrictEqual([storage, version], storage === before ? [before, before === undefined ? 2 : 3] : [after, after === undefined ? 2 : 3]);
        mustBeWhole(storage === undefined ? from : new Map([...to.keys(), "workspaces/demo.json"].map((key) => [key, (key.startsWith("workspaces/") ? from : to).get(key)!])), `${way}, stopped at ${at}`);
        if (steps <= at) {
          assert.isTrue(Exit.isSuccess(done));
          break;
        }
        // The same command again ends it.
        yield* move("demo", after);
        assert.strictEqual(recordIn(from, "demo").storage, after);
        assert.isDefined(place.get(`saves-${DEMO}/snapshots/${recordIn(from, "demo").snapshot}`));
      }
  }),
);

it.effect("a save at any moment of a switch is in the new place too, or the switch takes it along", () =>
  Effect.gen(function* () {
    for (let at = 0; ; at += 1) {
      const { from, to, demo, move } = placed();
      let steps = 0;
      const during = <A>(ask: Effect.Effect<A>): Effect.Effect<A> =>
        Effect.suspend(() => {
          // After the switch, `publish` in src/Host.ts refuses it.
          if ((steps += 1) - 1 === at && recordIn(from, "demo").storage === undefined) demo.save();
          return ask;
        });
      yield* move("demo", "nas", during);
      const { storage, snapshot } = recordIn(from, "demo");
      assert.strictEqual(storage, "nas", `a save at ${at}`);
      assert.isDefined(to.get(`saves-${DEMO}/snapshots/${snapshot}`), `a save at ${at}`);
      if (steps <= at) break;
    }
  }),
);

it.effect("a place that has the saves of a workspace for itself keeps them, whatever the copy to it is for, and the storage of all gets them back", () =>
  Effect.gen(function* () {
    const { from, to, site, move, nightly, back } = placed();
    yield* nightly();
    yield* move("demo", "nas");
    // From now on, it is saved there.
    const theirs = saves(to, "demo", DEMO);
    const saveThere = () => {
      theirs.save("2027-01-03T02:00:00.000Z");
      const { snapshot, savedAt } = recordIn(to, "demo");
      change(from, "demo", { snapshot, savedAt });
    };
    saveThere();
    site.save();
    for (const only of [undefined, ["site"]]) {
      const has = keysIn(to, DEMO);
      assert.deepStrictEqual((yield* nightly({ only })).problems, []);
      yield* week;
      yield* nightly({ only });
      assert.deepStrictEqual(keysIn(to, DEMO), has);
    }
    // For when the storage of all is lost: there, its saves are beside its record.
    assert.notProperty(recordIn(to, "demo"), "storage");
    assert.strictEqual(recordIn(to, "demo").version, 2);
    mustBeWhole(to, "the copy");

    assert.deepStrictEqual(yield* back(), { back: { demo: Date.parse("2027-01-03T02:00:00.000Z") }, problems: [] });
    assert.isDefined(from.get(`saves-${DEMO}/snapshots/${recordIn(from, "demo").snapshot}`));
    assert.strictEqual(recordIn(from, "demo").storage, "nas");
    // Left out, the old ones go a week later, and nothing of the other workspace does.
    const others = keysIn(from, SITE);
    yield* back(["site"]);
    assert.isAbove(keysIn(from, DEMO).length, 1);
    yield* week;
    yield* back(["site"]);
    assert.deepStrictEqual(keysIn(from, DEMO), [`saves-${DEMO}/config`]);
    assert.deepStrictEqual(keysIn(from, SITE), others);
    // And it can still go back.
    yield* move("demo", undefined);
    mustBeWhole(from, "after the way back");
  }),
);

it.effect("what someone deletes in the own place of a workspace stays in the storage of all for a week", () =>
  Effect.gen(function* () {
    const { from, to, move, back } = placed();
    yield* move("demo", "nas");
    yield* back();
    const has = keysIn(from, DEMO);
    for (const key of keysIn(to, DEMO)) to.delete(key);
    assert.deepStrictEqual((yield* back()).problems, ["demo: the storage does not have its last save"]);
    yield* week;
    yield* back();
    assert.deepStrictEqual(keysIn(from, DEMO), has);
    // The owner deleted it.
    change(from, "demo", { state: "deleted", snapshot: null });
    yield* back();
    assert.deepStrictEqual(keysIn(from, DEMO), has);
    yield* week;
    yield* back();
    assert.deepStrictEqual(keysIn(from, DEMO), [`saves-${DEMO}/config`]);
  }),
);

it.effect("the copy of a workspace that goes back to the storage of all meanwhile deletes nothing there", () =>
  Effect.gen(function* () {
    const { from, to, move, back } = placed();
    yield* move("demo", "nas");
    yield* back();
    for (const isDuring of [true, false]) {
      // The same file as before went from that place, and a week passed.
      const old = `saves-${DEMO}/data/aa/${"a".repeat(64)}`;
      from.set(old, new Uint8Array(1));
      yield* back();
      yield* week;
      const { files } = recordsOn(to);
      const all = (folder: string) => Effect.tap(files.all(folder), () => Effect.sync(() => void (isDuring && change(from, "demo", { storage: undefined }))));
      yield* copyBack({ records: recordsOn(from), place: { ...files, all }, name: "nas" });
      assert.strictEqual(from.get(old) !== undefined, isDuring);
      change(from, "demo", { storage: "nas" });
    }
  }),
);

it.effect("a third place gets a workspace from where its saves are, and one place that does not answer holds up no other workspace", () =>
  Effect.gen(function* () {
    const { from, to, move, site } = placed();
    yield* move("demo", "nas");
    for (const key of keysIn(from, DEMO)) from.delete(key);
    const third: Objects = new Map<string, Uint8Array>();
    const nas = recordsOn(to).files;
    yield* copy(from, third, { name: "usb", primary: () => Effect.succeed(nas) });
    assert.deepStrictEqual(keysIn(third, DEMO), keysIn(to, DEMO));
    assert.strictEqual(recordIn(third, "demo").storage, "nas");
    site.save();
    const silent = new StorageUnavailableError({ detail: "no answer", rejected: false });
    const { problems } = yield* copy(from, third, { name: "usb", primary: () => Effect.succeed({ ...nas, top: Effect.fail(silent) }) });
    assert.deepStrictEqual([problems.length, problems[0]!.startsWith("demo: Cannot reach")], [1, true]);
    assert.strictEqual(recordIn(third, "site").snapshot, recordIn(from, "site").snapshot);
    assert.deepStrictEqual(keysIn(third, DEMO), keysIn(to, DEMO));
  }),
);

it.effect("the keys of other places need the save key and the key of the storage, and a new key of that takes them along once", () =>
  Effect.gen(function* () {
    const objects: Objects = new Map<string, Uint8Array>();
    const storage = (secretAccessKey: string) => ({ endpoint: "https://s3.example.com", bucket: "b", prefix: "home", region: "r", accessKeyId: "id", secretAccessKey });
    const list = (saveKey: string, secret: string) => makePrimaries(recordsOn(objects), Effect.succeed(saveKey), storage(secret));
    const nas = { ...storage("of nas"), endpoint: "https://nas.example.com" };
    yield* list("key", "one").change((all) => Effect.succeed({ ...all, nas }));
    assert.deepStrictEqual(yield* list("key", "one").read, { nas });
    assert.notInclude(textIn(objects, "settings/primaries.json"), "of nas");
    for (const other of [list("other", "one"), list("key", "two")]) assert.deepStrictEqual(yield* other.read, {});
    // Each machine does this, one after the other.
    for (const _ of [1, 2]) yield* takePrimariesAlong(recordsOn(objects), Effect.succeed("key"), storage("one"), storage("two"));
    assert.deepStrictEqual(yield* list("key", "two").read, { nas });
    assert.deepStrictEqual(yield* list("key", "one").read, {});
  }),
);
