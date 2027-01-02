import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { acquireLock } from "./lock.ts";
import * as WorkspaceContainers from "./Containers.ts";
import * as WorkspaceContents from "./Contents.ts";
import { isMoved, MOVED_AWAY } from "./copying.ts";
import { isRelease } from "./image.ts";
import * as WorkspaceRecords from "./Records.ts";
import * as WorkspaceSaves from "./Saves.ts";
import { stepOrLog } from "./steps.ts";
import type { Said, Work } from "./t3.ts";
import type { Keep } from "./thinning.ts";

const Claim = Schema.Struct({
  claim: Schema.String,
  workspace: Schema.String,
  /** The directory it runs. */
  state: Schema.String,
  /** The save that directory started from. */
  from: Schema.NullOr(Schema.String),
  /** It has a disk of its own. Before 0.18.0, a directory only had the files of `/state`. */
  disk: Schema.optionalKey(Schema.Boolean),
  /** The directory from before 0.18.0 that all its files come from. */
  made: Schema.optionalKey(Schema.String),
  /** It was started with Docker, or without. Missing in one of before 0.20.0. */
  docker: Schema.optionalKey(Schema.Boolean),
  /** The folder of this machine that it has at `/state/local`. It stays here after a move, and the next start here gets it again. */
  local: Schema.optionalKey(Schema.String),
});

/**
 * What this machine knows about its own copy. A claim always names the directory it runs, so
 * a claim that turns out to have won can never start an older copy.
 */
const Lease = Schema.Struct({
  id: Schema.String,
  phase: Schema.Literals(["idle", "running", "released", "fenced"]),
  current: Schema.NullOr(Claim),
  /** Claims whose write may have won. Cleared only once a later write is confirmed. */
  pending: Schema.Array(Claim),
  /**
   * The last published save of the current copy, and later ones whose publication is unconfirmed.
   * A record that names another save means these files are older, as after restoring this
   * machine's disk.
   */
  saved: Schema.Array(Schema.String),
  /** The number of the last published one, as in the record. Missing in a lease of before 0.18.0. */
  saves: Schema.optionalKey(Schema.Int),
  /** The record of `current`, as the service last saw it in the storage. An older copy of the storage can have another one, or none. */
  last: Schema.optionalKey(Schema.Struct({ etag: Schema.String, record: WorkspaceRecords.WorkspaceRecord })),
  /** Directories with work that no save contains. */
  kept: Schema.Array(Schema.String),
  /** The workspace whose deletion began here. The name can belong to a newer one before it ends. */
  deleting: Schema.NullOr(Schema.String),
  /** The folder that it had at `/state/local`, while that deletion is not done: a repeated one asks about it again. */
  local: Schema.optionalKey(Schema.String),
});
type Lease = typeof Lease.Type;

const decodeLease = Schema.decodeEffect(Schema.fromJsonString(Lease));
const encodeLease = Schema.encodeEffect(Schema.fromJsonString(Lease));

