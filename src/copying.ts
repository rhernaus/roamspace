/**
 * Copies the storage to other places. The files stay encrypted and keep their names, so a copy can take the place of the
 * storage. Not with `restic copy`: that gives each save a new ID, and the records name saves by their ID.
 */
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { encodeRecord, type StorageUnavailableError, type StoredFile, type WorkspaceRecords, WorkspaceStorage } from "./Records.ts";
import { IMAGES, savesPrefix, sizeOf } from "./Saves.ts";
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
/** What all machines may know of it. Version 0.32.0 reads and writes this too, without what is optional here. */
const Stored = Schema.Struct({
  /** For people. */
  place: Schema.NonEmptyString,
  nightly: Schema.Boolean,
  /** It has all work of which the save was done by then. Null before the first one is complete. */
  until: Schema.NullOr(Schema.Finite),
  /** Why there is no newer one. */
  problem: Schema.NullOr(Schema.String),
  /** Until when it has the work of each workspace. Missing in one from before 0.27.0. */
  saved: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  every: Schema.optionalKey(Schema.Literals(EVERY)),
  /** The machine that makes it. Without this, the copy has the name of that machine. */
  by: Schema.optionalKey(Schema.String),
  /** Only these workspaces. Without this, all. */
  only: Schema.optionalKey(Schema.Array(Schema.String)),
});
export interface CopyState extends Omit<typeof Stored.Type, "nightly" | "every" | "by"> {
  readonly every: Every;
  readonly by: string;
}
const stateOf = (name: string, { nightly, ...state }: typeof Stored.Type): CopyState => ({ every: nightly ? "night" : "never", by: name, ...state });
const storedOf = (state: CopyState): typeof Stored.Type => ({ ...state, nightly: state.every !== "never" });

/** In the file of a copy, on the machine that makes it. */
export const Copy = Schema.Struct({ to: To, state: Stored });
export interface OwnCopy {
  readonly to: To;
  readonly state: CopyState;
}
export const readCopy = (by: string, { to, state }: typeof Copy.Type): OwnCopy => ({ to, state: stateOf(by, state) });
export const writeCopy = ({ to, state }: OwnCopy): typeof Copy.Type => ({ to, state: storedOf(state) });

export const placeOf = (to: To) => ("folder" in to ? to.folder : `${to.storage.bucket} at ${new URL(to.storage.endpoint).host}`);
export const isSamePlace = (one: To, other: To) =>
  "folder" in one ? "folder" in other && one.folder === other.folder : "storage" in other && idOf(one.storage) === idOf(other.storage);

