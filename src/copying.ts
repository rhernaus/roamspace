/**
 * Copies the storage to other places. The files stay encrypted and keep their names, so a copy can take the place of the
 * storage. Not with `restic copy`: that gives each save a new ID, and the records name saves by their ID.
 */
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { encodeRecord, placedIn, PlaceName, type StorageUnavailableError, type StoredFile, type WorkspaceRecord, type WorkspaceRecords, WorkspaceStorage } from "./Records.ts";
import { IMAGES, savesPrefix, sizeOf } from "./Saves.ts";
import { seal, sealed, unseal } from "./secrets.ts";
import { makeShared, type SharedRecords } from "./shared.ts";
import { step } from "./steps.ts";

export class CopyError extends Schema.TaggedError<CopyError>()("CopyError", { detail: Schema.String, cause: Schema.optional(Schema.Defect()) }) {
  override get message(): string {
    return this.detail;
  }
}
const refuse = (detail: string, cause?: unknown) => new CopyError({ detail, ...(cause === undefined ? {} : { cause }) });

/** Where the storage is. One of the owner's own has a name that no other has, and keeps it on another machine. */
export const idOf = (storage: WorkspaceStorage) => (storage.own === true ? storage.bucket : [storage.endpoint, storage.bucket, storage.prefix].join("/"));

/** In each copy. */
const Places = Schema.Struct({
  /** The storages that it came from, also through another copy. */
  from: Schema.Array(Schema.String),
  /** Until when it has all, or null before the first copy is complete. Null instead of this once it is in use as the storage. */
  copy: Schema.NullOr(Schema.Struct({ until: Schema.NullOr(Schema.Finite) })),
  /** What the owner calls it, once it is the storage. */
  name: Schema.optionalKey(PlaceName),
});
export type Places = typeof Places.Type;
export const PLACES = "places.json";
export const decodePlaces = Schema.decodeEffect(Schema.fromJsonString(Places));
const encodePlaces = Schema.encodeSync(Schema.fromJsonString(Places));

/** Where this machine makes a copy. Only this machine knows the key. */
const To = Schema.Union([Schema.Struct({ folder: Schema.NonEmptyString }), Schema.Struct({ storage: WorkspaceStorage })]);
export type To = typeof To.Type;
export const EVERY = ["hour", "night", "never"] as const;
export type Every = (typeof EVERY)[number];
/** What all machines may know of it. */
const State = Schema.Struct({
  /** For people. */
  place: Schema.NonEmptyString,
  every: Schema.Literals(EVERY),
  /** The machine that makes it. */
  by: Schema.NonEmptyString,
  /** Only these workspaces. Without this, all. */
  only: Schema.optionalKey(Schema.Array(Schema.String)),
  /** It has all work of which the save was done by then. Null before the first one is complete. */
  until: Schema.NullOr(Schema.Finite),
  /** Why there is no newer one. */
  problem: Schema.NullOr(Schema.String),
  /** Until when it has the work of each workspace. Missing before the first one is complete, or in one from before 0.27.0. */
  saved: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  /**
   * Some workspaces have their saves in this place. Then the same machine keeps a copy of those in the storage of all: until when that has
   * the work of each.
   */
  back: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  /** It was the storage until now. So all machines know the key of its place, also one that is removed later. */
  wasMain: Schema.optionalKey(Schema.Boolean),
});
export type CopyState = typeof State.Type;
/** In the file of a copy, on the machine that makes it. */
export const Copy = Schema.Struct({
  to: To,
  state: State,
  /** Someone made it the storage here, and that is not done yet. Only this file says so, because whoever can write in the storage can put an older `moved.json` there. */
  becomesPrimary: Schema.optionalKey(Schema.Boolean),
});
export type Copy = typeof Copy.Type;
/** The only one of 0.32.0 and before. */
export const OldCopy = Schema.Struct({
  to: To,
  state: Schema.Struct({ place: State.fields.place, nightly: Schema.Boolean, until: State.fields.until, problem: State.fields.problem, saved: State.fields.saved }),
});

export const placeOf = (to: To) => ("folder" in to ? to.folder : `${to.storage.bucket} at ${new URL(to.storage.endpoint).host}`);
export const isSamePlace = (one: To, other: To) =>
  "folder" in one ? "folder" in other && one.folder === other.folder : "storage" in other && idOf(one.storage) === idOf(other.storage);