export class WorkspaceRefusedError extends Schema.TaggedError<WorkspaceRefusedError>()(
  "WorkspaceRefusedError",
  {
    reason: Schema.Literals([
      "missing",
      "exists",
      "owned-elsewhere",
      "no-save",
      "claimed-first",
      "busy",
      "unreadable",
      "changed",
      "local-state",
      "image",
      "moved",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type WorkspaceHostError =
  | WorkspaceRefusedError
  | WorkspaceRecords.StorageUnavailableError
  | WorkspaceContainers.ContainerError
  | WorkspaceSaves.SaveError
  | WorkspaceContents.WorkspaceContentsError;

export interface StartInput {
  readonly name: string;
  /** Only `create` may write a workspace's first record. */
  readonly create?:
    | { readonly image: string; readonly docker?: boolean; readonly devices?: boolean; readonly local?: string | undefined; readonly timeZone?: string }
    | undefined;
  /** Switches to this image, which is how T3 Code inside is updated. */
  readonly image?: string | undefined;
  /** Switches Docker inside it on or off. It is on by default. */
  readonly docker?: boolean | undefined;
  /** Gives it KVM and the GPU of its machine, or takes them away. */
  readonly devices?: boolean | undefined;
  /** Gives it this folder of the machine at `/state/local`, for files that no save has, or takes that away. The folder itself stays. */
  readonly local?: string | false | undefined;
  /** Switches to this time zone. */
  readonly timeZone?: string | undefined;
  /** Also if it runs here already, with nothing to change. */
  readonly restart?: boolean | undefined;
  /** The same for only T3 Code, if `canRestartT3` says that this works. Then all else in it goes on. */
  readonly onlyT3?: boolean | undefined;
  /** Also if an agent is busy. T3 Code then tries to continue its turn after the start. */
  readonly interrupt?: boolean | undefined;
  /** The owner's explicit decision after losing the machine that has it. */
  readonly continueFromLastSave?: boolean | undefined;
  /** Goes back to this save, after a save of how it is now. Not together with `continueFromLastSave`. */
  readonly save?: string | undefined;
}

export interface RemovalInput {
  readonly name: string;
  /** Also when the machine that has it is lost, or its threads are unreadable. */
  readonly force: boolean;
}

export interface Removal {
  readonly workspace: string;
  /**
   * `files`: this machine's old files of a workspace that is deleted already. `rest`: what an
   * interrupted deletion left. `everything`: a workspace that still exists.
   */
  readonly scope: "files" | "rest" | "everything";
  readonly record: WorkspaceRecords.WorkspaceRecord;
  /** Directories here with work that no save contains. */
  readonly kept: ReadonlyArray<string>;
}

/** What is left on this machine of a workspace that moved away, or that was continued elsewhere. No start needs it. */
export interface OldCopy {
  readonly directory: string;
  /** All its work is in the saves. */
  readonly saved: boolean;
}

export interface StartResult {
  /** The machine that still held the workspace, after an explicit takeover. */
  readonly continuedFrom: string | null;
  /** After it went back to an older save: the one with how it was until then. */
  readonly before?: string;
  /** It ran already, and only T3 Code in it restarted. */
  readonly onlyT3?: boolean;
}

export interface Saved {
  readonly id: string;
  /** It has the work until then. In milliseconds. */
  readonly at: number;
}

export interface History {
  /** The oldest first. */
  readonly saves: ReadonlyArray<WorkspaceSaves.Save>;
  /** The newest save that has it. Undefined if none does, or if nobody asked for a file. */
  readonly newest?: (WorkspaceSaves.Save & WorkspaceSaves.Entry) | undefined;
  /** Each version of a file, the newest first, with the first save that has it. Of a folder, nobody can tell. */
  readonly versions: ReadonlyArray<WorkspaceSaves.Save & WorkspaceSaves.Entry>;
  /** There are older saves, which it did not look at. */
  readonly hasOlder: boolean;
}

export type SupervisedState =
  | "not-here"
  | "running"
  | "started"
  /** Work goes on, but nothing new starts until ownership can be checked. */
  | "offline"
  /** As offline, because the bucket no longer accepts this machine's credentials. */
  | "storage-refused"
  | "record-missing"
  | "released"
  | "fenced";

/** What its agents do. `awaited` is work in the background that they wait for, after their turn. */
export interface WorkspaceWork extends WorkspaceContents.WorkspaceRuns {
  readonly awaited: number;
}

/** What holds up a stop. */
export interface Busy {
  /** With the titles of the threads, or with how to stop a job. */
  readonly text: string;
  /** Only how many, for the storage. */
  readonly brief: string;
}
const MOST_TITLES = 3;
/** Those that wait for the user come first: they can wait forever. */
export const describeWork = (work: Work, hasTitles: boolean): string =>
  (
    [
      [work.asks, "waits for your answer", "wait for your answer"],
      [work.works, "is at work", "are at work"],
      [work.awaits, "waits for its work in the background", "wait for their work in the background"],
    ] as const
  )
    .filter(([titles]) => titles.length > 0)
    .map(([titles, one, more], i, all) => {
      const shown = hasTitles ? titles.filter((title) => title !== "").slice(0, MOST_TITLES) : [];
      const names = [...shown.map((title) => `"${title}"`), ...(shown.length < titles.length ? [`and ${titles.length - shown.length} more`] : [])];
      const what = i > 0 ? "" : titles.length === 1 ? "thread " : "threads ";
      return `${i > 0 && i === all.length - 1 ? "and " : ""}${titles.length} ${what}${titles.length === 1 ? one : more}${shown.length === 0 ? "" : ` (${names.join(", ")})`}`;
    })
    .join(", ");

export interface WorkspaceStatus {
  readonly name: string;
  readonly phase: Lease["phase"];
  readonly kept: ReadonlyArray<string>;
  /** Old copies here with work that is all in the saves. */
  readonly old: ReadonlyArray<string>;
  readonly container: WorkspaceContainers.ContainerStatus | "unknown";
  /** Null when the bucket has none, undefined when the bucket did not answer. */
  readonly record: Omit<WorkspaceRecords.WorkspaceRecord, "claim"> | null | undefined;
  readonly owned: boolean;
  /** Why `record` is undefined. */
  readonly silence?: string;
}

/** The newest ones that a search looks at. That is a few days without thinning, and much longer with it. */
const MOST_SEARCHED = 1000;
/** Then nobody starts a released workspace just now. */
const RESTS_MS = 24 * 3_600_000;
/** Often enough that a save reads few pieces, and seldom enough that this writes much less than the saves read. */
const GATHER_EVERY_MS = 6 * 3_600_000;
/** More than a workspace starts between two copies of the storage. */
const MOST_BEFORE = 20;
/** What the last save has, for a message. */
const untilOf = ({ savedAt }: Pick<WorkspaceRecords.WorkspaceRecord, "savedAt">) => (savedAt === null ? "none" : `work until ${savedAt}`);
/** For everything else on the disk. */
const ROOM_LEFT = 1024 ** 3;

type Chosen = Pick<WorkspaceRecords.WorkspaceRecord, "workspace" | "image" | "imageCode">;

export class WorkspaceHost extends Context.Service<
  WorkspaceHost,
  {
    readonly start: (input: StartInput) => Effect.Effect<StartResult, WorkspaceHostError>;
    /** Gets an image: from the bucket if it has a copy, or by building or pulling it. */
    readonly fetch: (image: string) => Effect.Effect<void, WorkspaceHostError>;
    /** Makes all ready for a start, or tells why this machine cannot run a workspace. Only for an image that the owner named just now. */
    readonly prepare: (image: string) => Effect.Effect<void, WorkspaceHostError>;
    /** The same for the image that the storage names for a workspace, if the owner chose that. */
    readonly prepareFor: (name: string, record: Chosen) => Effect.Effect<void, WorkspaceHostError>;
    /** Fails if nothing shows that the owner chose the image that the storage names for it. */
    readonly mustBeChosen: (name: string, record: Chosen) => Effect.Effect<unknown, WorkspaceHostError>;
    /** The same for Docker in a workspace, which works without it. */
    readonly prepareDocker: Effect.Effect<void, WorkspaceHostError>;
    /** Keeps Docker running beside a workspace that runs here. It does not wait until Docker is ready: ask again. Fails with what is wrong. */
    readonly docker: (name: string) => Effect.Effect<"off" | WorkspaceContainers.DockerState, WorkspaceHostError>;
    /** What a workspace with `devices` gets on this machine. */
    readonly devices: Effect.Effect<WorkspaceContainers.Devices, WorkspaceHostError>;
    /** The folder here that a workspace has at `/state/local`, or had until it moved away. Undefined if there is none. */
    readonly localFolder: (name: string) => Effect.Effect<string | undefined, WorkspaceHostError>;
    /** How many bytes are in a folder that agents write in. Undefined if that takes too long to count. */
    readonly measure: (directory: string) => Effect.Effect<number | undefined>;
    /** Gives the bucket a copy of an image that is built here, once this machine has it. */
    readonly shareImage: (
      image: string,
    ) => Effect.Effect<"not here yet" | "kept" | "nothing to do", WorkspaceHostError>;
    /** Saves it, and lets another machine continue with it. */
    readonly release: (name: string) => Effect.Effect<void, WorkspaceHostError>;
    /** Saves without stopping. A running turn is saved as if the machine had lost power. */
    readonly save: (name: string, note?: string) => Effect.Effect<Saved, WorkspaceHostError>;
    /** The save that someone means: this one, or else the last one, or the last until `before`, in milliseconds. */
    readonly pick: (
      name: string,
      which: { readonly save?: string | undefined; readonly before?: number | undefined },
    ) => Effect.Effect<WorkspaceSaves.Save, WorkspaceHostError>;
    /** How much room its last save needs here, in bytes, beside the old copy if there is one. */
    readonly weigh: (name: string) => Effect.Effect<number, WorkspaceHostError>;
    /** How much all of its last save needs, without a look at the old copy, which can take minutes. Undefined if the save does not tell. */
    readonly weighMost: (name: string) => Effect.Effect<number | undefined, WorkspaceHostError>;
    /** What its saves have at `file`, or all of them without one. Also of a workspace on another machine. */
    readonly history: (name: string, file?: string) => Effect.Effect<History, WorkspaceHostError>;
    /**
     * Puts a file or folder of a save in `directory`, which is empty, under its own name. Nothing of the workspace changes. Without
     * `save`, it is the newest one that has it. Refuses if a disk has no room for it. An agent copies it, so for a workspace
     * it also needs room on the disk of that, and the files keep their users. For the owner of this machine, they are all theirs.
     */
    readonly bring: (input: {
      readonly name: string;
      /** Several are all from one save, and come with the folders above them. */
      readonly file: string | ReadonlyArray<string>;
      readonly save?: string | undefined;
      /** Only saves until then, in milliseconds. */
      readonly before?: number | undefined;
      readonly directory: string;
      readonly for: "workspace" | "owner";
    }) => Effect.Effect<WorkspaceSaves.Save & WorkspaceSaves.Entry, WorkspaceHostError>;
    /** Writes what a save has to the file `target`: see `list` in Saves.ts. Without `save`, it is the last one, or the last until `before`. */
    readonly names: (input: {
      readonly name: string;
      readonly save?: string | undefined;
      readonly before?: number | undefined;
      readonly target: string;
    }) => Effect.Effect<WorkspaceSaves.Save, WorkspaceHostError>;
    /** Deletes what `bring` brought, or a folder that a workspace had at `/state/local`. */
    readonly erase: (directory: string) => Effect.Effect<void>;
    /** How many saves there are, and how many of them `keep` would delete. */
    readonly weighKeep: (
      name: string,
      keep: Keep,
    ) => Effect.Effect<{ readonly saves: number; readonly surplus: number }, WorkspaceHostError>;
    /** Deletes the old saves that `keep` does not need, and says how many. Null if that is not up to this machine now. */
    readonly thin: (name: string, keep: Keep) => Effect.Effect<number | null, WorkspaceHostError>;
    /**
     * Checks its saves, and reads one part of their data. Says what is damaged, or null. "elsewhere" if this machine does not have the
     * workspace, and "later" while an agent works or the storage does not answer.
     */
    readonly check: (name: string, part: number) => Effect.Effect<"elsewhere" | "later" | { readonly damage: string | null }, WorkspaceHostError>;
    /** What `remove` would delete, or why it would refuse. Changes nothing. */
    readonly planRemoval: (input: RemovalInput) => Effect.Effect<Removal, WorkspaceHostError>;
    /** Carries out `planned`, or refuses if it would now do more. Repeat it after an interruption. */
    readonly remove: (
      input: RemovalInput & { readonly planned: Removal },
    ) => Effect.Effect<void, WorkspaceHostError>;
    /** The old copies here, which `removeCopies` deletes, and how many bytes that frees at least, if this machine can tell. */
    readonly oldCopies: (
      name: string,
    ) => Effect.Effect<{ readonly copies: ReadonlyArray<OldCopy>; readonly frees: number | undefined }, WorkspaceHostError>;
    /**
     * Deletes exactly these old copies, and nothing in the storage. Refuses if they are not the ones that are here now. What its Docker
     * has on this machine stays: volumes from before 0.20.0 can wait there, and no save has those.
     */
    readonly removeCopies: (name: string, planned: ReadonlyArray<OldCopy>) => Effect.Effect<void, WorkspaceHostError>;
    /** One supervision step. Safe to repeat after any interruption. */
    readonly supervise: (name: string) => Effect.Effect<SupervisedState, WorkspaceHostError>;
    /**
     * What agents do here that a stop would cut short, or with `onlyT3` a restart of T3 Code. Null if there is nothing. Without the turn
     * that runs in the thread `but`.
     */
    readonly busy: (name: string, options?: { readonly but?: string | undefined; readonly onlyT3?: boolean }) => Effect.Effect<Busy | null, WorkspaceHostError>;
    /** Whether T3 Code can restart in it while all else goes on: the same one, or the one of `image` after `prepare`. */
    readonly canRestartT3: (name: string, image?: string) => Effect.Effect<boolean, WorkspaceHostError>;
    readonly runs: (
      name: string,
    ) => Effect.Effect<WorkspaceWork, WorkspaceHostError>;
    /** The last messages of a thread. */
    readonly chat: (
      name: string,
      thread: string,
      most: number,
    ) => Effect.Effect<ReadonlyArray<Said>, WorkspaceHostError>;
    readonly status: (name: string) => Effect.Effect<WorkspaceStatus, WorkspaceHostError>;
    /** Whether it runs here, and only a restart gives it all of this version. */
    readonly isOutdated: (workspace: Pick<WorkspaceStatus, "name" | "record" | "owned">) => Effect.Effect<boolean, WorkspaceHostError>;
    readonly exec: (
      name: string,
      args: ReadonlyArray<string>,
      options?: { readonly stdin?: string; readonly show?: boolean },
    ) => Effect.Effect<string, WorkspaceHostError>;
    /** Runs a command, and gives each line that it prints, without what a terminal would act on. Gives its exit code. */
    readonly hear: (name: string, args: ReadonlyArray<string>, line: (text: string) => void) => Effect.Effect<number, WorkspaceHostError>;
    /** Runs a command with this program's own input and output. Gives its exit code. */
    readonly enter: (
      name: string,
      args: ReadonlyArray<string>,
      terminal: boolean,
    ) => Effect.Effect<number, WorkspaceHostError>;
    /** Workspaces with anything on this machine. */
    readonly local: Effect.Effect<ReadonlyArray<string>>;
    /** Those, and all others in the bucket. `missing` says why the others are not there. */
    readonly all: Effect.Effect<
      { readonly workspaces: ReadonlyArray<WorkspaceStatus>; readonly missing: string | null },
      WorkspaceHostError
    >;
    /** What `all` says of this one, without a look at the others. */
    readonly one: (
      name: string,
    ) => Effect.Effect<
      { readonly workspaces: ReadonlyArray<WorkspaceStatus>; readonly missing: string | null },
      WorkspaceHostError
    >;
  }
>()("roamspace/WorkspaceHost") {}

const make = Effect.fn("WorkspaceHost.make")(function* (options: {
  readonly directory: string;
  readonly machine: string;
  /** The save key. */
  readonly keyFile: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const records = yield* WorkspaceRecords.WorkspaceRecords;
  const containers = yield* WorkspaceContainers.WorkspaceContainers;
  const saves = yield* WorkspaceSaves.WorkspaceSaves;
  const contents = yield* WorkspaceContents.WorkspaceContents;

  const root = (name: string) => path.join(options.directory, name);
  const stateDir = (name: string, state: string) => path.join(root(name), "states", state);
  const statesDir = (name: string) => path.join(root(name), "states");
  /** The files of `/state`. */
  const homeDir = (name: string, { state, disk }: Pick<typeof Claim.Type, "state" | "disk">) =>
    disk === true ? path.join(stateDir(name, state), "state") : stateDir(name, state);
  const tmpDir = (name: string) => path.join(root(name), "tmp");
  /** What a save uploads while the workspace goes on. */
  const stageDir = (name: string) => path.join(root(name), "stage");
  const uuid = Effect.orDie(random.uuidV4());
  const refuse = (reason: WorkspaceRefusedError["reason"], detail: string) =>
    new WorkspaceRefusedError({ reason, detail });
  const localFailure = (cause: { readonly message: string }) =>
    refuse("local-state", `Could not use this machine's workspace files. ${cause.message}`);
  const local = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, localFailure);

  const changeStates = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      contents.protect(statesDir(name), "open"),
      () => effect,
      () => Effect.ignore(contents.protect(statesDir(name))),
    );

  const readLease = Effect.fn("WorkspaceHost.readLease")(function* (name: string) {
    const file = path.join(root(name), "lease.json");
    if (!(yield* local(fs.exists(file)))) return undefined;
    return yield* local(Effect.flatMap(fs.readFileString(file), decodeLease));
  });
  const syncPath = (target: string) =>
    Effect.scoped(Effect.flatMap(fs.open(target), (file) => file.sync));
  const keep = Effect.fn("WorkspaceHost.keep")(function* (name: string, lease: Lease) {
    const file = path.join(root(name), "lease.json");
    yield* local(
      Effect.gen(function* () {
        const temporary = `${file}.next`;
        yield* fs.writeFileString(temporary, yield* encodeLease(lease), { mode: 0o600 });
        yield* syncPath(temporary);
        yield* fs.rename(temporary, file);
        // A power loss must not bring back the lease this one replaced.
        yield* syncPath(root(name));
      }),
    );
    return lease;
  });

  /** One operation at a time per workspace on this machine, across processes. */
  const exclusively = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      local(
        Effect.andThen(
          fs.makeDirectory(statesDir(name), { recursive: true, mode: 0o700 }),
          Effect.tryPromise({
            try: () => acquireLock(path.join(root(name), "workspace")),
            catch: (cause) => localFailure(cause instanceof Error ? cause : { message: "" }),
          }),
        ),
      ),
      // Also after a crash that left it open.
      () => Effect.andThen(contents.protect(statesDir(name)), effect),
      // A lock file that cannot be removed names this process, so it dies with it.
      (release) =>
        Effect.sync(() => {
          try {
            release();
          } catch {}
        }),
    );

  const owns = (
    stored: WorkspaceRecords.StoredRecord | undefined,
    lease: Lease | undefined,
  ): boolean =>
    stored !== undefined &&
    lease?.current?.claim === stored.record.claim &&
    // Released, or lost to another machine: then the storage went back to a copy from before that, and the newest work is elsewhere.
    (stored.record.state !== "active" || lease.phase === "running") &&
    ([lease.current.from, ...lease.saved].includes(stored.record.snapshot) || wentBack(stored, lease));

  /**
   * From `roamspace storage primary` on, nothing changes in the old place anymore. This comes after the read of the record, and before its
   * write: each record gets a mark once the storage says that it moves, so that a write from before that no longer fits.
   */
  const mustBeInUse = Effect.flatMap(isMoved(records), (moved) => (moved ? refuse("moved", MOVED_AWAY) : Effect.void));

  /**
   * The storage is an older copy, as after its machine broke: it has this claim, with a save from before the last one
   * that this machine wrote down. Then the files here are the newest, and the next save repairs it. After a release, the
   * newest can be elsewhere. With an older disk here, it is this lease that has the lower number. Not by time: a clock can
   * go back.
   */
  const wentBack = ({ record }: WorkspaceRecords.StoredRecord, lease: Lease) =>
    lease.phase === "running" &&
    lease.saves !== undefined &&
    (record.saves ?? 0) < lease.saves;

  /**
   * The storage is an older copy, with a claim from before the one of what runs here, or none. Nobody else can have gone on from it:
   * that would be a claim which this one did not come after. So this takes its place, and the next save repairs the rest.
   */
  const repair = Effect.fn("WorkspaceHost.repair")(function* (name: string, lease: Lease, stored: WorkspaceRecords.StoredRecord | undefined) {
    const last = lease.last?.record;
    if (last === undefined || lease.phase !== "running" || last.claim !== lease.current?.claim) return undefined;
    if (stored !== undefined && last.before?.includes(stored.record.claim) !== true) return undefined;
    yield* mustBeInUse;
    const known = stored?.record.workspace === last.workspace ? stored.record : undefined;
    const { saves: count, ...rest } = last;
    // Its saves are where that copy has them, which can be another place than before.
    const record = WorkspaceRecords.placedIn({ ...rest, snapshot: known?.snapshot ?? null, savedAt: known?.savedAt ?? null, ...(known?.saves === undefined ? {} : { saves: known.saves }) }, known?.storage);
    const saves = lease.saves ?? count;
    const next = yield* keep(name, { ...lease, saved: [...lease.saved, ...(record.snapshot === null ? [] : [record.snapshot])], ...(saves === undefined ? {} : { saves }) });
    if (!(yield* records.write(name, record, stored?.etag ?? null))) return undefined;
    yield* Effect.logInfo("The storage is an older copy, and hears again that this workspace is here", { name });
    return { lease: next, stored: yield* records.read(name) };
  });

  /**
   * The storage went back to before this machine released it. Then nobody can tell which files are the newest. By the
   * number of saves, because each start has a claim of its own. One from before 0.18.0 has no number.
   */
  const isOlder = (record: WorkspaceRecords.WorkspaceRecord, lease: Lease) =>
    (record.saves ?? 0) < (lease.saves ?? 0) ||
    // Another machine went on from the older one.
    (record.saves !== undefined && record.saves === lease.saves && !lease.saved.includes(record.snapshot ?? "")) ||
    (record.state === "active" && lease.phase === "released" && lease.current?.claim === record.claim);

  /**
   * As `isOlder`, and then another machine went on from there. Its saves can be more than the ones here by now, and still not have the work
   * here: whoever goes on from this copy begins with all its saves, so a lower number after its claim is from an older storage.
   */
  const isPassed = ({ claim, before = [], counts = [] }: WorkspaceRecords.WorkspaceRecord, { current, saves = 0 }: Lease) => {
    // Nobody came after it.
    if (current === null || current.claim === claim) return false;
    const at = before.lastIndexOf(current.claim);
    // Without its claim, all of them are from after it, or the storage never heard of it.
    return counts.slice(at < 0 ? 0 : Math.max(0, at - before.length + counts.length)).some((count) => count < saves);
  };

  /**
   * What `lease` still names here without a need: the copies that it kept, and the last one, if this machine lost the workspace or
   * released it to another. `without` goes on naming that last one, so that a new workspace with this name gets nothing of its Docker.
   */
  const copiesOf = Effect.fn("WorkspaceHost.copiesOf")(function* (name: string, lease: Lease, stored: WorkspaceRecords.StoredRecord) {
    const { current, kept, phase } = lease;
    const isLost = current !== null && lease.pending.length === 0 && !owns(stored, lease);
    const last = isLost && (yield* local(fs.exists(stateDir(name, current.state)))) ? current : undefined;
    const isReleased = phase === "released" && last?.workspace === stored.record.workspace;
    const isNewest = isReleased && (isOlder(stored.record, lease) || isPassed(stored.record, lease));
    const isSaved =
      isReleased &&
      // Before 0.18.0, no save had the folder `cache`.
      last.disk === true &&
      stored.record.snapshot !== null &&
      !kept.includes(last.state) &&
      !isNewest;
    const copies = [...new Set([...kept, ...(last === undefined ? [] : [last.state])])].map(
      (state): OldCopy => ({ directory: stateDir(name, state), saved: isSaved && state === last.state }),
    );
    const without: Lease = { ...lease, kept: [], ...(isLost ? { phase: "released" } : {}) };
    /** With work that no save has, as far as this machine can tell. */
    const unsaved = [...new Set([...kept, ...(isNewest ? [last.state] : [])])].map((state) => stateDir(name, state));
    return { copies, without, isLost, unsaved };
  });

  /** False if they are gone, such as with a disk that is not mounted or a backup that left them out. */
  const hasFiles = Effect.fn("WorkspaceHost.hasFiles")(function* (
    name: string,
    lease: Lease,
    stored: WorkspaceRecords.StoredRecord | undefined,
  ) {
    if (lease.current === null) return false;
    const home = homeDir(name, lease.current);
    if (!(yield* local(fs.exists(home)))) return false;
    if (lease.current.disk === true) {
      const system = yield* Effect.option(fs.stat(path.join(stateDir(name, lease.current.state), "system")));
      // By its size, because an agent can have closed `/` to this machine's user. An empty folder has none on btrfs.
      if (system._tag === "None" || Number(system.value.size) === 0) return false;
    }
    // Only a new workspace has nothing yet.
    return stored?.record.snapshot === null || (yield* local(fs.readDirectory(home))).length > 0;
  });

  /** Adopts a claim that won although its reply never arrived. */
  const settled = (lease: Lease, stored: WorkspaceRecords.StoredRecord | undefined): Lease => {
    const won = lease.pending.find(({ claim }) => claim === stored?.record.claim);
    return won === undefined ? lease : adopt(lease, won);
  };
  const settle = Effect.fn("WorkspaceHost.settle")(function* (
    name: string,
    lease: Lease,
    stored: WorkspaceRecords.StoredRecord | undefined,
  ) {
    const next = settled(lease, stored);
    return next === lease ? lease : yield* keep(name, next);
  });
  const freshLease = Effect.map(uuid, (id): Lease => ({
    id,
    phase: "idle",
    current: null,
    pending: [],
    saved: [],
    kept: [],
    deleting: null,
  }));
  const adopt = ({ saves, ...lease }: Lease, won: typeof Claim.Type): Lease => ({
    ...lease,
    // Of the same files. Another copy has its own.
    ...(saves !== undefined && [won.state, won.made].includes(lease.current?.state) ? { saves } : {}),
    phase: "running",
    current: won,
    pending: [],
    saved: [],
    deleting: null,
    // A copy that was not released may hold work the new one does not.
    kept: (lease.current === null || lease.phase === "released"
      ? lease.kept
      : [...new Set([...lease.kept, lease.current.state])]
    ).filter((state) => state !== won.state && state !== won.made),
  });

  /** After an interrupted release, this machine does not know yet which save that was. */
  const releasedAs = (lease: Lease, { snapshot, saves }: WorkspaceRecords.WorkspaceRecord): Lease => ({
    ...lease,
    phase: "released",
    ...(snapshot === null ? {} : { saved: [snapshot] }),
    ...(saves === undefined ? {} : { saves }),
  });

  const specOf = (name: string, lease: Lease, record: WorkspaceRecords.WorkspaceRecord) => ({
    id: lease.id,
    name,
    image: record.image,
    directory: stateDir(name, lease.current!.state),
    tmp: tmpDir(name),
    local: lease.current!.local,
    docker: record.docker !== false,
    devices: record.devices === true,
    timeZone: record.timeZone,
  });

  const fetch = Effect.fn("WorkspaceHost.fetch")(function* (image: string) {
    const built = yield* containers.built(image);
    if (built?.present === false) {
      const copy = yield* saves.findImage(built.tag).pipe(Effect.orElseSucceed(() => undefined));
      if (copy !== undefined) {
        yield* stepOrLog("Getting the workspace image from the storage");
        yield* saves.loadImage(copy, built.load).pipe(
          Effect.andThen(containers.loaded(built.tag)),
          Effect.catch((error) => Effect.logWarning(error.message)),
        );
      }
    }
    yield* containers.fetch(image);
  });
  /** An image that the owner chose, for a record. */
  const choice = Effect.fn("WorkspaceHost.choice")(function* (workspace: string, image: string) {
    if (isRelease(image)) return { image };
    const key = yield* local(fs.readFileString(options.keyFile));
    return { image, imageCode: WorkspaceRecords.codeOfImage(key, { workspace, image }) };
  });
  /** Before anything is done with the image of a record. One that this machine used before 0.31.0 has no code, and is here already. */
  const mustBeChosen = Effect.fn("WorkspaceHost.mustBeChosen")(function* (name: string, { workspace, image, imageCode }: Chosen) {
    const chosen: Chosen = { workspace, ...(yield* choice(workspace, image)) };
    if (chosen.imageCode === imageCode || (imageCode === undefined && (yield* containers.isPrepared(image)))) return chosen;
    return yield* refuse(
      "image",
      `Your storage says that ${name} starts from the image ${image}, and nothing shows that you chose that. Did you? Then run \`roamspace start ${name} --image ${image}\`. If not, someone else can write in your storage: give it a new key, and choose the image with \`roamspace start ${name} --t3 <version>\`.`,
    );
  });
  const prepare = Effect.fn("WorkspaceHost.prepare")(function* (image: string) {
    yield* containers.canRun;
    yield* contents.canCreate(options.directory);
    yield* fetch(image);
    yield* containers.prepare(image);
  });

  // In this order: an image that is prepared here counts as chosen.
  const prepareFor = (name: string, record: Chosen) => Effect.andThen(mustBeChosen(name, record), prepare(record.image));

  /** Keeps a copy of an image that this machine built, unless the bucket has one. */
  const shareImage = Effect.fn("WorkspaceHost.shareImage")(function* (image: string) {
    const built = yield* containers.built(image);
    if (built === null) return "nothing to do" as const;
    // After an update, the workspace still runs the image of the version before.
    if (!built.present) return "not here yet" as const;
    if ((yield* saves.findImage(built.tag)) !== undefined) return "nothing to do" as const;
    yield* saves.keepImage(built.tag, built.save);
    return "kept" as const;
  });

  /**
   * Makes a disk with only a system on it. Nothing names it until a claim does, so an interruption leaves nothing but what
   * the next one removes. `from` is a directory that no lease names yet.
   */
  const furnish = Effect.fn("WorkspaceHost.furnish")(function* (name: string, lease: Lease, image: string, from?: string) {
    yield* removeUnused(name, lease, from);
    const state = yield* uuid;
    yield* changeStates(name, contents.create(stateDir(name, state)));
    yield* containers.furnish(image, name, stateDir(name, state)).pipe(Effect.onError(() => forget(name, state)));
    return state;
  });
  const forget = (name: string, state: string) =>
    Effect.ignore(changeStates(name, discard(stateDir(name, state))));

  /**
   * The folder for `/state/local`: `wanted`, or the one of last time here, or one of its own on a machine that never had any. A folder
   * that is gone can be on a disk that is not mounted, and an empty one in its place would look as if all files were lost.
   */
  const prepareLocal = Effect.fn("WorkspaceHost.prepareLocal")(function* (name: string, { current }: Lease, workspace: string, wanted: string | undefined) {
    const last = current?.workspace === workspace ? current.local : undefined;
    const folder = wanted ?? last ?? path.join(root(name), "local");
    if (wanted === undefined && last !== undefined && !(yield* local(fs.exists(folder))))
      return yield* refuse(
        "local-state",
        `The folder that ${name} has at ${WorkspaceContainers.LOCAL} is gone: ${folder}. Is it on a disk that is not mounted? If it is lost, choose an empty one with \`roamspace start ${name} --local <folder>\`.`,
      );
    const real = yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(fs.access(folder, { readable: true, writable: true })),
      Effect.andThen(fs.realPath(folder)),
      Effect.mapError(({ message }) => refuse("local-state", `This user cannot make ${folder}, or cannot write in it. ${message}`)),
    );
    const all = yield* local(fs.realPath(options.directory));
    const holds = (outer: string, inner: string) => path.join(inner, path.sep).startsWith(path.join(outer, path.sep));
    // Agents can do anything in it, and that folder decides what runs here.
    if (wanted !== undefined && wanted !== last && (holds(real, all) || holds(all, real)))
      return yield* refuse("local-state", `${folder} has the files of roamspace itself in it, or is one of those. Choose a folder with nothing else in it.`);
    return folder;
  });

  /**
   * Takes a new claim on the files in `from`. Every launch goes through here. Files from before 0.18.0 get a disk of their
   * own first, which is `ready` if it has its system already. They stay as they are until a save has the new disk, so a stop
   * at any moment loses nothing, and the next start does it again. `instead` is a directory whose work is all in a save: the next
   * one deletes it.
   */
  const claim = Effect.fn("WorkspaceHost.claim")(function* (
    name: string,
    lease: Lease,
    from: Pick<typeof Claim.Type, "state" | "disk">,
    stored: WorkspaceRecords.StoredRecord | undefined,
    base: Pick<
      WorkspaceRecords.WorkspaceRecord,
      "workspace" | "image" | "imageCode" | "docker" | "devices" | "local" | "timeZone" | "snapshot" | "savedAt" | "saves" | "storage"
    >,
    { ready, instead, wanted }: { readonly ready?: string | undefined; readonly instead?: string | undefined; readonly wanted?: string | undefined } = {},
  ) {
    const { image, imageCode } = yield* mustBeChosen(name, base);
    const folder = base.local === true ? yield* prepareLocal(name, lease, base.workspace, wanted) : undefined;
    // A claim on an image that cannot run would take the workspace from a machine that can.
    yield* prepare(base.image);
    const { workspace } = base;
    // The one that had this name here was deleted, perhaps on another machine. The new one gets nothing of its Docker.
    if (stored !== undefined && lease.current !== null && lease.current.workspace !== workspace)
      yield* containers.forgetDocker(lease.id);
    // Something of ours may still run here, also after a takeover.
    yield* containers.stop(lease.id);
    let { state } = from;
    if (from.disk !== true) {
      state = ready ?? (yield* furnish(name, lease, base.image, from.state));
      yield* containers.adopt(stateDir(name, from.state), homeDir(name, { state, disk: true })).pipe(
        Effect.andThen(contents.sync(stateDir(name, state))),
        Effect.onError(() => forget(name, state)),
      );
    }
    const made = instead ?? (from.disk === true ? undefined : from.state);
    const mine = { claim: yield* uuid, workspace, state, from: base.snapshot, disk: true, docker: base.docker !== false, ...(made === undefined ? {} : { made }), ...(folder === undefined ? {} : { local: folder }) };
    const waiting = yield* keep(name, { ...lease, pending: [...lease.pending, mine] });
    const record = WorkspaceRecords.placedIn({
      version: 2,
      workspace,
      epoch:
        (stored === undefined || stored.record.state === "deleted" ? 0 : stored.record.epoch) + 1,
      claim: mine.claim,
      machine: options.machine,
      state: "active",
      image,
      ...(imageCode === undefined ? {} : { imageCode }),
      ...(base.docker === false ? { docker: false } : {}),
      ...(base.devices === true ? { devices: true } : {}),
      ...(base.local === true ? { local: true } : {}),
      ...(base.timeZone === undefined ? {} : { timeZone: base.timeZone }),
      snapshot: base.snapshot,
      savedAt: base.savedAt,
      ...(base.saves === undefined ? {} : { saves: base.saves }),
      ...(stored === undefined
        ? {}
        : {
            before: [...(stored.record.before ?? []), stored.record.claim].slice(-MOST_BEFORE),
            counts: [...(stored.record.counts ?? []), stored.record.saves ?? 0].slice(-MOST_BEFORE),
          }),
    }, base.storage);
    // Again: getting an image can take minutes.
    yield* mustBeInUse;
    if (!(yield* records.write(name, record, stored?.etag ?? null)))
      return yield* refuse("claimed-first", `Another machine claimed ${name} first.`);
    const next = yield* keep(name, adopt(waiting, mine));
    // Empty at each start.
    yield* local(discard(tmpDir(name)));
    yield* contents.create(tmpDir(name));
    yield* local(fs.chmod(tmpDir(name), 0o1777));
    yield* containers.launch(specOf(name, next, record));
    return record;
  });

  const removeUnused = Effect.fn("WorkspaceHost.removeUnused")(function* (name: string, lease: Lease, also?: string) {
    const used = new Set([
      also,
      ...lease.kept,
      ...(lease.current === null ? [] : [lease.current.state]),
      ...lease.pending.map(({ state }) => state),
    ]);
    const unused = (yield* local(fs.readDirectory(statesDir(name)))).filter((entry) => !used.has(entry));
    if (unused.length > 0)
      yield* local(changeStates(name, Effect.forEach(unused, (entry) => discard(stateDir(name, entry)), { discard: true })));
  });
  const discard = Effect.fn("WorkspaceHost.discard")(function* (directory: string) {
    if (!(yield* fs.exists(directory)) || (yield* contents.drop(directory))) return;
    yield* containers.erase(directory);
  });

  const workIn = Effect.fn("WorkspaceHost.workIn")(function* (name: string, lease: Lease, { but, onlyT3 = false }: { readonly but?: string | undefined; readonly onlyT3?: boolean } = {}) {
    const directory = homeDir(name, lease.current!);
    const runs = yield* contents.runs(directory);
    const work = yield* contents.work(directory, but);
    if (work.asks.length + work.works.length + work.awaits.length > 0)
      return {
        runs,
        busy: {
          with: work.asks.length + work.works.length > 0 ? ("turn" as const) : ("job" as const),
          text: `${describeWork(work, true)}.`,
          brief: describeWork(work, false),
          how: " Finish or stop that first.",
        },
      };
    const jobs = onlyT3 ? [] : yield* containers.jobs(lease.id);
    if (jobs.length === 0) return { runs, busy: null };
    const [what, it, brief] = jobs.length === 1 ? ["job", "is running. Let it finish, or stop it", "1 job runs"] : ["jobs", "are running. Let them finish, or stop them", `${jobs.length} jobs run`];
    const text = `The ${what} ${jobs.join(", ")} in ${name} ${it} first: \`roamspace exec ${name} -- systemctl --user stop ${jobs.join(" ")}\`.`;
    return { runs, busy: { with: "job" as const, text, brief, how: "" } };
  });
  const busy: WorkspaceHost["Service"]["busy"] = Effect.fn("WorkspaceHost.busy")(function* (name, options) {
    const lease = yield* readLease(name);
    // What a dead container left behind never ends by itself.
    if (lease?.phase !== "running" || lease.current === null || (yield* containers.status(lease.id)) !== "running") return null;
    const { busy } = yield* workIn(name, lease, options);
    return busy === null ? null : { text: busy.text, brief: busy.brief };
  });
  const canRestartT3 = Effect.fn("WorkspaceHost.canRestartT3")(function* (name: string, image?: string) {
    const lease = yield* readLease(name);
    return lease?.phase === "running" && (yield* containers.status(lease.id)) === "running" && (yield* containers.canRestartT3(lease.id, image));
  });

  /** What else someone can do, about a turn and about a job. */
  type Hints = Readonly<Record<"turn" | "job", string>>;
  const mustBeIdle = Effect.fn("WorkspaceHost.mustBeIdle")(function* (name: string, lease: Lease, hints: Hints, onlyT3 = false) {
    const { runs, busy } = yield* workIn(name, lease, { onlyT3 });
    return busy === null ? runs : yield* refuse("busy", `${name} is busy. ${busy.text}${busy.how}${hints[busy.with]}`);
  });
  const stopIdle = Effect.fn("WorkspaceHost.stopIdle")(function* (name: string, lease: Lease, hints: Hints = { turn: "", job: "" }) {
    const directory = homeDir(name, lease.current!);
    const before = yield* mustBeIdle(name, lease, hints);
    yield* containers.stop(lease.id);
    const after = yield* contents.runs(directory);
    if (after.busy > 0 || after.total !== before.total)
      return yield* refuse(
        "busy",
        `A message reached ${name} while it was stopping, so it stays here.`,
      );
  });

  /** Enough for a start right after it, on the same machine: T3 Code then continues the turns of all others. */
  const mustNotAsk = Effect.fn("WorkspaceHost.mustNotAsk")(function* (name: string, lease: Lease) {
    if ((yield* contents.asking(homeDir(name, lease.current!))) > 0)
      return yield* refuse(
        "busy",
        `An agent in ${name} waits for your answer, and would not continue after a restart. Answer it first, or stop that turn.`,
      );
  });

  const WAITS = " Or add --wait: this then happens as soon as no agent is busy.";
  const CONTINUES: Hints = {
    turn: `${WAITS} Or add --interrupt, if none waits for you: T3 Code then tries to continue it after the restart.`,
    job: `${WAITS} Or add --interrupt, which cuts it off.`,
  };
  /** Stops it, and makes a save that has all its work. */
  const saveStopped = Effect.fn("WorkspaceHost.saveStopped")(function* (
    name: string,
    { stored, lease }: { readonly stored: WorkspaceRecords.StoredRecord; readonly lease: Lease },
    state: "active" | "saved",
    { note, hint, interrupt = false }: { readonly note?: string; readonly hint?: Hints; readonly interrupt?: boolean | undefined } = {},
  ) {
    // Old saves can be on their way out for minutes. The workspace goes on meanwhile.
    yield* saves.free(stored.record);
    yield* mustHaveFiles(name, lease, stored);
    // If it died during a turn and cannot start here again, that turn never ends.
    if (!interrupt && ["running", "paused"].includes(yield* containers.status(lease.id))) yield* stopIdle(name, lease, hint);
    else yield* containers.stop(lease.id);
    // From here on, nothing changes in it.
    const at = yield* Clock.currentTimeMillis;
    const id = yield* saves.backup({
      name,
      of: stored.record,
      directory: stateDir(name, lease.current!.state),
      parent: stored.record.snapshot,
      whole: lease.current!.disk === true,
      at,
      note,
    });
    return { id, lease: yield* publish(name, state, { id, at }, stored.record) };
  });

  /**
   * The last copy here, which a restore begins with a snapshot of, so that only what differs is downloaded. Undefined if there is none.
   * Its own files stay as they are, also those that are in no save.
   */
  const nearest = Effect.fn("WorkspaceHost.nearest")(function* (name: string, { current }: Lease, workspace: string) {
    if (current?.workspace !== workspace || current.disk !== true) return undefined;
    const directory = stateDir(name, current.state);
    // After `roamspace delete --old-copies`, the lease still names it.
    return (yield* local(fs.exists(directory))) ? directory : undefined;
  });

  /** Makes a directory with the files of a save. `over` is a disk that is much like it: see `nearest`. */
  const restore = Effect.fn("WorkspaceHost.restore")(function* (name: string, lease: Lease, of: WorkspaceSaves.Whose, save: string, over?: string) {
    yield* removeUnused(name, lease);
    const make = (first: (target: string) => Effect.Effect<void, WorkspaceContents.WorkspaceContentsError>) =>
      Effect.gen(function* () {
        const state = yield* uuid;
        const target = stateDir(name, state);
        const disk = yield* Effect.andThen(changeStates(name, first(target)), saves.restore(of, save, target)).pipe(
          Effect.onError(() => forget(name, state)),
        );
        return { state, disk };
      });
    if (over === undefined) return yield* make(contents.create);
    return yield* make((target) => contents.snapshot(over, target)).pipe(
      // Such as with a link in the save where a folder with files is now: restic stops at that.
      Effect.catch((error) => Effect.andThen(Effect.logInfo(`Getting all of the save, instead of only what changed. ${error.message}`), make(contents.create))),
    );
  });

  const start: WorkspaceHost["Service"]["start"] = Effect.fn("WorkspaceHost.start")(
    function* (input) {
      const { name } = input;
      const image = input.create?.image ?? input.image;
      if (image !== undefined && !WorkspaceRecords.isImage(image))
        return yield* refuse("image", `This is not the name of an image, or not a T3 Code version: ${JSON.stringify(image)}`);
      return yield* exclusively(
        name,
        Effect.gen(function* () {
          yield* mustBeInUse;
          let stored = yield* records.read(name);
          let lease = (yield* readLease(name)) ?? (yield* freshLease);
          lease = yield* settle(name, lease, stored);
          // Without its files, only its last save is left.
          const owned = owns(stored, lease) && (yield* hasFiles(name, lease, stored));
          if (stored?.record.state === "deleting")
            return yield* refuse(
              "missing",
              `The deletion of ${name} was interrupted. Finish it with \`roamspace delete ${name}\`.`,
            );
          if (stored === undefined || stored.record.state === "deleted") {
            if (input.create === undefined)
              return yield* refuse(
                "missing",
                stored === undefined
                  ? `There is no workspace named ${name} in your storage. Create it with \`roamspace create ${name}\`.`
                  : `${name} was deleted. To use the name again, run \`roamspace create ${name}\`.`,
              );
            // The deleted workspace may still run here. Its container must not pass for the new one.
            yield* containers.stop(lease.id);
            const workspace = yield* uuid;
            // Before the image, which can take minutes.
            if (input.create.local !== undefined) yield* prepareLocal(name, lease, workspace, input.create.local);
            yield* prepare(input.create.image);
            const state = yield* furnish(name, lease, input.create.image);
            const disk = { state, disk: true };
            yield* local(fs.makeDirectory(homeDir(name, disk), { mode: 0o700 }));
            yield* claim(name, lease, disk, stored, {
              workspace,
              ...(yield* choice(workspace, input.create.image)),
              docker: input.create.docker !== false,
              devices: input.create.devices === true,
              local: input.create.local !== undefined,
              ...(input.create.timeZone === undefined ? {} : { timeZone: input.create.timeZone }),
              snapshot: null,
              savedAt: null,
            }, { wanted: input.create.local });
            return { continuedFrom: null };
          }
          // Repeating one that was interrupted is fine.
          const isRepeated =
            owned &&
            stored.record.state === "active" &&
            stored.record.epoch === 1 &&
            input.create?.image === stored.record.image &&
            (input.create.docker !== false) === (stored.record.docker !== false) &&
            (input.create.devices === true) === (stored.record.devices === true) &&
            input.create.local === lease.current?.local &&
            input.create.timeZone === stored.record.timeZone;
          if (input.create !== undefined && !isRepeated)
            return yield* refuse("exists", `A workspace named ${name} already exists.`);

          const { imageCode: _, ...known } = stored.record;
          let record = {
            ...known,
            ...(image === undefined ? yield* mustBeChosen(name, stored.record) : yield* choice(known.workspace, image)),
            docker: input.docker ?? stored.record.docker !== false,
            devices: input.devices ?? stored.record.devices === true,
            local: input.local === undefined ? stored.record.local === true : input.local !== false,
            ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
          };
          const wanted = input.local === false ? undefined : input.local;
          const { workspace } = stored.record;
          // Also before it stops, or before a save is downloaded.
          const mustHaveLocal = Effect.suspend(() => (record.local ? prepareLocal(name, lease, workspace, wanted) : Effect.void));
          // Repeating a takeover that worked must not roll back the work since.
          if (record.state === "active" && owned && input.save === undefined) {
            const container = yield* containers.status(lease.id);
            if (container === "paused") yield* containers.unpause(lease.id);
            let ready: string | undefined;
            if (container === "paused" || container === "running") {
              // Also if the record names it already, but the switch to it was cut off, such as by a lost connection.
              const isOther =
                record.image !== stored.record.image ||
                (input.image !== undefined && (yield* containers.canRestartT3(lease.id)) && !(yield* containers.hasT3Of({ id: lease.id, name }, record.image)));
              const image = isOther ? record.image : undefined;
              const isWhole =
                input.restart === true ||
                record.docker !== (stored.record.docker !== false) ||
                record.devices !== (stored.record.devices === true) ||
                record.local !== (stored.record.local === true) ||
                (wanted !== undefined && wanted !== lease.current!.local) ||
                record.timeZone !== stored.record.timeZone;
              if (!isWhole && image === undefined && input.onlyT3 !== true) return { continuedFrom: null };
              if (image !== undefined) yield* prepare(image);
              if (!isWhole && (yield* containers.canRestartT3(lease.id, image))) {
                yield* input.interrupt === true ? mustNotAsk(name, lease) : Effect.asVoid(mustBeIdle(name, lease, CONTINUES, true));
                // The claim and its number stay, because it is the same start for all else, such as a relay.
                yield* mustBeInUse;
                if (image !== undefined && !(yield* records.write(name, { ...known, ...(yield* choice(known.workspace, image)) }, stored.etag)))
                  return yield* refuse("claimed-first", `${name} changed hands before its T3 Code restarted.`);
                yield* containers.restartT3(specOf(name, lease, record), image);
                return { continuedFrom: null, onlyT3: true };
              }
              yield* prepare(record.image);
              yield* mustHaveLocal;
              // Most of the work, while the workspace still runs.
              if (lease.current!.disk !== true) ready = yield* furnish(name, lease, record.image);
              yield* (
                input.interrupt === true
                  ? Effect.andThen(mustNotAsk(name, lease), containers.stop(lease.id))
                  : stopIdle(name, lease, CONTINUES)
              ).pipe(Effect.onError(() => (ready === undefined ? Effect.void : forget(name, ready))));
            }
            yield* claim(name, lease, lease.current!, stored, record, { ready, wanted });
            return { continuedFrom: null };
          }
          const isBehind = isOlder(record, lease);
          const newest = (isBehind || isPassed(record, lease)) && lease.phase !== "running" && lease.current?.workspace === record.workspace ? lease.current : undefined;
          // Did someone go on from the older one already? Then that was the choice, and the files here only stay.
          if (isBehind && newest !== undefined && input.continueFromLastSave !== true)
            return yield* refuse(
              "owned-elsewhere",
              `The storage has an older state of ${name} than this machine. The newest files can be here, in ${homeDir(name, newest)}, or on a machine that ran it later. If no other machine has it, continue from the last save (${untilOf(record)}) with --continue-from-last-save. These files then stay here.`,
            );
          // Its owner can have deleted them, with `--old-copies`.
          const mine = newest !== undefined && (yield* local(fs.exists(stateDir(name, newest.state)))) ? newest : undefined;
          if (record.state === "active" && !owned && input.continueFromLastSave !== true)
            return yield* refuse(
              "owned-elsewhere",
              record.machine === options.machine
                ? `This machine's files of ${name} are not its latest, as after restoring a disk. If no other machine runs it, continue from the last save (${untilOf(record)}) with --continue-from-last-save.`
                : `${name} belongs to ${record.machine}. Release it there first. If that machine is lost, continue from the last save (${untilOf(record)}) with --continue-from-last-save.`,
            );
          if (record.snapshot === null)
            return yield* refuse(
              "no-save",
              `${name} has never been saved, so it cannot continue here.`,
            );

          const back = input.save === undefined ? undefined : yield* pick(name, { save: input.save });
          yield* prepare(record.image);
          yield* mustHaveLocal;
          let before: string | undefined;
          if (back !== undefined) {
            if (record.state === "active") {
              const hint = { turn: " Or add --interrupt: that turn then ends, and is in the save of how it is now.", job: CONTINUES.job };
              const now = yield* saveStopped(name, { stored, lease }, "active", { note: `before going back to ${WorkspaceSaves.shortId(back.id)}`, hint, interrupt: input.interrupt });
              lease = now.lease;
              // That write changed the record.
              stored = yield* records.read(name);
              if (!owns(stored, lease) || stored?.record.snapshot !== now.id) return yield* refuse("claimed-first", `${name} changed hands before it went back.`);
            }
            before = stored.record.snapshot!;
            // One higher, so that no other machine takes this for an older copy of the storage.
            const count = Math.max(stored.record.saves ?? 0, lease.saves ?? 0) + 1;
            record = { ...record, snapshot: back.id, savedAt: new Date(back.at).toISOString(), saves: count };
          }
          if (mine !== undefined) lease = yield* keep(name, { ...lease, kept: [...new Set([...lease.kept, mine.state])] });
          // Something of ours may still run here after a takeover.
          yield* containers.stop(lease.id);
          let from: Pick<typeof Claim.Type, "state" | "disk"> = lease.current!;
          const instead = back !== undefined && owned ? lease.current!.state : undefined;
          // Its own files are the ones of the last save, also if the release was interrupted before the lease said so.
          if (!owned || back !== undefined) {
            // One from before 0.18.0 has no system.
            const over = back?.whole === false ? undefined : yield* nearest(name, lease, record.workspace);
            const made = (from = yield* restore(name, lease, record, record.snapshot!, over));
            const home = homeDir(name, made);
            yield* Effect.gen(function* () {
              yield* contents.check(home);
              if (record.state === "active" && !owned) yield* contents.forgetAddresses(home);
              if (record.state === "active" || mine !== undefined || back !== undefined) yield* contents.separateHistory(home, record.epoch + 1);
              if (back !== undefined) yield* contents.endTurns(home);
              yield* contents.sync(stateDir(name, made.state));
            }).pipe(Effect.onError(() => forget(name, made.state)));
          }
          // A newer container of a database would start by itself, on the older volume. As after a move, `docker compose up` makes it again.
          if (back !== undefined && lease.current?.docker === true) yield* containers.forgetDocker(lease.id);
          yield* claim(name, lease, from, stored, record, { instead, wanted });
          return { continuedFrom: record.state === "active" && !owned ? record.machine : null, ...(before === undefined ? {} : { before }) };
        }),
      ).pipe(
        // An image change stops it first. Put it back in service.
        Effect.tapError(() => Effect.ignore(supervise(name))),
      );
    },
  );

  const supervise: WorkspaceHost["Service"]["supervise"] = Effect.fn("WorkspaceHost.supervise")(
    function* (name) {
      return yield* exclusively(
        name,
        Effect.gen(function* () {
          let lease = yield* readLease(name);
          if (lease === undefined) return "not-here" as const;
          if (lease.phase !== "running" && lease.pending.length === 0) {
            // A start whose own process was killed can still finish later.
            yield* containers.stop(lease.id);
            // What an interrupted save left, and what nobody needs without the workspace.
            for (const left of [stageDir(name), tmpDir(name)]) yield* Effect.ignore(discard(left));
            return lease.phase === "fenced" ? ("fenced" as const) : ("not-here" as const);
          }
          // An interrupted save leaves it frozen. It is our own container, whoever owns the record.
          if ((yield* containers.status(lease.id)) === "paused")
            yield* containers.unpause(lease.id);

          const answer = yield* Effect.result(records.read(name));
          if (answer._tag === "Failure")
            return answer.failure.rejected ? ("storage-refused" as const) : ("offline" as const);
          let stored = answer.success;
          lease = yield* settle(name, lease, stored);
          if (stored === undefined || (lease.phase === "running" && !owns(stored, lease))) {
            const repaired = yield* repair(name, lease, stored);
            if (repaired !== undefined) ({ lease, stored } = repaired);
          }
          // A deleted record proves nothing about ownership.
          if (stored === undefined)
            return lease.phase === "running" ? ("record-missing" as const) : ("not-here" as const);
          if (lease.phase !== "running") return "not-here" as const;
          if (!owns(stored, lease)) {
            yield* containers.stop(lease.id);
            // It may hold work the other copy does not.
            const kept = [...new Set([...lease.kept, lease.current!.state])];
            yield* keep(name, { ...lease, phase: "fenced", kept });
            return "fenced" as const;
          }
          if (stored.record.state !== "active") {
            yield* containers.stop(lease.id);
            yield* keep(name, releasedAs(lease, stored.record));
            return "released" as const;
          }
          if (lease.last?.etag !== stored.etag) lease = yield* keep(name, { ...lease, last: stored });
          if ((yield* containers.status(lease.id)) === "running") return "running" as const;
          yield* mustHaveFiles(name, lease, stored);
          yield* claim(name, lease, lease.current!, stored, stored.record);
          return "started" as const;
        }),
      );
    },
  );

  const docker = Effect.fn("WorkspaceHost.docker")(function* (name: string) {
    // One from before 0.20.0 gets it at its first restart.
    const running = Effect.map(readLease(name), (lease) => (lease?.phase === "running" && lease.current?.docker === true ? lease : undefined));
    if ((yield* running) === undefined) return "off" as const;
    // Not under the lock: getting Docker can take minutes, and saves go on.
    yield* containers.prepareDocker;
    return yield* exclusively(
      name,
      Effect.gen(function* () {
        const lease = yield* running;
        if (lease === undefined) return "off" as const;
        return yield* containers.attachDocker({ id: lease.id, directory: stateDir(name, lease.current!.state), tmp: tmpDir(name), local: lease.current!.local });
      }),
    );
  });

  const exists = (
    stored: WorkspaceRecords.StoredRecord | undefined,
  ): stored is WorkspaceRecords.StoredRecord =>
    stored !== undefined && stored.record.state !== "deleting" && stored.record.state !== "deleted";

  const owned = Effect.fn("WorkspaceHost.owned")(function* (name: string) {
    const stored = yield* records.read(name);
    const found = yield* readLease(name);
    const lease = found === undefined ? undefined : yield* settle(name, found, stored);
    if (stored === undefined || lease === undefined || !owns(stored, lease))
      return yield* refuse(
        !exists(stored) ? "missing" : "owned-elsewhere",
        !exists(stored)
          ? `There is no workspace named ${name} in your storage.`
          : `${name} does not belong to this machine. It is on ${stored.record.machine}.`,
      );
    return { stored, lease };
  });

  const publish = Effect.fn("WorkspaceHost.publish")(function* (
    name: string,
    state: "active" | "saved",
    { id: snapshot, at }: Saved,
    /** The claim whose files were saved, and where. */
    from: Pick<WorkspaceRecords.WorkspaceRecord, "claim" | "storage">,
  ) {
    const savedAt = new Date(at).toISOString();
    const { stored, lease } = yield* owned(name);
    // Higher than both, also if the storage went back.
    const count = Math.max(stored.record.saves ?? 0, lease.saves ?? 0) + 1;
    const changed = refuse("claimed-first", `${name} changed hands before this save finished.`);
    if (stored.record.claim !== from.claim || stored.record.state !== "active") return yield* changed;
    // Someone gave it another place meanwhile, which does not have this save.
    if (stored.record.storage !== from.storage) return yield* refuse("claimed-first", `The saves of ${name} went to another storage during this one. The next save goes there.`);
    const noted = yield* keep(name, { ...lease, saved: [...new Set([...lease.saved, snapshot])] });
    // The first save after an update from 0.30.0 adds the code, so that other machines take the image too. A wrong image stops no save.
    const chosen = yield* Effect.orElseSucceed(mustBeChosen(name, stored.record), () => ({}));
    yield* mustBeInUse;
    if (!(yield* records.write(name, { ...stored.record, ...chosen, state, snapshot, savedAt, saves: count }, stored.etag)))
      return yield* changed;
    return yield* keep(name, { ...noted, saved: [snapshot], saves: count });
  });

  /** An engine makes an empty folder in place of one that is gone, and a save of that would replace the last good one. */
  const mustHaveFiles = Effect.fn("WorkspaceHost.mustHaveFiles")(function* (name: string, lease: Lease, stored: WorkspaceRecords.StoredRecord) {
    if (!(yield* hasFiles(name, lease, stored)))
      return yield* refuse(
        "local-state",
        `The files of ${name} are gone from this machine: ${stateDir(name, lease.current!.state)}. Are they on a disk that is not mounted? If they are lost, continue from the last save with \`roamspace start ${name} --continue-from-last-save\`.`,
      );
  });

  const saveable = Effect.fn("WorkspaceHost.saveable")(function* (name: string) {
    const { stored, lease } = yield* owned(name);
    if (stored.record.state !== "active")
      return yield* refuse("claimed-first", `${name} is already saved and released.`);
    yield* mustBeInUse;
    yield* mustHaveFiles(name, lease, stored);
    return { record: stored.record, whole: lease.current!.disk === true, directory: stateDir(name, lease.current!.state), home: homeDir(name, lease.current!) };
  });

  /** When the pieces of each thread database were last put together. After a restart of the service, it is done again. */
  const gathered = new Map<string, number>();
  const save = Effect.fn("WorkspaceHost.save")(function* (name: string, note?: string) {
    const stage = stageDir(name);
    const { record, whole, at, home } = yield* exclusively(
      name,
      Effect.gen(function* () {
        const { record, whole, directory, home } = yield* saveable(name);
        yield* local(discard(stage));
        // Not when the upload is done: what came meanwhile is not in it.
        const at = yield* Clock.currentTimeMillis;
        yield* contents.snapshot(directory, stage).pipe(
          // Only before 0.18.0 could an agent make one.
          Effect.andThen(whole ? Effect.void : contents.mustBeWhole(stage, containers.asRoot)),
          Effect.onError(() => Effect.ignore(discard(stage))),
          Effect.mapError((error) =>
            whole ? error : refuse("local-state", `Since the update, it cannot be saved while it runs. Restart it once with \`roamspace restart ${name}\`, or, if that says that it needs something, save it with \`roamspace release ${name}\`. ${error.message}`),
          ),
        );
        return { record, whole, at, home };
      }),
    );
    // Not under the lock: a slow upload must not delay the ownership check.
    const id = yield* saves
      .backup({ name, of: record, directory: stage, parent: record.snapshot, whole, at, note })
      .pipe(Effect.ensuring(Effect.ignore(discard(stage))));
    yield* exclusively(
      name,
      Effect.gen(function* () {
        const lease = yield* publish(name, "active", { id, at }, record);
        // Now a save has the new disk, so what it was made from can go. Not later: a restart could have made another one then,
        // which this lease does not know.
        yield* Effect.ignore(removeUnused(name, lease));
      }),
    );
    // Not before the snapshot is gone: until then, the old pieces take room too.
    const now = yield* Clock.currentTimeMillis;
    if (now - (gathered.get(name) ?? -Infinity) >= GATHER_EVERY_MS) {
      gathered.set(name, now);
      yield* contents.gather(home).pipe(Effect.catch((error) => Effect.logInfo(error.message)));
    }
    return { id, at };
  });

  const existing = Effect.fn("WorkspaceHost.existing")(function* (name: string) {
    const stored = yield* records.read(name);
    return exists(stored) ? stored : yield* refuse("missing", `There is no workspace named ${name} in your storage.`);
  });

  /** The newest of these saves, the oldest first, that has it. Mostly that is one of the last few. */
  const newestWith = Effect.fn("WorkspaceHost.newestWith")(function* (
    of: WorkspaceSaves.Whose,
    from: ReadonlyArray<WorkspaceSaves.Save>,
    file: string,
  ) {
    let left = from;
    // Of a large folder, each save costs time.
    for (let count = 1; left.length > 0; count = Math.min(count * 4, 64)) {
      const some = left.slice(-count);
      left = left.slice(0, -count);
      const found = yield* saves.find(of, some, file);
      const save = some.findLast(({ id }) => found.has(id));
      if (save !== undefined) return { ...save, ...found.get(save.id)! };
    }
    return undefined;
  });

  const history: WorkspaceHost["Service"]["history"] = Effect.fn("WorkspaceHost.history")(
    function* (name, file) {
      const { record } = yield* existing(name);
      const all = yield* saves.all(record);
      const some = all.slice(-MOST_SEARCHED);
      const hasOlder = some.length < all.length;
      if (file === undefined) return { saves: all, versions: [], hasOlder: false };
      const newest = yield* newestWith(record, some, file);
      if (newest?.kind !== "file") return { saves: all, newest, versions: [], hasOlder };
      const found = yield* saves.find(record, some, file);
      const versions: Array<WorkspaceSaves.Save & WorkspaceSaves.Entry> = [];
      let last: string | undefined;
      for (const save of some) {
        const entry = found.get(save.id);
        const now = entry && JSON.stringify(entry);
        if (entry !== undefined && now !== last) versions.unshift({ ...save, ...entry });
        last = now;
      }
      return { saves: all, newest, versions, hasOlder };
    },
  );

  /** The saves that someone means, the oldest first: that one, or the last ones, until `before` if there is one. Never none. */
  const choose = Effect.fn("WorkspaceHost.choose")(function* (
    name: string,
    { save, before = Infinity }: { readonly save?: string | undefined; readonly before?: number | undefined },
  ) {
    const { record } = yield* existing(name);
    const all = (yield* saves.all(record)).filter(({ at }) => at <= before);
    const chosen = save === undefined ? all.slice(-MOST_SEARCHED) : all.filter(({ id }) => id.startsWith(save));
    if (save !== undefined && chosen.length !== 1)
      return yield* refuse("missing", `${name} has no save ${save}. It may be deleted by now.`);
    if (chosen.length === 0) return yield* refuse("missing", `${name} has no save ${before === Infinity ? "yet" : "from before that time"}.`);
    return { record, chosen };
  });

  const pick: WorkspaceHost["Service"]["pick"] = (name, which) => Effect.map(choose(name, which), ({ chosen }) => chosen.at(-1)!);

  const weigh: WorkspaceHost["Service"]["weigh"] = Effect.fn("WorkspaceHost.weigh")(function* (name) {
    const stored = yield* existing(name);
    const { workspace, snapshot } = stored.record;
    if (snapshot === null) return 0;
    const lease = yield* readLease(name);
    const over = lease && (yield* nearest(name, settled(lease, stored), workspace));
    // Nothing makes that other folder, so there all of it counts.
    return yield* saves.weigh(stored.record, yield* pick(name, { save: snapshot }), null, over ?? path.join(options.directory, ".none"));
  });

  const weighMost: WorkspaceHost["Service"]["weighMost"] = Effect.fn("WorkspaceHost.weighMost")(function* (name) {
    const { record } = yield* existing(name);
    return record.snapshot === null ? 0 : yield* saves.most(record, record.snapshot);
  });

  const names: WorkspaceHost["Service"]["names"] = Effect.fn("WorkspaceHost.names")(function* ({ name, target, ...which }) {
    const { record, chosen } = yield* choose(name, which);
    const found = chosen.at(-1)!;
    if (!found.whole) return yield* refuse("missing", "That save is from before 0.18.0, and only has /state. Get a folder of it with: workspace-restore --save <id> <path>");
    yield* saves.list(record, found, target);
    return found;
  });

  /** One at a time, so that each knows how much room there is. */
  const copying = yield* Semaphore.make(1);
  const bring: WorkspaceHost["Service"]["bring"] = Effect.fn("WorkspaceHost.bring")(
    function* ({ name, file, save, before, directory, for: whom }) {
      const { record, chosen } = yield* choose(name, { save, before });
      const found =
        typeof file === "string" ? yield* newestWith(record, chosen, file) : { ...chosen.at(-1)!, kind: "folder" as const, size: 0, changed: "" };
      if (found === undefined)
        return yield* refuse(
          "missing",
          save === undefined ? `None of the last ${chosen.length} saves of ${name}${before === undefined ? "" : " before that time"} has ${file}.` : `Save ${save} does not have ${file}.`,
        );
      return yield* copying.withPermits(1)(
        Effect.gen(function* () {
          // Of a file, the search told it already, and restic takes seconds to look again.
          const bytes = found.kind === "file" ? found.size + WorkspaceSaves.ENTRY : yield* saves.weigh(record, found, file, directory);
          // The agent then copies it to the disk of the workspace, which can be this one.
          const disks = yield* Effect.forEach(whom === "workspace" ? [directory, options.directory] : [directory], contents.disk);
          for (const { id, at, free } of disks) {
            const needed = bytes * disks.filter((one) => one.id === id).length;
            if (needed + ROOM_LEFT > free)
              return yield* refuse(
                "local-state",
                `The disk at ${at} has no room for it: ${typeof file === "string" ? file : "what is gone"} needs ${WorkspaceSaves.sizeOf(needed)} there${needed > bytes ? ", because it is copied once more" : ""}, and only ${WorkspaceSaves.sizeOf(free)} are free. Restore a part of it.`,
              );
          }
          yield* saves.bring(record, found, file, directory);
          if (whom === "owner") yield* containers.own(directory);
          return found;
        }),
      );
    },
  );

  /** The save that the next start needs, and those that can become it when a late write arrives. */
  const needed = (record: WorkspaceRecords.WorkspaceRecord, lease: Lease | undefined) => [
    record.snapshot,
    ...(lease?.saved ?? []),
  ];
  const weighKeep: WorkspaceHost["Service"]["weighKeep"] = Effect.fn("WorkspaceHost.weighKeep")(
    function* (name, keep) {
      const { record } = yield* existing(name);
      const all = yield* saves.all(record);
      const surplus = new Set(yield* saves.surplus(record, keep, needed(record, yield* readLease(name))));
      return { saves: all.length, surplus: all.filter(({ id }) => surplus.has(id)).length };
    },
  );
  /** Only the machine that had it last, so that no two do this at the same time. */
  const thinnable = Effect.fn("WorkspaceHost.thinnable")(function* (name: string) {
    const stored = yield* records.read(name);
    const lease = yield* readLease(name);
    if (!exists(stored) || lease === undefined || !owns(stored, lease)) return undefined;
    const { state, savedAt } = stored.record;
    // Another machine is likely to start it right after a release, and reads the saves then.
    const rests = (yield* Clock.currentTimeMillis) - Date.parse(savedAt ?? "");
    return state === "active" || rests > RESTS_MS ? { record: stored.record, needed: needed(stored.record, lease) } : undefined;
  });
  const thin: WorkspaceHost["Service"]["thin"] = Effect.fn("WorkspaceHost.thin")(function* (name, keep) {
    // Under the lock, so that no release is between its upload and the record of it.
    const chosen = yield* exclusively(
      name,
      Effect.gen(function* () {
        const before = yield* thinnable(name);
        if (before === undefined) return undefined;
        const surplus = yield* saves.surplus(before.record, keep, before.needed);
        // Another machine can have taken over meanwhile, and made a save with a clock that is behind.
        const now = yield* thinnable(name);
        if (now === undefined || now.record.claim !== before.record.claim) return undefined;
        return { record: before.record, surplus };
      }),
    );
    if (chosen === undefined) return null;
    yield* saves.thin(chosen.record, chosen.surplus);
    return chosen.surplus.length;
  });

  const check: WorkspaceHost["Service"]["check"] = Effect.fn("WorkspaceHost.check")(function* (name, part) {
    const stored = yield* Effect.orElseSucceed(records.read(name), () => null);
    if (stored === null) return "later";
    const lease = yield* readLease(name);
    if (!exists(stored) || !owns(stored, lease) || stored.record.state !== "active") return "elsewhere";
    // Its first save can still be on its way.
    if (stored.record.snapshot === null || (yield* runs(name)).busy > 0) return "later";
    const { workspace } = stored.record;
    const found = yield* saves.check(stored.record, part);
    return { damage: found === null ? null : `${WorkspaceSaves.savesPrefix(workspace).slice(0, -1)}: ${found}` };
  });

  const release = Effect.fn("WorkspaceHost.release")(function* (name: string) {
    const releasing = Effect.gen(function* () {
      const { stored, lease } = yield* owned(name);
      if (stored.record.state !== "active") {
        yield* containers.stop(lease.id);
        yield* keep(name, releasedAs(lease, stored.record));
        return;
      }
      // Before it stops.
      yield* mustBeInUse;
      const { lease: noted } = yield* saveStopped(name, { stored, lease }, "saved", { hint: { turn: WAITS, job: WAITS } });
      yield* keep(name, { ...noted, phase: "released" });
    });
    return yield* exclusively(name, releasing).pipe(
      // Puts it back in service, or finishes the release if the last write did win.
      Effect.tapError(() => Effect.ignore(supervise(name))),
    );
  });

  /** Decides what a deletion covers. Shared, so what the user confirmed is what happens. */
  const removal = Effect.fn("WorkspaceHost.removal")(function* (
    { name, force }: RemovalInput,
    stored: WorkspaceRecords.StoredRecord | undefined,
    lease: Lease | undefined,
  ) {
    if (stored === undefined)
      return yield* refuse("missing", `There is no workspace named ${name} in your storage.`);
    const { record } = stored;
    const here =
      lease?.current?.workspace ??
      lease?.deleting ??
      lease?.pending.at(-1)?.workspace ??
      record.workspace;
    // A copy the supervisor has not stopped yet can hold work that no save contains.
    const running =
      lease?.phase === "running" && lease.current !== null && !owns(stored, lease)
        ? [lease.current.state]
        : [];
    const covers = (scope: Removal["scope"]): Removal => ({
      workspace: here,
      scope,
      record,
      kept: [...new Set([...(lease?.kept ?? []), ...running])].map((state) =>
        stateDir(name, state),
      ),
    });
    // The name can belong to a newer workspace, which these old files say nothing about.
    if (here !== record.workspace) return covers("files");
    if (record.state === "deleted")
      return lease === undefined
        ? yield* refuse("missing", `${name} is already deleted.`)
        : covers("files");
    if (record.state === "deleting") return covers("rest");
    yield* mustBeInUse;
    if (record.state === "active" && !owns(stored, lease) && !force)
      return yield* refuse(
        "owned-elsewhere",
        record.machine === options.machine
          ? `This machine's files of ${name} are not its latest. If no other machine runs it, delete it with --force.`
          : `${name} belongs to ${record.machine}. Delete it there. If that machine is lost, use --force here.`,
      );
    return covers("everything");
  });

  const planRemoval: WorkspaceHost["Service"]["planRemoval"] = Effect.fn(
    "WorkspaceHost.planRemoval",
  )(function* (input) {
    const stored = yield* records.read(input.name);
    const lease = yield* readLease(input.name);
    return yield* removal(input, stored, lease && settled(lease, stored));
  });

  const remove: WorkspaceHost["Service"]["remove"] = Effect.fn("WorkspaceHost.remove")(
    function* (input) {
      const { name } = input;
      const { scope, workspace, record } = yield* exclusively(name, stopAndMark(input)).pipe(
        Effect.tapError(() => Effect.ignore(supervise(name))),
      );
      if (scope !== "files") {
        // Not under the lock: other workspaces' saves can hold this up.
        yield* saves.remove(record);
        const stored = yield* records.read(name);
        if (stored?.record.workspace === workspace && stored.record.state === "deleting")
          yield* records.write(name, { ...stored.record, state: "deleted" }, stored.etag);
      }
      // The lease goes last, so an interrupted deletion still shows up in the list.
      yield* exclusively(
        name,
        Effect.gen(function* () {
          // The name can be in use again here.
          const lease = yield* readLease(name);
          if (lease?.deleting !== workspace || lease.pending.length > 0) return;
          yield* removeUnused(name, lease);
          for (const entry of ["states", "problem.json", "checked.json", "restart.json", "lease.json"])
            yield* local(discard(path.join(root(name), entry)));
        }),
      );
    },
  );

  const stopAndMark = Effect.fn("WorkspaceHost.stopAndMark")(function* (
    input: RemovalInput & { readonly planned: Removal },
  ) {
    const { name, force, planned } = input;
    const stored = yield* records.read(name);
    const found = yield* readLease(name);
    const lease = found === undefined ? yield* freshLease : yield* settle(name, found, stored);
    const plan = yield* removal(input, stored, found && lease);
    // Saves keep the claim. A start, a takeover, a deletion or a new workspace changes it.
    if (
      plan.workspace !== planned.workspace ||
      plan.scope !== planned.scope ||
      plan.record.claim !== planned.record.claim
    )
      return yield* refuse(
        "changed",
        `${name} changed since you confirmed, so nothing was deleted. Run the command again.`,
      );
    if (plan.scope === "everything" && stored?.record.state === "active" && owns(stored, lease)) {
      const threads = yield* Effect.result(contents.runs(homeDir(name, lease.current!)));
      const alive = ["running", "paused"].includes(yield* containers.status(lease.id));
      // A turn that a dead container left behind never ends by itself.
      if (threads._tag === "Success" && (alive || !force)) yield* stopIdle(name, lease);
      else if (!force)
        return yield* refuse(
          "unreadable",
          `The threads of ${name} are unreadable, so a running turn would not be noticed. Delete it anyway with --force.`,
        );
    }
    yield* containers.stop(lease.id);
    // Before the bucket learns about it, so an interruption always shows up in the list here.
    yield* keep(name, { ...lease, deleting: plan.workspace });
    // From here no machine can start it, and a repeated command finishes the rest.
    if (plan.scope === "everything" && stored !== undefined) {
      yield* mustBeInUse;
      const deleting = {
        ...stored.record,
        claim: yield* uuid,
        state: "deleting" as const,
        snapshot: null,
        savedAt: null,
      };
      if (!(yield* records.write(name, deleting, stored.etag)))
        return yield* refuse("claimed-first", `${name} changed hands, so it was not deleted.`);
    }
    // Not earlier: no save has it, and until here the workspace can go on.
    yield* containers.forgetDocker(lease.id);
    const folder = localIn(lease);
    const nothing = yield* keep(name, {
      id: lease.id,
      phase: "released",
      current: null,
      pending: [],
      saved: [],
      kept: [],
      deleting: plan.workspace,
      ...(folder === undefined ? {} : { local: folder }),
    });
    // One by one, because that is how subvolumes go at once.
    yield* removeUnused(name, nothing);
    for (const entry of ["states", "stage", "tmp"]) yield* local(discard(path.join(root(name), entry)));
    return plan;
  });

  const lookAtCopies = Effect.fn("WorkspaceHost.lookAtCopies")(function* (name: string) {
    const stored = yield* records.read(name);
    const found = yield* readLease(name);
    if (!exists(stored))
      return yield* refuse("missing", `There is no workspace named ${name} in your storage. If this machine has files of a deleted one, run \`roamspace delete ${name}\`.`);
    if (found === undefined) return undefined;
    const lease = settled(found, stored);
    return { ...(yield* copiesOf(name, lease, stored)), id: lease.id };
  });
  const oldCopies = Effect.fn("WorkspaceHost.oldCopies")(function* (name: string) {
    const copies = (yield* lookAtCopies(name))?.copies ?? [];
    return { copies, frees: copies.length === 0 ? 0 : yield* contents.frees(copies.map(({ directory }) => directory), containers.asRoot) };
  });
  const removeCopies = Effect.fn("WorkspaceHost.removeCopies")(function* (name: string, planned: ReadonlyArray<OldCopy>) {
    yield* exclusively(
      name,
      Effect.gen(function* () {
        const now = yield* lookAtCopies(name);
        if (now === undefined || JSON.stringify(now.copies) !== JSON.stringify(planned))
          return yield* refuse("changed", `${name} changed since you confirmed, so nothing was deleted. Run the command again.`);
        // A copy that lost its workspace can still run, if the service did not look yet.
        if (now.isLost) yield* containers.stop(now.id);
        // The lease goes last. After an interruption, the list still shows them, and a repeated command deletes the rest.
        yield* removeUnused(name, now.isLost ? { ...now.without, current: null } : now.without);
        yield* keep(name, now.without);
      }),
    );
  });

  const localIn = (lease: Lease | undefined) => (lease?.current == null ? lease?.local : lease.current.local);
  const localFolder = Effect.fn("WorkspaceHost.localFolder")(function* (name: string) {
    const folder = localIn(yield* readLease(name));
    return folder !== undefined && (yield* local(fs.exists(folder))) ? folder : undefined;
  });

  const requireLocal = Effect.fn("WorkspaceHost.requireLocal")(function* (name: string) {
    const lease = yield* readLease(name);
    if (lease?.current == null) return yield* refuse("missing", `${name} is not on this machine.`);
    return { ...lease, current: lease.current };
  });
  const runs = Effect.fn("WorkspaceHost.runs")(function* (name: string) {
    const lease = yield* requireLocal(name);
    const directory = homeDir(name, lease.current);
    return { ...(yield* contents.runs(directory)), awaited: yield* contents.awaited(directory) };
  });
  const chat = Effect.fn("WorkspaceHost.chat")(function* (name: string, thread: string, most: number) {
    const lease = yield* requireLocal(name);
    return yield* contents.chat(homeDir(name, lease.current), thread, most);
  });
  const exec = Effect.fn("WorkspaceHost.exec")(function* (
    name: string,
    args: ReadonlyArray<string>,
    options?: { readonly stdin?: string; readonly show?: boolean },
  ) {
    return yield* containers.exec((yield* requireLocal(name)).id, args, options);
  });
  const hear: WorkspaceHost["Service"]["hear"] = (name, args, line) => Effect.flatMap(requireLocal(name), ({ id }) => containers.hear(id, args, line));
  const enter: WorkspaceHost["Service"]["enter"] = Effect.fn("WorkspaceHost.enter")(
    function* (name, args, terminal) {
      const { id } = yield* requireLocal(name);
      if ((yield* containers.status(id)) !== "running")
        return yield* refuse("missing", `${name} does not run here. Start it with \`roamspace start ${name}\`.`);
      return yield* containers.enter(id, args, terminal);
    },
  );

  const status = Effect.fn("WorkspaceHost.status")(function* (name: string) {
    const found = yield* readLease(name);
    const answer = yield* Effect.result(records.read(name));
    const stored = answer._tag === "Success" ? answer.success : undefined;
    const lease = found === undefined ? undefined : settled(found, stored);
    const container =
      lease === undefined
        ? ("absent" as const)
        : yield* Effect.orElseSucceed(containers.status(lease.id), () => "unknown" as const);
    const { claim: _claim, ...record } = stored?.record ?? { claim: "" };
    const here = lease === undefined || !exists(stored) ? undefined : yield* copiesOf(name, lease, stored);
    return {
      name,
      phase: lease?.phase ?? "idle",
      kept: here?.unsaved ?? (lease?.kept ?? []).map((state) => stateDir(name, state)),
      old: (here?.copies ?? []).flatMap(({ directory, saved }) => (saved ? [directory] : [])),
      container,
      record:
        answer._tag === "Failure"
          ? undefined
          : stored === undefined
            ? null
            : (record as WorkspaceStatus["record"]),
      owned: owns(stored, lease),
      ...(answer._tag === "Failure" ? { silence: answer.failure.message } : {}),
    };
  });

  const isOutdated: WorkspaceHost["Service"]["isOutdated"] = Effect.fn("WorkspaceHost.isOutdated")(function* ({ name, record, owned }) {
    const lease = owned && record?.state === "active" ? yield* readLease(name) : undefined;
    return lease !== undefined && (yield* containers.isOutdated(lease.id));
  });

  const localNames = Effect.gen(function* () {
    const names: string[] = [];
    for (const entry of yield* fs.readDirectory(options.directory))
      if (yield* fs.exists(path.join(options.directory, entry, "lease.json"))) names.push(entry);
    return names;
  }).pipe(Effect.orElseSucceed(() => []));

  /** Not a name that was only used before. */
  const isThere = ({ record }: WorkspaceStatus) => record !== null && record?.state !== "deleted";
  const one: WorkspaceHost["Service"]["one"] = Effect.fn("WorkspaceHost.one")(function* (name) {
    const isHere = (yield* readLease(name)) !== undefined;
    const found = yield* status(name);
    const isKnown = isHere || (found.record !== undefined && isThere(found));
    return { workspaces: isKnown ? [found] : [], missing: found.silence ?? null };
  });
  const all = Effect.gen(function* () {
    const here: ReadonlyArray<string> = yield* localNames;
    const look = (names: ReadonlyArray<string>) => Effect.forEach(names, status, { concurrency: 10 });
    const names = Effect.match(records.names, {
      onSuccess: (stored) => ({ stored, missing: null }),
      onFailure: ({ message }) => ({ stored: [], missing: message }),
    });
    // At the same time, because without an answer each waits a while.
    const [{ stored, missing }, mine] = yield* Effect.all([names, look(here)], { concurrency: 2 });
    const others = yield* look(stored.filter((name) => !here.includes(name)));
    return { workspaces: [...mine, ...others.filter(isThere)], missing };
  });

  return WorkspaceHost.of({
    fetch,
    prepare,
    prepareFor,
    mustBeChosen,
    prepareDocker: containers.prepareDocker,
    docker,
    devices: containers.devices,
    localFolder,
    measure: (directory) => contents.measure(directory, containers.asRoot),
    shareImage,
    start,
    release,
    save,
    pick,
    weigh,
    weighMost,
    history,
    names,
    bring,
    erase: (directory) => Effect.ignore(containers.erase(directory)),
    weighKeep,
    thin,
    check,
    planRemoval,
    remove,
    oldCopies,
    removeCopies,
    supervise,
    busy,
    canRestartT3,
    runs,
    chat,
    status,
    isOutdated,
    exec,
    hear,
    enter,
    local: localNames,
    all,
    one,
  });
});

export const layer = (options: { readonly directory: string; readonly machine: string; readonly keyFile: string }) =>
  Layer.effect(WorkspaceHost, make(options));