/** All copies, by name. */
export const makeCopies = (records: SharedRecords) => {
  const shared = makeShared({
    records,
    key: "copies",
    what: "list of copies",
    schema: Schema.Record(Schema.String, Stored),
    empty: {},
    failed: (detail, _refused, cause) => refuse(detail, cause),
  });
  const without = (gone: (name: string, state: typeof Stored.Type) => boolean, next: Readonly<Record<string, typeof Stored.Type>> = {}) =>
    shared.change((all) => {
      const left = Object.entries(all).filter(([name, state]) => !gone(name, state));
      return Effect.succeed(left.length === Object.keys(all).length && Object.keys(next).length === 0 ? all : { ...Object.fromEntries(left), ...next });
    });
  return {
    read: Effect.map(shared.read, (all) => Object.fromEntries(Object.entries(all).map(([name, state]) => [name, stateOf(name, state)]))),
    /** Also takes out what this machine wrote before copies had a name. */
    set: (name: string, state: CopyState) => without((one, { by }) => one === name || (one === state.by && by === undefined), { [name]: storedOf(state) }),
    remove: (name: string) => without((one) => one === name),
    /** Those that this machine made. */
    forget: (machine: string) => without((one, { by }) => (by ?? one) === machine),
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
  return `Copy ${name}: ${age}. ${by}: ${problem ?? "It made no newer one. Is that machine on?"}`;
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
const APART = new Set([OLDER, "workspaces/", "relay/", "reports/", "probe/"]);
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
/** `copies.json` is about the copies of the storage, and not of this one. The next two are about what the machines do now. */
const OWN = new Set([PLACES, GONE, "copies.json", "machines.json", "update.json", `${MOVED}.json`]);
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
  /** Runs before the first change, and hears if there is a copy of this storage already. */
  readonly begin?: (isThere: boolean) => Effect.Effect<void, CopyError>;
}) {
  const { from, source, isKnown = false, room = Infinity } = input;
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

  /** The last ones first, so that all that a listed one needs is in the list too. */
  const listIn = (files: Records["files"], folder: string, ask: typeof here) =>
    Effect.map(
      Effect.forEach(LAST_FIRST, (part) => ask(files.all(`${folder}${part}/`))),
      (parts) => new Map(parts.flat().flatMap(({ key, size }) => (NAMED.test(key) ? [[key, size] as const] : []))),
    );
  const missingIn = (wanted: ReadonlyMap<string, number>, have: ReadonlyMap<string, number>) => [...wanted].filter(([key, size]) => have.get(key) !== size);
  const sum = (files: Iterable<readonly [string, number]>) => [...files].reduce((total, [, size]) => total + size, 0);

  const listed = yield* Effect.forEach(names, (name) => Effect.map(here(from.read(name)), (stored) => ({ name, folder: stored && savesPrefix(stored.record.workspace) })));
  const nameless = folders.filter((folder) => isRestic(folder) && !listed.some((one) => one.folder === folder));
  const all = listed.filter(({ name }) => isInCopy(input, name));
  const plan = yield* Effect.forEach([...nameless, ...all.flatMap(({ folder }) => folder ?? [])], (folder) =>
    Effect.map(Effect.all([listIn(from.files, folder, here), listIn(to, folder, there)]), ([wanted, have]) => sum(missingIn(wanted, have))), AT_ONCE);
  const needed = plan.reduce((total, one) => total + one, 0);
  if (needed > room) return yield* refuse(`There is no room for it: it needs ${sizeOf(needed)} more, and only ${sizeOf(room)} are free.`);

  if (input.begin !== undefined) yield* input.begin(Boolean(before?.copy));
  if (!before?.copy) yield* mark(null);
  const far = yield* step("Copying the storage");
  let [size, added] = [0, 0];

  // Unreadable is as if all went just now.
  const gone = new Map(Object.entries(yield* Effect.orElseSucceed(Effect.flatMap(there(to.read(GONE)), (bytes) => Schema.decodeEffect(Gone)(bytes === undefined ? "{}" : new TextDecoder().decode(bytes))), () => ({}))));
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
  const configOf = Effect.fnUntraced(function* (folder: string) {
    const key = `${folder}config`;
    const [config, before] = [yield* here(from.files.read(key)), yield* there(to.read(key))];
    if (config === undefined || (before !== undefined && Buffer.from(config).equals(before))) return { isSame: true };
    if (before === undefined) return { isSame: true, config };
    if (isOver(key)) return { isSame: false, config };
    return yield* refuse(
      `its saves in the storage were made anew. This copy keeps the older ones until ${new Date(gone.get(key)! + GRACE_MS).toISOString().slice(0, 10)}, and then takes the new ones. Did you do that yourself? To take them now, delete ${folder} in the copy`,
    );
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
  const copySmall = (key: string) => Effect.flatMap(here(from.files.read(key)), (bytes) => (bytes === undefined ? Effect.void : replace(key, bytes)));
  /** False if it is gone. */
  const copyNamed = Effect.fnUntraced(function* (key: string) {
    const bytes = yield* here(from.files.read(key));
    if (bytes === undefined) return false;
    const name = NAMED.exec(key)![2]!;
    if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== name)
      return yield* refuse(`${key} is damaged in the storage. This says how to make new saves: https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#damaged-saves`);
    yield* there(to.write(key, bytes, name));
    added += bytes.length;
    far?.(added / needed);
    return true;
  });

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
          : Effect.flatMap(Effect.orDie(encodeRecord(record.state === "moved" ? { ...record, state: "saved" } : record)), (text) => replace(`workspaces/${name}.json`, new TextEncoder().encode(text)));
      // The one in the copy names the saves that it still has.
      const last = name === undefined ? undefined : (yield* there(input.to.read(name)))?.record;
      const isKept = last !== undefined && last.state !== "deleted" && last.snapshot !== null;
      // Its saves are on their way out. The next copy knows how that went.
      if (record?.state === "deleting") return isKept ? undefined : yield* writeRecord;
      const wanted = yield* listIn(from.files, folder, here);
      if (record?.state !== "deleted" && typeof record?.snapshot === "string" && !wanted.has(`${folder}snapshots/${record.snapshot}`)) {
        why = "the storage does not have its last save";
        continue;
      }
      const { isSame, config } = yield* configOf(folder);
      const have = yield* listIn(to, folder, there);
      const missing = missingIn(wanted, have);
      let isWhole = true;
      for (const part of PARTS)
        for (const isThere of yield* Effect.forEach(missing.filter(([key]) => partOf(key) === part), ([key]) => copyNamed(key), AT_ONCE)) isWhole &&= isThere;
      const now = yield* listIn(from.files, folder, here);
      if (!isWhole || [...wanted.keys()].some((key) => !now.has(key))) {
        why = "its saves in the storage keep changing";
        continue;
      }
      const old = record?.state === "deleted" || wanted.size > 0 ? [...have.keys()].filter((key) => !now.has(key)) : [];
      const over = old.filter((key) => isOver(key) || !isSame);
      const removeOver = Effect.forEach(LAST_FIRST, (part) => Effect.forEach(over.filter((key) => partOf(key) === part), (key) => there(to.remove(key)), { ...AT_ONCE, discard: true }), { discard: true });
      // After a stop halfway, the older config says that this is not done.
      if (!isSame) yield* removeOver;
      if (config !== undefined) yield* there(to.write(`${folder}config`, config));
      // One that names no save waits too, for as long as the save of the one in the copy is there.
      const at = `workspaces/${name}.json`;
      const isLess = isKept && record !== undefined && (record.state === "deleted" || record.snapshot === null);
      if (!isLess || isOver(at) || over.includes(`${savesPrefix(last.workspace)}snapshots/${last.snapshot}`)) {
        yield* writeRecord;
        gone.delete(at);
      }
      size += sum(wanted);
      // Only now, because it has all that takes their place.
      if (isSame) yield* removeOver;
      // What came back, or went from here too, has to begin anew.
      const waits = new Set(old.filter((key) => !over.includes(key)));
      for (const key of [...gone.keys()]) if (key.startsWith(folder) && !waits.has(key)) gone.delete(key);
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
  for (const { name, folder } of listed.filter((one) => !isInCopy(input, one.name))) {
    const at = `workspaces/${name}.json`;
    const last = (yield* there(input.to.read(name)))?.record;
    // Without a record, an earlier try stopped halfway.
    if ((last === undefined && !gone.has(at)) || !isOver(at)) continue;
    // First, so that it never names a save that is gone.
    yield* there(to.remove(at));
    for (const theirs of new Set([...(last === undefined ? [] : [savesPrefix(last.workspace)]), ...(folder === undefined ? [] : [folder])])) {
      const have = [...(yield* listIn(to, theirs, there)).keys()];
      for (const part of LAST_FIRST) yield* Effect.forEach(have.filter((key) => partOf(key) === part), (key) => there(to.remove(key)), { ...AT_ONCE, discard: true });
      yield* there(to.remove(`${theirs}config`));
      for (const key of [...gone.keys()]) if (key.startsWith(theirs)) gone.delete(key);
    }
    gone.delete(at);
  }
  yield* there(to.write(GONE, new TextEncoder().encode(JSON.stringify(Object.fromEntries(gone)))));
  for (const { key } of small.filter(({ key }) => !OWN.has(key))) yield* copySmall(key);
  for (const folder of folders.filter((one) => !isRestic(one) && !APART.has(one)))
    yield* Effect.forEach((yield* here(from.files.all(folder))).filter(({ key }) => PLAIN.test(key)), ({ key }: StoredFile) => copySmall(key), { ...AT_ONCE, discard: true });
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

const Moved = Schema.fromJsonString(Schema.Struct({ to: Schema.String }));
type Closable = Pick<WorkspaceRecords["Service"], "files" | "read" | "names" | "write">;

/** Where all of this storage is now, or undefined if it is in use. */
export const movedTo = ({ readShared }: Pick<WorkspaceRecords["Service"], "readShared">) =>
  Effect.flatMap(readShared(MOVED), (stored) =>
    stored === undefined ? Effect.succeed(undefined) : Effect.match(Schema.decodeEffect(Moved)(stored.text), { onSuccess: ({ to }) => to, onFailure: () => "another place" }),
  );
export const sayMoved = (to: string) =>
  `Your storage is at ${to} now. Run \`roamspace machine add\` for this machine on one that uses it, or, with a bucket, \`roamspace setup --storage <file>\` here. Did \`roamspace storage move\` not finish? Run it again.`;

/** Why the storage cannot move now, for each workspace that has to be released first. */
export const busyIn = Effect.fn("copying.busyIn")(function* ({ names, read }: Pick<Closable, "names" | "read">) {
  const all = yield* Effect.forEach(yield* names, (name) => Effect.map(read(name), (stored) => ({ name, record: stored?.record })), AT_ONCE);
  return all.flatMap(({ name, record }) =>
    record?.state === "active"
      ? [`${name} runs on ${record.machine}. Release it there: roamspace release ${name}`]
      : record?.state === "deleting"
        ? [`The deletion of ${name} was interrupted. Finish it: roamspace delete ${name}`]
        : [],
  );
});

/** From here on, nothing starts in this storage anymore. A start at the same moment wins, and then this fails. */
export const closeStorage = Effect.fn("copying.closeStorage")(function* (records: Closable, to: string) {
  // Before the list, so that no new workspace is missed.
  yield* records.files.write(`${MOVED}.json`, new TextEncoder().encode(JSON.stringify({ to })));
  for (const name of yield* records.names) {
    const stored = yield* records.read(name);
    if (stored?.record.state === "saved") yield* records.write(name, { ...stored.record, state: "moved" }, stored.etag);
  }
  // Those that were started, or that someone deletes.
  const busy = yield* busyIn(records);
  if (busy.length > 0) return yield* refuse(busy.join("\n"));
});

/** Undoes that. */
export const openStorage = Effect.fn("copying.openStorage")(function* (records: Closable) {
  for (const name of yield* records.names) {
    const stored = yield* records.read(name);
    if (stored?.record.state === "moved") yield* records.write(name, { ...stored.record, state: "saved" }, stored.etag);
  }
  yield* forgetMove(records);
});
export const forgetMove = ({ files }: Pick<Closable, "files">) => files.remove(`${MOVED}.json`);