/** All copies, by name. `settings` are encrypted, because a machine makes a copy no more if this says that another one does. */
export const makeCopies = (settings: SharedRecords) => {
  const shared = makeShared({
    records: settings,
    key: "copies",
    what: "list of copies",
    schema: Schema.Record(Schema.String, State),
    empty: {},
    failed: (detail, _refused, cause) => refuse(detail, cause),
  });
  const without = (isGone: (name: string, state: CopyState) => boolean) =>
    shared.change((all) => {
      const left = Object.entries(all).filter(([name, state]) => !isGone(name, state));
      return Effect.succeed(left.length === Object.keys(all).length ? all : Object.fromEntries(left));
    });
  return {
    read: shared.read,
    set: (name: string, state: CopyState) => shared.change((all) => Effect.succeed({ ...all, [name]: state })),
    remove: (name: string) => without((one) => one === name),
    /** Those that this machine made. */
    forget: (machine: string) => without((_, { by }) => by === machine),
  };
};

const HOUR_MS = 3_600_000;
/** Whether it is time for a newer one. The one of each night is made at 3:00, by the clock of the machine. */
export const isDue = ({ every, until }: Pick<CopyState, "every" | "until">, now: number) => {
  if (every === "never") return false;
  if (every === "hour") return now - (until ?? 0) >= HOUR_MS;
  const three = new Date(now);
  three.setHours(3, 0, 0, 0);
  if (three.getTime() > now) three.setDate(three.getDate() - 1);
  return (until ?? 0) < three.getTime();
};

const DAY_MS = 24 * HOUR_MS;
/** What is wrong with a copy, for the owner and for agents. */
export const wrongWithCopy = (name: string, { every, until, problem, by }: CopyState, now: number) => {
  const days = until === null ? 0 : Math.floor((now - until) / DAY_MS);
  if (problem === null && until !== null && (every === "never" || days < (every === "hour" ? 1 : 2))) return undefined;
  const age = until === null ? "not complete yet" : days === 0 ? "less than a day old" : `${days} ${days === 1 ? "day" : "days"} old`;
  return `Copy ${name}: ${age}. ${by}: ${problem ?? `It ${until === null ? "still has to make the first one" : "made no newer one"}. Is that machine on?`}`;
};
/** Whether this workspace goes in it. */
export const isInCopy = ({ only }: { readonly only?: ReadonlyArray<string> | undefined }, workspace: string) => only === undefined || only.includes(workspace);

type Records = Pick<WorkspaceRecords["Service"], "files" | "read" | "names">;

/** In a folder of restic, those whose name is the hash of what they have. `locks` name who works there now. */
const NAMED = /^[^/]+\/(data|keys|index|snapshots)\/(?:[0-9a-f]{2}\/)?([0-9a-f]{64})$/u;
/** Each needs what comes before it. So they are copied in this order, and listed and deleted in the other one. */
const PARTS = ["data", "keys", "index", "snapshots"] as const;
const LAST_FIRST = PARTS.toReversed();
const partOf = (key: string) => NAMED.exec(key)?.[1];
/** Of restic: the saves of each workspace, those from before 0.3.0, and the images. */
const isRestic = (folder: string) => folder === IMAGES || folder === "saves/" || folder.startsWith("saves-");
/** In a copy: the small files as they were before they changed, such as a record or the saved logins. So that week is for those too. */
export const OLDER = "older/";
/** Messages that nobody needs later, and what is copied after the saves that it names. */
const APART = new Set([OLDER, "workspaces/", "relay/", "reports/", "probe/", "gone/"]);
/** In a storage that is not used anymore, because all of it is at another place. */
const MOVED = "moved";
/** In a copy: since when the storage does not have a file anymore. */
const Gone = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Finite));
export const GONE = "gone.json";
/**
 * So long, a copy keeps what went from the storage. Whoever has the key of the bucket can delete saves there, or let a record say that a
 * workspace was deleted. A workspace that runs then stops or cannot save, which its owner hears the same hour.
 */
export const GRACE_DAYS = 7;
const GRACE_MS = GRACE_DAYS * DAY_MS;
/** About the copies of the storage, and not of this one, and about what the machines do now. */
const NOW = ["settings/copies.json", "machines.json", "update.json"];
/** What a place says of itself. In `copies.json`, 0.32.0 had the only copy. */
const MARKS = new Set([PLACES, GONE, "copies.json", `${MOVED}.json`]);
/** All names that roamspace and restic give. A server reads `%73` as an `s`, so another name could write over the saves in the copy. */
const PLAIN = /^(?:[\w-][\w.-]*\/)*(?:[\w-][\w.-]*)?$/u;
const AT_ONCE = { concurrency: 8 } as const;
/** A deletion of old saves can get in between. The next round only copies what is new, so it is short. */
const MOST_ROUNDS = 5;

/** A connection that breaks for a moment must not end a copy of hours. What came and is unreadable stays so. */
const patient = <A>(ask: Effect.Effect<A, StorageUnavailableError>, what: string) =>
  ask.pipe(
    Effect.retry({ while: ({ rejected, detail }) => !rejected && /^(?:no answer|HTTP )/u.test(detail), schedule: Schedule.spaced("5 seconds").pipe(Schedule.upTo({ duration: "5 minutes" })) }),
    Effect.mapError((cause) => refuse(`${what} (${cause.detail}).`, cause)),
  );

