/**
 * A message on the owner's phone when a workspace is no longer saved, and one when all are saved again. Each machine tells about its own
 * workspaces. About a machine that is silent, one of the others does. While the storage does not answer, nothing is saved, and each tells
 * that. The messages can go through a service of others, so they never have a name in them.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { WorkspaceStatus } from "./Host.ts";
import { type AllSaid, OVERDUE_MS } from "./machines.ts";
import { StorageUnavailableError } from "./Records.ts";
import { makeShared, type SharedRecords } from "./shared.ts";

export const MESSAGES = {
  works: "roamspace: this works. You get a message here when a workspace is no longer saved, and when all are saved again.",
  lost: "roamspace: a workspace is no longer saved. Ask an agent, or run `roamspace status`.",
  back: "roamspace: all workspaces are saved again.",
} as const;

/** Without encryption only on the tailnet or the local network. Not to this machine itself, because all machines use it. */
const NEAR = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)[\d.]+$|^\[f[cd][\da-f:]+\]$|^(?!localhost$)[a-z\d-]+$|\.(?:ts\.net|local|lan|internal|home\.arpa)$/u;
/** Why this cannot be the address, or undefined. */
export const wrongAddress = (address: string) => {
  const url = URL.parse(address);
  if (url === null || !["https:", "http:"].includes(url.protocol)) return "That is not an address. It looks like https://ntfy.sh/<a long random name>.";
  if (url.username !== "" || url.password !== "") return "An address with a user name or password does not work. With ntfy, use a topic that nobody can guess.";
  return url.protocol === "https:" || NEAR.test(url.hostname) ? undefined : "Use https. Only an address on your tailnet or local network can have http.";
};

const Settings = Schema.Struct({
  address: Schema.NonEmptyString,
  /** The machines with a workspace that is not saved, of which the owner heard that. And who told it, so that nobody else does. */
  told: Schema.Record(Schema.String, Schema.Struct({ at: Schema.Finite, by: Schema.NonEmptyString })),
  /** The owner did not hear yet that all are saved again, and when they last did. */
  isOpen: Schema.Boolean,
  wellAt: Schema.Finite,
});
export type Settings = typeof Settings.Type;

export const makeNotify = (records: SharedRecords) => {
  const { read, change } = makeShared({
    records,
    key: "notify",
    what: "address for messages",
    schema: Schema.NullOr(Settings),
    empty: null,
    failed: (detail, rejected, cause) => new StorageUnavailableError({ detail, rejected, cause }),
  });
  /** `next` gives undefined if there is nothing to do, or if another machine was first. Says if it was this one. */
  const changeTold = Effect.fnUntraced(function* (next: (before: Settings) => Settings | undefined) {
    let isMine = false;
    yield* change((before) => {
      const after = before === null ? undefined : next(before);
      isMine = after !== undefined;
      return Effect.succeed(after ?? before);
    });
    return isMine;
  });
  const without = ({ told, ...before }: Settings, machine: string) => {
    const { [machine]: gone, ...others } = told;
    return { wasThere: gone !== undefined, before, others };
  };
  return {
    read,
    /** Null ends the messages. */
    set: (address: string | null) => change((before) => Effect.succeed(address === null ? null : { told: {}, isOpen: false, wellAt: 0, ...before, address })),
    /** True for the one machine that has to tell it about this one. */
    claim: (machine: string, by: string, at: number) =>
      changeTold((before) => {
        const found = before.told[machine];
        if (found === undefined) return { ...before, isOpen: true, told: { ...before.told, [machine]: { at, by } } };
        // An earlier try can have got through.
        return found.by === by && found.at === at ? before : undefined;
      }),
    /** That message did not get through, or the machine is gone. */
    forget: (machine: string) =>
      changeTold((all) => {
        const { wasThere, before, others } = without(all, machine);
        return wasThere ? { ...before, told: others, isOpen: Object.keys(others).length > 0 } : undefined;
      }),
    /** That machine is well, so the next problem there is a new one. `toldAt` is for what it told while the storage did not answer. */
    isWell: (machine: string, toldAt: number | null) =>
      changeTold((all) => {
        const { wasThere, before, others } = without(all, machine);
        const isOpen = all.isOpen || (toldAt !== null && toldAt >= all.wellAt);
        return wasThere || isOpen !== all.isOpen ? { ...before, told: others, isOpen } : undefined;
      }),
    /** True for the one machine that has to tell that all are saved again. */
    claimWell: (at: number) => changeTold((before) => (before.isOpen ? { ...before, told: {}, isOpen: false, wellAt: at } : before.wellAt === at ? before : undefined)),
    /** That message did not get through. */
    undoWell: changeTold((before) => ({ ...before, isOpen: true })),
  };
};

/** What this machine keeps, for when the storage does not answer. */
export const Kept = Schema.Struct({
  address: Schema.NonEmptyString,
  /** When this machine told that something is not saved here. Null once that is over. */
  toldAt: Schema.NullOr(Schema.Finite),
});
export type Kept = typeof Kept.Type;

/** Often enough for what counts after 45 minutes. */
const STORAGE_EVERY_MS = 5 * 60_000;
/** Then this machine slept, or the storage was away. */
const GAP_MS = 15 * 60_000;
/** Since when it looks without a gap. What is old after one says nothing yet: others first need the time to save, or to say something. */
const makeSince = () => {
  let [since, last] = [0, Number.NEGATIVE_INFINITY];
  return (now: number) => {
    if (now - last > GAP_MS) since = now;
    last = now;
    return since;
  };
};
const isOverdue = (now: number, ...from: ReadonlyArray<number>) => now - Math.max(...from) > OVERDUE_MS;
const savedAt = (record: { readonly savedAt: string | null }) => (record.savedAt === null ? 0 : Date.parse(record.savedAt));