type Files = WorkspaceRecords["Service"]["files"];
type Ask = <A>(ask: Effect.Effect<A, StorageUnavailableError>) => Effect.Effect<A, CopyError>;
/** The last ones first, so that all that a listed one needs is in the list too. */
const listIn = (files: Pick<Files, "all">, folder: string, ask: Ask) =>
  Effect.map(
    Effect.forEach(LAST_FIRST, (part) => ask(files.all(`${folder}${part}/`))),
    (parts) => new Map(parts.flat().flatMap(({ key, size }) => (NAMED.test(key) ? [[key, size] as const] : []))),
  );
const missingIn = (wanted: ReadonlyMap<string, number>, have: ReadonlyMap<string, number>) => [...wanted].filter(([key, size]) => have.get(key) !== size);
const sum = (files: Iterable<readonly [string, number]>) => [...files].reduce((total, [, size]) => total + size, 0);
const readGone = ({ read }: Pick<Files, "read">, key: string, ask: Ask) =>
  // Unreadable is as if all went just now.
  Effect.map(
    Effect.orElseSucceed(Effect.flatMap(ask(read(key)), (bytes) => Schema.decodeEffect(Gone)(bytes === undefined ? "{}" : new TextDecoder().decode(bytes))), () => ({})),
    (found) => new Map<string, number>(Object.entries(found)),
  );
const writeGone = ({ write }: Pick<Files, "write">, key: string, gone: ReadonlyMap<string, number>) => write(key, new TextEncoder().encode(JSON.stringify(Object.fromEntries(gone))));

/**
 * Makes the saves of one workspace in `to` as they are in another place. `gone` says since when that place does not have a file anymore, and
 * `heard` gets the size of each file that came, and of all that have to come for this workspace.
 */
const makeFolders = ({ to, there, until, gone, heard }: {
  readonly to: Files;
  readonly there: Ask;
  readonly until: number;
  readonly gone: Map<string, number>;
  readonly heard: (bytes: number, all: number) => void;
}) => {
  /** Whether a week passed since this file went, and remembers when that was. */
  const isOver = (key: string) => {
    const since = Math.min(gone.get(key) ?? until, until);
    gone.set(key, since);
    return until - since >= GRACE_MS;
  };
  /**
   * A folder that was set up anew has another config, and its files cannot be read beside the older ones. Read only once, because it can change
   * during the copy. `config` is what the copy does not have yet.
   */
  const configOf = Effect.fnUntraced(function* (from: Pick<Files, "read">, here: Ask, folder: string) {
    const key = `${folder}config`;
    const [config, before] = [yield* here(from.read(key)), yield* there(to.read(key))];
    if (config === undefined || (before !== undefined && Buffer.from(config).equals(before))) return { isSame: true };
    if (before === undefined) return { isSame: true, config };
    if (isOver(key)) return { isSame: false, config };
    return yield* refuse(
      `its saves in the storage were made anew. This copy keeps the older ones until ${new Date(gone.get(key)! + GRACE_MS).toISOString().slice(0, 10)}, and then takes the new ones. Did you do that yourself? To take them now, delete ${folder} in the copy`,
    );
  });
  /** False if it is gone. */
  const copyNamed = Effect.fnUntraced(function* (from: Pick<Files, "read">, here: Ask, key: string, all: number) {
    const bytes = yield* here(from.read(key));
    if (bytes === undefined) return false;
    const name = NAMED.exec(key)![2]!;
    if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== name)
      return yield* refuse(`${key} is damaged in the storage. This says how to make new saves: https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#damaged-saves`);
    yield* there(to.write(key, bytes, name));
    heard(bytes.length, all);
    return true;
  });
  /** Gives why it has to be tried again. Or, once all is there, what `to` has longer than a week too many, and `finish`, which removes that. */
  const bring = Effect.fnUntraced(function* (from: Pick<Files, "all" | "read">, here: Ask, folder: string, record?: Pick<WorkspaceRecord, "state" | "snapshot">) {
    const wanted = yield* listIn(from, folder, here);
    if (record?.state !== "deleted" && typeof record?.snapshot === "string" && !wanted.has(`${folder}snapshots/${record.snapshot}`))
      return "the storage does not have its last save";
    const { isSame, config } = yield* configOf(from, here, folder);
    const have = yield* listIn(to, folder, there);
    const missing = missingIn(wanted, have);
    const all = sum(missing);
    let isWhole = true;
    for (const part of PARTS)
      for (const isThere of yield* Effect.forEach(missing.filter(([key]) => partOf(key) === part), ([key]) => copyNamed(from, here, key, all), AT_ONCE)) isWhole &&= isThere;
    const now = yield* listIn(from, folder, here);
    if (!isWhole || [...wanted.keys()].some((key) => !now.has(key))) return "its saves in the storage keep changing";
    const old = record?.state === "deleted" || wanted.size > 0 ? [...have.keys()].filter((key) => !now.has(key)) : [];
    const over = old.filter((key) => isOver(key) || !isSame);
    const removeOver = Effect.forEach(LAST_FIRST, (part) => Effect.forEach(over.filter((key) => partOf(key) === part), (key) => there(to.remove(key)), { ...AT_ONCE, discard: true }), { discard: true });
    // After a stop halfway, the older config says that this is not done.
    if (!isSame) yield* removeOver;
    if (config !== undefined) yield* there(to.write(`${folder}config`, config));
    const finish = Effect.gen(function* () {
      if (isSame) yield* removeOver;
      // What came back, or went from here too, has to begin anew.
      const waits = new Set(old.filter((key) => !over.includes(key)));
      for (const key of [...gone.keys()]) if (key.startsWith(folder) && !waits.has(key)) gone.delete(key);
    });
    return { over, size: sum(wanted), finish };
  });
  return { isOver, bring };
};

export interface Copied {
  /** All work of which the save was done by then is in it. */
  readonly until: number;
  /** In bytes, and how many of those were not there yet. */
  readonly size: number;
  readonly added: number;
  /** How many workspaces it is for. */
  readonly workspaces: number;
  /** Until when it has the work of each workspace. */
  readonly saved: Readonly<Record<string, number>>;
  /** Of these workspaces, an earlier copy is still there, if there was one. */
  readonly problems: ReadonlyArray<string>;
}

export const readPlaces = Effect.fn("copying.readPlaces")(function* ({ read }: Pick<Records["files"], "read">) {
  const found = yield* read(PLACES);
  if (found === undefined) return undefined;
  return yield* Effect.mapError(decodePlaces(new TextDecoder().decode(found)), (cause) => refuse("What this copy says about itself is unreadable.", cause));
});
export const writePlaces = ({ write }: Pick<Records["files"], "write">, places: Places) => write(PLACES, new TextEncoder().encode(encodePlaces(places)));

/** Makes a copy the storage. After this, nobody may write over it. Is it not the `last` copy of a storage that still works? Then what it has of before, when it was the storage itself, is old. */
export const takeIntoUse = Effect.fn("copying.takeIntoUse")(function* (files: Records["files"], { from }: Places, isLast: boolean, name: string | undefined) {
  for (const key of [`${MOVED}.json`, GONE, ...(isLast ? [] : NOW)]) yield* files.remove(key);
  yield* writePlaces(files, { from, copy: null, ...(name === undefined ? {} : { name }) });
});

/**
 * Makes `to` as `from` is. Until that is done, it only adds files, so the copy from before stays whole. It can stop at any
 * moment, and goes on from there. What a storage lost, a copy never loses: saves only go if their workspace was deleted or is not
 * for this copy anymore, or if the storage still has its last save, and then a week later.
 */