export interface WatchPorts {
  readonly here: string;
  readonly notify: ReturnType<typeof makeNotify>;
  readonly said: Effect.Effect<AllSaid, StorageUnavailableError>;
  /** All workspaces, and not only those here. */
  readonly all: Effect.Effect<{ readonly workspaces: ReadonlyArray<Pick<WorkspaceStatus, "record">>; readonly missing: string | null }, Error>;
  readonly load: Effect.Effect<Kept | undefined>;
  /** Undefined takes it away. It can fail without a word: on a disk that is read-only, the memory has to do. */
  readonly keep: (kept: Kept | undefined) => Effect.Effect<void>;
  readonly send: (address: string, text: string) => Effect.Effect<void, Error>;
}

export const makeWatch = ({ here, notify, said, all, load, keep, send }: WatchPorts) => {
  let kept: Kept | undefined;
  let isLoaded = false;
  const set = (next: Kept | undefined) => Effect.suspend(() => ((kept = next), keep(next)));
  const [ownSince, othersSince] = [makeSince(), makeSince()];
  /** When this last asked the storage, and when that last answered. */
  let [askedAt, answeredAt] = [Number.NEGATIVE_INFINITY, 0];
  /** Until when each workspace here is saved, and since when this machine has that one. */
  let own = new Map<string, { readonly until: number; readonly from: number }>();
  /** Silent machines without an active workspace, and when they wrote last. They cannot get one while they are silent. */
  const idle = new Map<string, number>();

  const askStorage = Effect.fnUntraced(function* (now: number, isWell: boolean) {
    const settings = yield* notify.read;
    answeredAt = now;
    if (settings === null) return kept === undefined ? undefined : yield* set(undefined);
    const { address, told } = settings;
    const toldAt = kept?.toldAt ?? null;
    if (isWell && (toldAt !== null || told[here] !== undefined)) yield* notify.isWell(here, toldAt);
    const next = { address, toldAt: isWell ? null : toldAt };
    if (kept?.address !== address || next.toldAt !== toldAt) yield* set(next);

    const machines = Object.entries(yield* said);
    const since = othersSince(now);
    const silent = machines.filter(([name, { at }]) => name !== here && told[name] === undefined && idle.get(name) !== at && isOverdue(now, at, since));
    // The owner can have heard already that all is well since this machine told it.
    const isOpen = settings.isOpen || (isWell && toldAt !== null && toldAt >= settings.wellAt);
    if (silent.length === 0 && !isOpen) return;
    const { workspaces, missing } = yield* all;
    const records = workspaces.flatMap(({ record }) => (record ? [record] : []));
    if (missing !== null || records.length < workspaces.length) return;
    const active = records.filter(({ state }) => state === "active");
    for (const [name, { at }] of silent) {
      const theirs = active.filter(({ machine }) => machine === name);
      if (theirs.length === 0) idle.set(name, at);
      // It can have saved after it last wrote. If this one cannot send it, another machine may.
      else if (theirs.some((record) => isOverdue(now, savedAt(record))) && (yield* notify.claim(name, here, now))) yield* Effect.tapError(send(address, MESSAGES.lost), () => notify.forget(name));
    }
    // One message for all that the owner heard of, and only if it is true for all workspaces.
    if (!isOpen || active.some((record) => isOverdue(now, savedAt(record)))) return;
    if (yield* notify.claimWell(now)) yield* Effect.tapError(send(address, MESSAGES.back), () => notify.undoWell);
  });

  const look = Effect.fn("notify.look")(function* (found: ReadonlyArray<Pick<WorkspaceStatus, "name" | "record" | "owned" | "container">>) {
    if (!isLoaded) kept = yield* load;
    isLoaded = true;
    const now = yield* Clock.currentTimeMillis;
    const since = ownSince(now);
    own = new Map(
      found.flatMap(({ name, record, owned, container }) => {
        const before = own.get(name);
        // The storage does not answer, or lost it.
        if (!record) return before === undefined && container !== "running" ? [] : [[name, before ?? { until: 0, from: now }] as const];
        if (!owned || record.state !== "active") return [];
        const until = savedAt(record);
        // It just came here, or went back to an older save. The first new save takes a while.
        return [[name, { until, from: before === undefined || until < before.until ? now : before.from }] as const];
      }),
    );

    if (now - askedAt >= STORAGE_EVERY_MS) {
      askedAt = now;
      const isWell = found.every(({ record }) => record) && [...own.values()].every(({ until }) => !isOverdue(now, until));
      yield* Effect.ignore(askStorage(now, isWell));
    }
    if (kept === undefined || kept.toldAt !== null) return;
    const isLate = [...own.values()].some(({ until, from }) => isOverdue(now, until, from, since));
    // Then nothing is saved anywhere. The machine with the storage can be off, so also one without a workspace tells it.
    if (!isLate && !isOverdue(now, answeredAt, since)) return;
    const { address } = kept;
    // This can come after a restart, or after another machine told it. Without the storage, nobody knows.
    const isMine = yield* Effect.orElseSucceed(notify.claim(here, here, now), () => undefined);
    if (isMine !== false) yield* Effect.tapError(send(address, MESSAGES.lost), () => (isMine ? notify.forget(here) : Effect.void));
    yield* set({ address, toldAt: now });
  });
  /** With the workspaces that this machine has, once a minute. What fails is tried again at the next look. */
  return (found: Parameters<typeof look>[0]) => Effect.ignore(look(found));
};