export const copyStorage = Effect.fn("copying.copyStorage")(function* (input: {
  readonly from: Records;
  readonly to: Pick<Records, "files" | "read">;
  /** See `idOf`. */
  readonly source: string;
  /** What is there may go: someone copied it from this storage, or it is a storage that moved. */
  readonly isKnown?: boolean;
  /** How much room there is, in bytes. */
  readonly room?: number;
  /** Only these workspaces. What the copy has of others goes from it a week later, as if they were deleted. */
  readonly only?: ReadonlyArray<string> | undefined;
  /** What the owner calls `to`, if that can have the saves of a workspace for itself. */
  readonly name?: string | undefined;
  /** Another place with the saves of workspaces. */
  readonly primary?: (name: string) => Effect.Effect<Files, { readonly message: string }>;
  /** All uses `to` from now on. So each record has to be as it is, and not wait for a week. What the machines say and which copies there are goes along. */
  readonly isLast?: boolean;
  /** Runs before the first change, and hears if there is a copy of this storage already. */
  readonly begin?: (isThere: boolean) => Effect.Effect<void, CopyError>;
}) {
  const { from, source, isKnown = false, room = Infinity, isLast = false } = input;
  const here = <A>(ask: Effect.Effect<A, StorageUnavailableError>) => patient(ask, "The storage does not answer");
  const there = <A>(ask: Effect.Effect<A, StorageUnavailableError>) => patient(ask, "The place of the copy does not answer, or takes no more");
  const { files: to } = input.to;

  // What does not work from the start is told at once.
  const atOnce = <A>(ask: Effect.Effect<A, StorageUnavailableError | CopyError>, whose: string) =>
    Effect.mapError(ask, (cause) => (cause._tag === "CopyError" ? cause : refuse(`${whose} does not answer (${cause.detail}).`, cause)));
  const before = yield* atOnce(readPlaces(to), "The place of the copy");
  const target = yield* atOnce(to.top, "The place of the copy");
  const origin = yield* atOnce(readPlaces(from.files), "The storage");
  // After a move, the storage has another name. A copy of what it was goes on.
  const known = [...(origin?.from ?? []), source];
  if (before?.copy ? !known.some((one) => before.from.includes(one)) : !isKnown && target.files.length + target.folders.length > 0)
    return yield* refuse("That place has the saves of another storage, or is one that is in use. Choose an empty one.");

  const until = yield* Clock.currentTimeMillis;
  const names = yield* atOnce(from.names, "The storage");
  const top = yield* here(from.files.top);
  const [small, folders] = [top.files.filter(({ key }) => PLAIN.test(key)), top.folders.filter((folder) => PLAIN.test(folder))];
  const mark = (at: number | null) => there(writePlaces(to, { from: [...new Set(known)], copy: { until: at } }));

  const listed = yield* Effect.forEach(names, (name) => Effect.map(here(from.read(name)), (stored) => ({ name, folder: stored && savesPrefix(stored.record.workspace), storage: stored?.record.storage })));
  const nameless = folders.filter((folder) => isRestic(folder) && !listed.some((one) => one.folder === folder));
  // What a workspace saves here itself is no copy, and never goes.
  const isFor = ({ name, storage }: { readonly name: string; readonly storage: string | undefined }) => isInCopy(input, name) || (storage !== undefined && storage === input.name);
  const all = listed.filter(isFor);
  /** The other places where workspaces have their saves. One that does not answer only holds up those. */
  const others = new Map<string, Files | string>();
  for (const storage of new Set(all.flatMap((one) => one.storage ?? [])))
    if (storage !== input.name && input.primary !== undefined)
      others.set(storage, yield* Effect.match(Effect.tap(input.primary(storage), (files) => files.top), { onSuccess: (files) => files, onFailure: ({ message }) => message }));
  /** Where this workspace has its saves, or why that is not known. In this place itself, all is there already, and only the record is copied. */
  const sourceOf = (storage: string | undefined) => (storage === undefined ? from.files : storage === input.name ? to : (others.get(storage) ?? `Its saves go to ${storage} now.`));
  const plan = yield* Effect.forEach([...nameless.map((folder) => ({ folder, source: from.files })), ...all.flatMap(({ folder, storage }) => {
    const source = sourceOf(storage);
    return folder === undefined || typeof source === "string" ? [] : [{ folder, source }];
  })], ({ folder, source }) =>
    Effect.map(Effect.all([listIn(source, folder, here), listIn(to, folder, there)]), ([wanted, have]) => sum(missingIn(wanted, have))), AT_ONCE);
  const needed = plan.reduce((total, one) => total + one, 0);
  if (needed > room) return yield* refuse(`There is no room for it: it needs ${sizeOf(needed)} more, and only ${sizeOf(room)} are free.`);

  if (input.begin !== undefined) yield* input.begin(Boolean(before?.copy));
  if (!before?.copy) yield* mark(null);
  const far = yield* step("Copying the storage");
  let [size, added] = [0, 0];

  const gone = yield* readGone(to, GONE, there);
  const { isOver, bring } = makeFolders({
    ...{ to, there, until, gone },
    heard: (bytes) => {
      added += bytes;
      far?.(added / needed);
    },
  });
  const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
  /** Keeps what was there. Of more in one day, the first. */
  const replace = Effect.fnUntraced(function* (key: string, bytes: Uint8Array) {
    const before = yield* there(to.read(key));
    if (before !== undefined) {
      if (Buffer.from(before).equals(bytes)) return;
      const older = `${OLDER}${dayOf(until)}/${key}`;
      if ((yield* there(to.read(older))) === undefined) yield* there(to.write(older, before));
    }
    yield* there(to.write(key, bytes));
  });
  const isOwn = (key: string) => MARKS.has(key) || (!isLast && NOW.includes(key));
  const copySmall = (key: string) => Effect.flatMap(here(from.files.read(key)), (bytes) => (bytes === undefined ? Effect.void : replace(key, bytes)));
  /** The saves in one folder, and then the record that names them. */
  const copySaves = Effect.fnUntraced(function* (folder: string, name?: string) {
    let why = "";
    for (let round = 0; round < MOST_ROUNDS; round += 1) {
      const stored = name === undefined ? undefined : yield* here(from.read(name));
      // Someone deleted it meanwhile, and used its name again. The next copy has the new one.
      const record = stored !== undefined && savesPrefix(stored.record.workspace) === folder ? stored.record : undefined;
      if (name !== undefined && record === undefined) return;
      const writeRecord =
        record === undefined
          ? Effect.void
          : // Once this place is the storage of all, what is here is beside its record.
            Effect.flatMap(Effect.orDie(encodeRecord(record.storage !== undefined && record.storage === input.name ? placedIn(record, undefined) : record)), (text) => replace(`workspaces/${name}.json`, new TextEncoder().encode(text)));
      // The one in the copy names the saves that it still has.
      const last = name === undefined ? undefined : (yield* there(input.to.read(name)))?.record;
      const isKept = last !== undefined && last.state !== "deleted" && last.snapshot !== null;
      // Its saves are on their way out. The next copy knows how that went.
      if (record?.state === "deleting") return isKept ? undefined : yield* writeRecord;
      const source = sourceOf(record?.storage);
      if (typeof source === "string") return yield* refuse(source);
      const brought = yield* bring(source, here, folder, record);
      if (typeof brought === "string") {
        why = brought;
        continue;
      }
      // One that names no save waits too, for as long as the save of the one in the copy is there.
      const at = `workspaces/${name}.json`;
      const isLess = isKept && source !== to && record !== undefined && (record.state === "deleted" || record.snapshot === null);
      if (!isLess || isLast || isOver(at) || brought.over.includes(`${savesPrefix(last.workspace)}snapshots/${last.snapshot}`)) {
        yield* writeRecord;
        gone.delete(at);
      }
      size += brought.size;
      // Only now, because it has all that takes their place.
      yield* brought.finish;
      return;
    }
    return yield* refuse(why);
  });

  const problems: string[] = [];
  for (const { name, folder } of [...nameless.map((one) => ({ name: undefined, folder: one })), ...all]) {
    if (folder === undefined) continue;
    const done = yield* Effect.result(copySaves(folder, name));
    if (done._tag === "Success") continue;
    // One that does not answer would hold up each of the others for minutes.
    if (done.failure.cause !== undefined) return yield* done.failure;
    problems.push(`${name ?? folder.slice(0, -1)}: ${done.failure.message}`);
  }
  // Only by what the copy says itself: a record in the storage can name the saves of another workspace.
  const inCopy = (name: string) => Effect.map(there(input.to.read(name)), (stored) => stored?.record);
  for (const { name } of listed.filter((one) => !isFor(one))) {
    const at = `workspaces/${name}.json`;
    const last = yield* inCopy(name);
    if (last === undefined) gone.delete(at);
    if (last === undefined || !isOver(at)) continue;
    // First, so that it never names a save that is gone.
    yield* there(to.write(at, new TextEncoder().encode(yield* Effect.orDie(encodeRecord({ ...last, state: "deleted", snapshot: null })))));
    const folder = savesPrefix(last.workspace);
    const rest = (yield* there(to.all("workspaces/"))).flatMap(({ key }) => (key === at ? [] : [key.slice("workspaces/".length, -".json".length)]));
    if (!(yield* Effect.forEach(rest, inCopy, AT_ONCE)).some((one) => one !== undefined && savesPrefix(one.workspace) === folder)) {
      const have = [...(yield* listIn(to, folder, there)).keys()];
      for (const part of LAST_FIRST) yield* Effect.forEach(have.filter((key) => partOf(key) === part), (key) => there(to.remove(key)), { ...AT_ONCE, discard: true });
      yield* there(to.remove(`${folder}config`));
      for (const key of [...gone.keys()]) if (key.startsWith(folder)) gone.delete(key);
    }
    yield* there(to.remove(at));
    gone.delete(at);
  }
  yield* there(writeGone(to, GONE, gone));
  for (const { key } of small.filter(({ key }) => !isOwn(key))) yield* copySmall(key);
  for (const folder of folders.filter((one) => !isRestic(one) && !APART.has(one)))
    yield* Effect.forEach((yield* here(from.files.all(folder))).filter(({ key }) => PLAIN.test(key) && !isOwn(key)), ({ key }: StoredFile) => copySmall(key), { ...AT_ONCE, discard: true });
  const overdue = (yield* there(to.all(OLDER))).filter(({ key }) => key.slice(OLDER.length) < dayOf(until - GRACE_MS));
  yield* Effect.forEach(overdue, ({ key }) => there(to.remove(key)), { ...AT_ONCE, discard: true });
  yield* mark(until);
  const records = yield* Effect.forEach(all, ({ name }) => here(from.read(name)), AT_ONCE);
  const workspaces = records.filter((stored) => stored !== undefined && stored.record.state !== "deleted" && stored.record.state !== "deleting").length;
  // From the copy itself, because one that failed is there as it was.
  const copied = yield* Effect.forEach(names, (name) => Effect.map(there(input.to.read(name)), (stored) => ({ name, record: stored?.record })), AT_ONCE);
  const saved = Object.fromEntries(copied.flatMap(({ name, record }) => (record?.savedAt && record.state !== "deleted" ? [[name, Date.parse(record.savedAt)]] : [])));
  return { until, size, added, workspaces, saved, problems } satisfies Copied;
});

const nameOf = (storage: string | undefined) => (storage === undefined ? "The storage" : storage);
/**
 * Gives one workspace another place for its saves. It goes on meanwhile: nothing changes until the new place has the save that its record
 * names. Then one write of that record does it, which fails if someone changed it since, such as with a newer save.
 */
export const switchPlace = Effect.fn("copying.switchPlace")(function* <E>(input: {
  readonly records: Pick<WorkspaceRecords["Service"], "read" | "write" | "readShared">;
  readonly name: string;
  /** Undefined for the storage of all. */
  readonly storage: string | undefined;
  readonly filesOf: (storage: string | undefined) => Effect.Effect<Files, E>;
}) {
  const { records, name, storage, filesOf } = input;
  const ask = <A>(what: Effect.Effect<A, StorageUnavailableError>) => patient(what, "The storage does not answer");
  const there = <A>(what: Effect.Effect<A, StorageUnavailableError>) => patient(what, `${nameOf(storage)} does not answer, or takes no more`);
  const to = yield* filesOf(storage);
  const far = yield* step(`Copying the saves of ${name}`);
  let why = "";
  for (let round = 0; round < MOST_ROUNDS; ) {
    const stored = yield* ask(records.read(name));
    if (stored === undefined || stored.record.state === "deleted" || stored.record.state === "deleting") return yield* refuse(`There is no workspace named ${name}.`);
    const { record } = stored;
    if (record.storage === storage) return record;
    let added = 0;
    const { bring } = makeFolders({ ...{ to, there, until: yield* Clock.currentTimeMillis, gone: new Map() }, heard: (bytes, all) => far?.((added += bytes) / all) });
    const from = yield* filesOf(record.storage);
    const brought = yield* bring(from, (what) => patient(what, `${nameOf(record.storage)} does not answer`), savesPrefix(record.workspace), record);
    if (typeof brought === "string") {
      why = brought;
      round += 1;
      continue;
    }
    // After the read, and before the write: see `closeStorage`.
    if (yield* ask(isMoved(records))) return yield* refuse(MOVED_AWAY);
    yield* ask(records.write(name, placedIn(record, storage), stored.etag));
  }
  return yield* refuse(`${name}: ${why}`);
});

/** A place without anything. */
const NOTHING: Pick<Files, "all" | "read"> = { all: () => Effect.succeed([]), read: () => Effect.succeed(undefined) };
/**
 * Copies the saves of the workspaces that have them in `place` to the storage of all, so that they can go back there. Only the saves: what
 * else is in that storage is what counts. Is a workspace not for this copy? Then what that storage still has of it goes a week later.
 */
export const copyBack = Effect.fn("copying.copyBack")(function* (input: {
  readonly records: Pick<WorkspaceRecords["Service"], "files" | "read" | "names">;
  readonly place: Files;
  readonly name: string;
  readonly only?: ReadonlyArray<string> | undefined;
}) {
  const { records, place, name: storage } = input;
  const there = <A>(ask: Effect.Effect<A, StorageUnavailableError>) => patient(ask, "The storage does not answer, or takes no more");
  const here = <A>(ask: Effect.Effect<A, StorageUnavailableError>) => patient(ask, `${storage} does not answer`);
  /** Of this workspace, if its saves are in that place now. */
  const recordOf = (name: string) => Effect.map(there(records.read(name)), (stored) => (stored?.record.storage === storage ? stored.record : undefined));
  const names = (yield* Effect.forEach(yield* there(records.names), (name) => Effect.map(recordOf(name), (record) => (record === undefined ? [] : [name])), AT_ONCE)).flat();
  const back: Record<string, number> = {};
  const problems: string[] = [];
  if (names.length === 0) return { back, problems };
  const key = `gone/${storage}.json`;
  const gone = yield* readGone(records.files, key, there);
  const { bring } = makeFolders({ ...{ to: records.files, there, until: yield* Clock.currentTimeMillis, gone }, heard: () => {} });
  for (const name of names) {
    let why: string | undefined;
    for (let round = 0; round < MOST_ROUNDS; round += 1) {
      const record = yield* recordOf(name);
      why = undefined;
      if (record === undefined || record.state === "deleting") break;
      const isLeft = !isInCopy(input, name);
      const brought = yield* Effect.catch(bring(isLeft ? NOTHING : place, here, savesPrefix(record.workspace), isLeft ? { state: "deleted", snapshot: null } : record), (error) =>
        error.cause === undefined ? Effect.succeed(error.message) : Effect.fail(error),
      );
      if (typeof brought === "string") {
        why = brought;
        continue;
      }
      // Its saves can be here again by now.
      if ((yield* recordOf(name)) === undefined) break;
      yield* brought.finish;
      if (!isLeft && record.state !== "deleted" && record.savedAt !== null) back[name] = Date.parse(record.savedAt);
      break;
    }
    if (why !== undefined) problems.push(`${name}: ${why}`);
  }
  yield* there(writeGone(records.files, key, gone));
  return { back, problems };
});

type SaveKey = Effect.Effect<string, StorageUnavailableError>;
const PRIMARIES = "settings/primaries";
const sealedWith = (records: SharedRecords, saveKey: SaveKey, { secretAccessKey }: WorkspaceStorage) =>
  sealed(records, Effect.map(saveKey, (key) => `${key.trim()} ${secretAccessKey}`), "settings primaries");
/**
 * The places where workspaces have their saves apart from the storage of all, with their keys. Each machine reads them here when it needs one,
 * and keeps none. Only the save key and the key of the storage together open them: a machine that was removed does not get the later ones from
 * a copy, where this file is too.
 */
export const makePrimaries = (records: SharedRecords, saveKey: SaveKey, main: WorkspaceStorage) => {
  const own = sealedWith(records, saveKey, main);
  return makeShared({
    records: { ...own, readShared: (key) => Effect.map(own.readShared(key), (stored) => stored && { ...stored, text: stored.text === "" ? "{}" : stored.text }) },
    ...{ key: PRIMARIES, what: "list of storages", schema: Schema.Record(Schema.String, WorkspaceStorage), empty: {} },
    failed: (detail, _refused, cause) => refuse(detail, cause),
  });
};
/** After a new key for the storage, or another storage: makes that list open with the new one. Another machine can have done it already. */
export const takePrimariesAlong = Effect.fn("copying.takePrimariesAlong")(function* (records: SharedRecords, saveKey: SaveKey, before: WorkspaceStorage, now: WorkspaceStorage) {
  if (before.secretAccessKey === now.secretAccessKey) return;
  const stored = yield* sealedWith(records, saveKey, before).readShared(PRIMARIES);
  if (stored !== undefined && stored.text !== "") yield* sealedWith(records, saveKey, now).writeShared(PRIMARIES, stored.text, stored.etag);
});

/**
 * In a storage that someone replaces by another one: where that is. It is encrypted, so that nobody who can only write in the old one sends
 * the machines to another place. Each of them goes there by itself: see `follow` in src/Machine.ts.
 */
const Moved = Schema.fromJsonString(Schema.Struct({ to: WorkspaceStorage }));
type Shared = Pick<WorkspaceRecords["Service"], "readShared">;
type Closable = Pick<WorkspaceRecords["Service"], "files" | "read" | "names" | "write">;

export const isMoved = ({ readShared }: Shared) => Effect.map(readShared(MOVED), (stored) => stored !== undefined);
export const MOVED_AWAY =
  "Your storage goes to another place, or did. This machine follows by itself, mostly within a minute. Then try again. Does it take longer? Then see `journalctl --user -u roamspace` here, or run `roamspace machine add` for this machine on one that uses the new place.";
/** Undefined if it did not move, or if nobody with the save key says where to, as in one from before 0.33.0. */
export const movedTo = Effect.fnUntraced(function* ({ readShared }: Shared, saveKey: string) {
  const text = unseal(saveKey, (yield* readShared(MOVED))?.text ?? "", "moved");
  return text === undefined ? undefined : (yield* Effect.orElseSucceed(Schema.decodeEffect(Moved)(text), () => undefined))?.to;
});
export const sayMoved = ({ files }: Pick<Closable, "files">, to: WorkspaceStorage, saveKey: string) =>
  files.write(`${MOVED}.json`, new TextEncoder().encode(seal(saveKey, Schema.encodeSync(Moved)({ to }), "moved")));
export const forgetMove = ({ files }: Pick<Closable, "files">) => files.remove(`${MOVED}.json`);

/**
 * From here on, nothing starts, ends or is saved in this storage anymore. Who looked before that and writes after it, hears that the record
 * changed. Until `to` is in use, `forgetMove` undoes it.
 */
export const closeStorage = Effect.fn("copying.closeStorage")(function* (records: Closable, to: WorkspaceStorage, saveKey: string) {
  yield* sayMoved(records, to, saveKey);
  const closed = yield* Clock.currentTimeMillis;
  for (const name of yield* records.names)
    for (;;) {
      const stored = yield* records.read(name);
      if (stored === undefined) break;
      // Its saves are on their way out.
      if (stored.record.state === "deleting") return yield* refuse(`The deletion of ${name} is not done. Is that under way now? Then wait for it. If not, finish it: roamspace delete ${name}`);
      if (yield* records.write(name, { ...stored.record, closed }, stored.etag)) break;
    }
});
