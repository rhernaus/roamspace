import * as NodeFS from "node:fs";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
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
import * as WorkspaceRecords from "./Records.ts";
import * as WorkspaceSaves from "./Saves.ts";
import type { Said } from "./t3.ts";
import type { Keep } from "./thinning.ts";

const Claim = Schema.Struct({
  claim: Schema.String,
  workspace: Schema.String,
  /** The directory it runs. */
  state: Schema.String,
  /** The save that directory started from. */
  from: Schema.NullOr(Schema.String),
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
  /** When the last one of those was published. Missing in a lease of before 0.18.0. */
  savedAt: Schema.optionalKey(Schema.String),
  /** Directories with work that no save contains. */
  kept: Schema.Array(Schema.String),
  /** The workspace whose deletion began here. The name can belong to a newer one before it ends. */
  deleting: Schema.NullOr(Schema.String),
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
    | { readonly image: string; readonly docker?: boolean; readonly devices?: boolean; readonly timeZone?: string }
    | undefined;
  /** Switches to this image, which is how T3 Code inside is updated. */
  readonly image?: string | undefined;
  /** Switches Docker inside it on or off. */
  readonly docker?: boolean | undefined;
  /** Gives it KVM and the GPU of its machine, or takes them away. */
  readonly devices?: boolean | undefined;
  /** Switches to this time zone. */
  readonly timeZone?: string | undefined;
  /** Also if it runs here already, with nothing to change. */
  readonly restart?: boolean | undefined;
  /** Also if an agent is busy. T3 Code then tries to continue its turn after the start. */
  readonly interrupt?: boolean | undefined;
  /** The owner's explicit decision after losing the machine that has it. */
  readonly continueFromLastSave?: boolean | undefined;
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

export interface StartResult {
  /** The machine that still held the workspace, after an explicit takeover. */
  readonly continuedFrom: string | null;
}

export interface SaveResult {
  readonly snapshot: string;
  /** Files that the owner cannot read, such as those that a container made. */
  readonly without: ReadonlyArray<string>;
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
  /** Running, but its Docker helper does not start. */
  | "no-docker"
  | "started"
  /** Work goes on, but nothing new starts until ownership can be checked. */
  | "offline"
  /** As offline, because the bucket no longer accepts this machine's credentials. */
  | "storage-refused"
  | "record-missing"
  | "released"
  | "fenced";

export interface WorkspaceStatus {
  readonly name: string;
  readonly phase: Lease["phase"];
  readonly kept: ReadonlyArray<string>;
  readonly container: WorkspaceContainers.ContainerStatus | "unknown";
  /** Null when the bucket has none, undefined when the bucket did not answer. */
  readonly record: Omit<WorkspaceRecords.WorkspaceRecord, "claim"> | null | undefined;
  readonly owned: boolean;
}

/** The newest ones that a search looks at. That is a few days without thinning, and much longer with it. */
const MOST_SEARCHED = 1000;
/** Then nobody starts a released workspace just now. */
const RESTS_MS = 24 * 3_600_000;
/** For everything else on the disk. */
const ROOM_LEFT = 1024 ** 3;

/** Above this, copying the files would freeze the workspace longer than uploading what changed. */
const MAX_COPIED_BYTES = 1024 ** 3;

export class WorkspaceHost extends Context.Service<
  WorkspaceHost,
  {
    readonly start: (input: StartInput) => Effect.Effect<StartResult, WorkspaceHostError>;
    /** Gets an image ahead of time: from the bucket if it has a copy, or by building or pulling it. */
    readonly prepare: (image: string, docker: boolean) => Effect.Effect<void, WorkspaceHostError>;
    /** What a workspace with `devices` gets on this machine. */
    readonly devices: Effect.Effect<WorkspaceContainers.Devices, WorkspaceHostError>;
    /** Gives the bucket a copy of an image that is built here, once this machine has it. */
    readonly shareImage: (
      image: string,
    ) => Effect.Effect<"not here yet" | "kept" | "nothing to do", WorkspaceHostError>;
    /** Returns what no save could hold. Those files stay on this machine. */
    readonly release: (name: string) => Effect.Effect<ReadonlyArray<string>, WorkspaceHostError>;
    /** Saves without stopping. A running turn is saved as if the machine had lost power. */
    readonly save: (name: string) => Effect.Effect<SaveResult, WorkspaceHostError>;
    /** What its saves have at `file`, or all of them without one. Also of a workspace on another machine. */
    readonly history: (name: string, file?: string) => Effect.Effect<History, WorkspaceHostError>;
    /**
     * Puts a file or folder of a save in `directory`, which is empty, under its own name. Nothing of the workspace changes. Without
     * `save`, it is the newest one that has it. Refuses if the disk has no room for `copies` of it.
     */
    readonly bring: (input: {
      readonly name: string;
      readonly file: string;
      readonly save?: string | undefined;
      readonly directory: string;
      readonly copies: number;
    }) => Effect.Effect<WorkspaceSaves.Save & WorkspaceSaves.Entry, WorkspaceHostError>;
    /** How many saves there are, and how many of them `keep` would delete. */
    readonly weighKeep: (
      name: string,
      keep: Keep,
    ) => Effect.Effect<{ readonly saves: number; readonly surplus: number }, WorkspaceHostError>;
    /** Deletes the old saves that `keep` does not need, and says how many. Null if that is not up to this machine now. */
    readonly thin: (name: string, keep: Keep) => Effect.Effect<number | null, WorkspaceHostError>;
    /** What `remove` would delete, or why it would refuse. Changes nothing. */
    readonly planRemoval: (input: RemovalInput) => Effect.Effect<Removal, WorkspaceHostError>;
    /** Carries out `planned`, or refuses if it would now do more. Repeat it after an interruption. */
    readonly remove: (
      input: RemovalInput & { readonly planned: Removal },
    ) => Effect.Effect<void, WorkspaceHostError>;
    /** One supervision step. Safe to repeat after any interruption. */
    readonly supervise: (name: string) => Effect.Effect<SupervisedState, WorkspaceHostError>;
    readonly runs: (
      name: string,
    ) => Effect.Effect<WorkspaceContents.WorkspaceRuns, WorkspaceHostError>;
    /** The last messages of a thread. */
    readonly chat: (
      name: string,
      thread: string,
      most: number,
    ) => Effect.Effect<ReadonlyArray<Said>, WorkspaceHostError>;
    readonly status: (name: string) => Effect.Effect<WorkspaceStatus, WorkspaceHostError>;
    readonly exec: (
      name: string,
      args: ReadonlyArray<string>,
      options?: { readonly stdin?: string; readonly show?: boolean },
    ) => Effect.Effect<string, WorkspaceHostError>;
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
  }
>()("roamspace/WorkspaceHost") {}

const make = Effect.fn("WorkspaceHost.make")(function* (options: {
  readonly directory: string;
  readonly machine: string;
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
    ([lease.current.from, ...lease.saved].includes(stored.record.snapshot) || wentBack(stored, lease));

  /**
   * The storage is an older copy, as after its machine broke: it has this claim, with a save from before the last one
   * that this machine wrote down. Then the files here are the newest, and the next save repairs it. After a release, the
   * newest can be elsewhere. With an older disk here, it is this lease that has the older time.
   */
  const wentBack = ({ record }: WorkspaceRecords.StoredRecord, lease: Lease) =>
    lease.phase === "running" &&
    lease.savedAt !== undefined &&
    record.savedAt !== null &&
    Date.parse(record.savedAt) < Date.parse(lease.savedAt);

  /** False if they are gone, such as with a disk that is not mounted or a backup that left them out. */
  const hasFiles = Effect.fn("WorkspaceHost.hasFiles")(function* (
    name: string,
    lease: Lease,
    stored: WorkspaceRecords.StoredRecord | undefined,
  ) {
    if (lease.current === null) return false;
    const directory = stateDir(name, lease.current.state);
    if (!(yield* local(fs.exists(directory)))) return false;
    // Only a new workspace has nothing yet.
    return stored?.record.snapshot === null || (yield* local(fs.readDirectory(directory))).length > 0;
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
  const adopt = ({ savedAt, ...lease }: Lease, won: typeof Claim.Type): Lease => ({
    ...lease,
    // Of the same files. Another copy has its own.
    ...(savedAt !== undefined && lease.current?.state === won.state ? { savedAt } : {}),
    phase: "running",
    current: won,
    pending: [],
    saved: [],
    deleting: null,
    // A copy that was not released may hold work the new one does not.
    kept: (lease.current === null || lease.phase === "released"
      ? lease.kept
      : [...new Set([...lease.kept, lease.current.state])]
    ).filter((state) => state !== won.state),
  });

  const specOf = (name: string, lease: Lease, record: WorkspaceRecords.WorkspaceRecord) => ({
    id: lease.id,
    name,
    image: record.image,
    directory: stateDir(name, lease.current!.state),
    docker: record.docker === true,
    devices: record.devices === true,
    timeZone: record.timeZone,
  });

  const prepare = Effect.fn("WorkspaceHost.prepare")(function* (image: string, docker: boolean) {
    const built = yield* containers.built(image);
    if (built?.present === false) {
      const copy = yield* saves.findImage(built.tag).pipe(Effect.orElseSucceed(() => undefined));
      if (copy !== undefined) {
        yield* Effect.logInfo("Getting the workspace image from the storage.");
        yield* saves.loadImage(copy, built.load).pipe(
          Effect.andThen(containers.loaded(built.tag)),
          Effect.catch((error) => Effect.logWarning(error.message)),
        );
      }
    }
    yield* containers.prepare(image, docker);
  });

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

  /** Takes a new claim on `state`. Every launch goes through here. */
  const claim = Effect.fn("WorkspaceHost.claim")(function* (
    name: string,
    lease: Lease,
    state: string,
    stored: WorkspaceRecords.StoredRecord | undefined,
    base: Pick<
      WorkspaceRecords.WorkspaceRecord,
      "workspace" | "image" | "docker" | "devices" | "timeZone" | "snapshot" | "savedAt"
    >,
  ) {
    // A claim on an image that cannot run would take the workspace from a machine that can.
    yield* prepare(base.image, base.docker === true);
    const { workspace } = base;
    // The one that had this name here was deleted, perhaps on another machine. The new one gets nothing of its Docker.
    if (stored !== undefined && lease.current !== null && lease.current.workspace !== workspace)
      yield* containers.forgetDocker(lease.id);
    const mine = { claim: yield* uuid, workspace, state, from: base.snapshot };
    const waiting = yield* keep(name, { ...lease, pending: [...lease.pending, mine] });
    const record: WorkspaceRecords.WorkspaceRecord = {
      version: 1,
      workspace,
      epoch:
        (stored === undefined || stored.record.state === "deleted" ? 0 : stored.record.epoch) + 1,
      claim: mine.claim,
      machine: options.machine,
      state: "active",
      image: base.image,
      ...(base.docker === true ? { docker: true } : {}),
      ...(base.devices === true ? { devices: true } : {}),
      ...(base.timeZone === undefined ? {} : { timeZone: base.timeZone }),
      snapshot: base.snapshot,
      savedAt: base.savedAt,
    };
    if (!(yield* records.write(name, record, stored?.etag ?? null)))
      return yield* refuse("claimed-first", `Another machine claimed ${name} first.`);
    const next = yield* keep(name, adopt(waiting, mine));
    yield* containers.launch(specOf(name, next, record));
    return record;
  });

  const removeUnused = Effect.fn("WorkspaceHost.removeUnused")(function* (
    name: string,
    lease: Lease,
  ) {
    const used = new Set([
      ...lease.kept,
      ...(lease.current === null ? [] : [lease.current.state]),
      ...lease.pending.map(({ state }) => state),
    ]);
    const states = statesDir(name);
    for (const entry of yield* fs.readDirectory(states))
      if (!used.has(entry)) {
        yield* discard(path.join(states, entry));
      }
  });
  const discard = Effect.fn("WorkspaceHost.discard")(function* (directory: string) {
    if (yield* contents.drop(directory)) return;
    // Tools such as Go leave read-only directories that cannot be removed as they are.
    yield* Effect.ignore(makeWritable(directory));
    yield* fs.remove(directory, { recursive: true, force: true }).pipe(
      // Files of other users, which a container inside made.
      Effect.catch((cause) => Effect.mapError(containers.erase(directory), () => cause)),
    );
  });
  const makeWritable: (directory: string) => Effect.Effect<void, PlatformError.PlatformError> =
    Effect.fn("WorkspaceHost.makeWritable")(function* (directory) {
      yield* fs.chmod(directory, 0o700);
      for (const entry of yield* fs.readDirectory(directory)) {
        const child = path.join(directory, entry);
        const link = yield* Effect.option(fs.readLink(child));
        if (link._tag === "None" && (yield* fs.stat(child)).type === "Directory")
          yield* makeWritable(child);
      }
    });

  const stopIdle = Effect.fn("WorkspaceHost.stopIdle")(function* (name: string, lease: Lease, hint = "") {
    // Before the look at the turns: it can take a while, and one that starts meanwhile must not be cut off.
    if ((yield* containers.status(lease.id)) === "running") yield* containers.keepChanges(lease.id);
    const directory = stateDir(name, lease.current!.state);
    const before = yield* contents.runs(directory);
    if (before.busy > 0)
      return yield* refuse(
        "busy",
        `A turn in ${name} is running or waiting for you. Finish or stop it first.${hint}`,
      );
    yield* containers.stop(lease.id);
    const after = yield* contents.runs(directory);
    if (after.busy > 0 || after.total !== before.total)
      return yield* refuse(
        "busy",
        `A message reached ${name} while it was stopping, so it stays here.`,
      );
  });

  /** Only for a start right after it, on the same machine. */
  const stopBusy = Effect.fn("WorkspaceHost.stopBusy")(function* (name: string, lease: Lease) {
    if ((yield* containers.status(lease.id)) === "running") yield* containers.keepChanges(lease.id);
    if ((yield* contents.asking(stateDir(name, lease.current!.state))) > 0)
      return yield* refuse(
        "busy",
        `An agent in ${name} waits for your answer, and would not continue after a restart. Answer it first, or stop that turn.`,
      );
    yield* containers.stop(lease.id);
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
          const stored = yield* records.read(name);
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
            const state = yield* uuid;
            yield* changeStates(name, contents.create(stateDir(name, state)));
            yield* claim(name, lease, state, stored, {
              workspace: yield* uuid,
              image: input.create.image,
              docker: input.create.docker === true,
              devices: input.create.devices === true,
              ...(input.create.timeZone === undefined ? {} : { timeZone: input.create.timeZone }),
              snapshot: null,
              savedAt: null,
            });
            return { continuedFrom: null };
          }
          // Repeating one that was interrupted is fine.
          const isRepeated =
            owned &&
            stored.record.state === "active" &&
            stored.record.epoch === 1 &&
            input.create?.image === stored.record.image &&
            (input.create.docker === true) === (stored.record.docker === true) &&
            (input.create.devices === true) === (stored.record.devices === true) &&
            input.create.timeZone === stored.record.timeZone;
          if (input.create !== undefined && !isRepeated)
            return yield* refuse("exists", `A workspace named ${name} already exists.`);

          const record = {
            ...stored.record,
            image: input.image ?? stored.record.image,
            docker: input.docker ?? stored.record.docker === true,
            devices: input.devices ?? stored.record.devices === true,
            ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
          };
          // Repeating a takeover that worked must not roll back the work since.
          if (record.state === "active" && owned) {
            const container = yield* containers.status(lease.id);
            if (container === "paused") yield* containers.unpause(lease.id);
            if (container === "paused" || container === "running") {
              if (
                input.restart !== true &&
                record.image === stored.record.image &&
                record.docker === (stored.record.docker === true) &&
                record.devices === (stored.record.devices === true) &&
                record.timeZone === stored.record.timeZone
              )
                return { continuedFrom: null };
              yield* prepare(record.image, record.docker);
              yield* input.interrupt === true
                ? stopBusy(name, lease)
                : stopIdle(name, lease, " Or add --interrupt, if none waits for you: T3 Code then tries to continue it after the restart.");
            }
            yield* claim(name, lease, lease.current!.state, stored, record);
            return { continuedFrom: null };
          }
          if (record.state === "active" && input.continueFromLastSave !== true)
            return yield* refuse(
              "owned-elsewhere",
              record.machine === options.machine
                ? `This machine's files of ${name} are not its latest, as after restoring a disk. If no other machine runs it, continue from the last save (${record.savedAt ?? "none"}) with --continue-from-last-save.`
                : `${name} belongs to ${record.machine}. Release it there first. If that machine is lost, continue from the last save (${record.savedAt ?? "none"}) with --continue-from-last-save.`,
            );
          if (record.snapshot === null)
            return yield* refuse(
              "no-save",
              `${name} has never been saved, so it cannot continue here.`,
            );

          yield* prepare(record.image, record.docker);
          // Something of ours may still run here after a takeover.
          yield* containers.stop(lease.id);
          const reusable = owned && lease.phase === "released";
          let state = lease.current?.state ?? "";
          if (!reusable) {
            yield* local(changeStates(name, removeUnused(name, lease)));
            state = yield* uuid;
            const target = stateDir(name, state);
            yield* changeStates(name, contents.create(target));
            yield* saves.restore(record.workspace, record.snapshot, target);
            yield* contents.check(target);
            if (record.state === "active") {
              yield* contents.forgetAddresses(target);
              yield* contents.separateHistory(target, record.epoch + 1);
            }
            yield* contents.sync(target);
          }
          yield* claim(name, lease, state, stored, record);
          return { continuedFrom: record.state === "active" ? record.machine : null };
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
            // What an interrupted save left.
            if (yield* local(fs.exists(stageDir(name)))) yield* Effect.ignore(discard(stageDir(name)));
            return lease.phase === "fenced" ? ("fenced" as const) : ("not-here" as const);
          }
          // An interrupted save leaves it frozen. It is our own container, whoever owns the record.
          if ((yield* containers.status(lease.id)) === "paused")
            yield* containers.unpause(lease.id);

          const answer = yield* Effect.result(records.read(name));
          if (answer._tag === "Failure")
            return answer.failure.rejected ? ("storage-refused" as const) : ("offline" as const);
          const stored = answer.success;
          // A deleted record proves nothing about ownership.
          if (stored === undefined)
            return lease.phase === "running" ? ("record-missing" as const) : ("not-here" as const);
          lease = yield* settle(name, lease, stored);
          if (lease.phase !== "running") return "not-here" as const;
          if (!owns(stored, lease)) {
            yield* containers.stop(lease.id);
            // It may hold work the other copy does not.
            const kept = [...new Set([...lease.kept, lease.current!.state])];
            yield* keep(name, { ...lease, phase: "fenced", kept });
            return "fenced" as const;
          }
          if (stored.record.state === "saved") {
            yield* containers.stop(lease.id);
            yield* keep(name, { ...lease, phase: "released" });
            return "released" as const;
          }
          if ((yield* containers.status(lease.id)) === "running") {
            if (stored.record.docker !== true) return "running" as const;
            const attached = yield* Effect.result(
              containers.attachDocker(specOf(name, lease, stored.record)),
            );
            return attached._tag === "Success" ? ("running" as const) : ("no-docker" as const);
          }
          // Docker would make an empty folder in its place, and the next save would replace the last good one.
          if (!(yield* hasFiles(name, lease, stored)))
            return yield* refuse(
              "local-state",
              `The files of ${name} are gone from this machine: ${stateDir(name, lease.current!.state)}. Are they on a disk that is not mounted? If they are lost, continue from the last save with \`roamspace start ${name} --continue-from-last-save\`.`,
            );
          yield* claim(name, lease, lease.current!.state, stored, stored.record);
          return "started" as const;
        }),
      );
    },
  );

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
    snapshot: string,
    /** The claim whose files were saved. */
    from: string,
  ) {
    const savedAt = DateTime.formatIso(yield* DateTime.now);
    const { stored, lease } = yield* owned(name);
    const changed = refuse("claimed-first", `${name} changed hands before this save finished.`);
    if (stored.record.claim !== from || stored.record.state !== "active") return yield* changed;
    const noted = yield* keep(name, { ...lease, saved: [...new Set([...lease.saved, snapshot])] });
    if (!(yield* records.write(name, { ...stored.record, state, snapshot, savedAt }, stored.etag)))
      return yield* changed;
    return yield* keep(name, { ...noted, saved: [snapshot], savedAt });
  });

  /** Holds the container still while `use` reads its files. */
  const frozen = Effect.fn("WorkspaceHost.frozen")(function* <A, E>(
    lease: Lease,
    use: Effect.Effect<A, E>,
  ) {
    if ((yield* containers.status(lease.id)) !== "running") return yield* use;
    return yield* Effect.acquireUseRelease(
      containers.pause(lease.id),
      () => use,
      // If this fails, the next supervision step unfreezes it.
      () => Effect.ignore(containers.unpause(lease.id)),
    );
  });

  const saveable = Effect.fn("WorkspaceHost.saveable")(function* (name: string) {
    const { stored, lease } = yield* owned(name);
    if (stored.record.state !== "active")
      return yield* refuse("claimed-first", `${name} is already saved and released.`);
    return { record: stored.record, lease, directory: stateDir(name, lease.current!.state) };
  });

  /** Uploads a copy, so the workspace only stands still while `take` makes that. Undefined if it could not. */
  const saveCopy = Effect.fn("WorkspaceHost.saveCopy")(function* (
    name: string,
    take: (
      directory: string,
      stage: string,
    ) => Effect.Effect<boolean, WorkspaceContents.WorkspaceContentsError>,
  ) {
    const stage = stageDir(name);
    const { record, directory, taken } = yield* exclusively(
      name,
      Effect.gen(function* () {
        const { record, lease, directory } = yield* saveable(name);
        yield* local(discard(stage));
        const taken = yield* frozen(lease, take(directory, stage)).pipe(
          Effect.onError(() => Effect.ignore(discard(stage))),
        );
        return { record, directory, taken };
      }),
    );
    // Not under the lock: a slow upload must not delay the ownership check.
    const saved = yield* Effect.gen(function* () {
      if (!taken || (yield* contents.hasGaps(stage))) return undefined;
      const without = yield* contents.unreadable(stage);
      const snapshot = yield* saves.backup({
        name,
        workspace: record.workspace,
        directory: stage,
        parents: [record.snapshot],
        source: "still",
        without,
      });
      return { snapshot, without: without.map((file) => path.join(directory, path.relative(stage, file))) };
    }).pipe(Effect.ensuring(Effect.ignore(discard(stage))));
    if (saved !== undefined)
      yield* exclusively(name, publish(name, "active", saved.snapshot, record.claim));
    return saved;
  });

  /** Uploads twice: while work goes on, then what changed meanwhile with the workspace frozen. */
  const saveInPlace = Effect.fn("WorkspaceHost.saveInPlace")(function* (name: string) {
    const before = yield* saveable(name);
    const live = yield* saves.backup({
      name,
      workspace: before.record.workspace,
      directory: before.directory,
      parents: [before.record.snapshot],
      source: "live",
      without: yield* contents.unreadable(before.directory),
    });
    return yield* exclusively(
      name,
      Effect.gen(function* () {
        const { record, lease, directory } = yield* saveable(name);
        if (record.claim !== before.record.claim)
          return yield* refuse("claimed-first", `${name} changed hands before this save finished.`);
        // Not the live save as parent: a file caught halfway could look unchanged. Its uploaded
        // data is still found. The first save has no other parent.
        const saved = yield* frozen(
          lease,
          Effect.gen(function* () {
            const without = yield* contents.unreadable(directory);
            const snapshot = yield* saves.backup({
              name,
              workspace: record.workspace,
              directory,
              parents: [record.snapshot, live],
              source: "frozen",
              without,
            });
            return { snapshot, without };
          }),
        );
        yield* publish(name, "active", saved.snapshot, record.claim);
        return saved;
      }),
    );
  });

  const save = Effect.fn("WorkspaceHost.save")(function* (name: string) {
    const { directory, lease } = yield* saveable(name);
    if ((yield* containers.status(lease.id)) === "running") yield* containers.keepChanges(lease.id);
    if (yield* contents.canSnapshot(directory)) {
      // What is written now does not have to be written while the workspace stands still.
      yield* Effect.ignore(contents.sync(directory));
      const saved = yield* saveCopy(name, contents.snapshot);
      if (saved !== undefined) return saved;
    }
    // A copy cannot leave out what it cannot read.
    if (
      (yield* contents.unreadable(directory)).length === 0 &&
      (yield* contents.bytes(directory)) <= MAX_COPIED_BYTES
    ) {
      const saved = yield* saveCopy(name, (from, to) => Effect.as(contents.copy(from, to), true));
      if (saved !== undefined) return saved;
    }
    return yield* saveInPlace(name);
  });

  const existing = Effect.fn("WorkspaceHost.existing")(function* (name: string) {
    const stored = yield* records.read(name);
    return exists(stored) ? stored : yield* refuse("missing", `There is no workspace named ${name} in your storage.`);
  });

  /** The newest of these saves, the oldest first, that has it. Mostly that is one of the last few. */
  const newestWith = Effect.fn("WorkspaceHost.newestWith")(function* (
    workspace: string,
    from: ReadonlyArray<WorkspaceSaves.Save>,
    file: string,
  ) {
    let left = from;
    // Of a large folder, each save costs time.
    for (let count = 1; left.length > 0; count = Math.min(count * 4, 64)) {
      const some = left.slice(-count);
      left = left.slice(0, -count);
      const found = yield* saves.find(workspace, some.map(({ id }) => id), file);
      const save = some.findLast(({ id }) => found.has(id));
      if (save !== undefined) return { ...save, ...found.get(save.id)! };
    }
    return undefined;
  });

  const history: WorkspaceHost["Service"]["history"] = Effect.fn("WorkspaceHost.history")(
    function* (name, file) {
      const { workspace } = (yield* existing(name)).record;
      const all = yield* saves.all(workspace);
      const some = all.slice(-MOST_SEARCHED);
      const hasOlder = some.length < all.length;
      if (file === undefined) return { saves: all, versions: [], hasOlder: false };
      const newest = yield* newestWith(workspace, some, file);
      if (newest?.kind !== "file") return { saves: all, newest, versions: [], hasOlder };
      const found = yield* saves.find(workspace, some.map(({ id }) => id), file);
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

  /** One at a time, so that each knows how much room there is. */
  const copying = yield* Semaphore.make(1);
  const bring: WorkspaceHost["Service"]["bring"] = Effect.fn("WorkspaceHost.bring")(
    function* ({ name, file, save, directory, copies }) {
      const { workspace } = (yield* existing(name)).record;
      const all = yield* saves.all(workspace);
      const chosen = save === undefined ? all.slice(-MOST_SEARCHED) : all.filter(({ id }) => id.startsWith(save));
      if (save !== undefined && chosen.length !== 1)
        return yield* refuse("missing", `${name} has no save ${save}. It may be deleted by now.`);
      const found = yield* newestWith(workspace, chosen, file);
      if (found === undefined)
        return yield* refuse(
          "missing",
          save === undefined ? `None of the last ${chosen.length} saves of ${name} has /state${file}.` : `Save ${save} does not have /state${file}.`,
        );
      return yield* copying.withPermits(1)(
        Effect.gen(function* () {
          const bytes = yield* saves.weigh(workspace, found.id, file, directory);
          const free = yield* Effect.try({
            try: () => {
              const { bavail, bsize } = NodeFS.statfsSync(directory);
              return bavail * bsize;
            },
            catch: (cause) => localFailure(cause as Error),
          });
          if (bytes * copies + ROOM_LEFT > free)
            return yield* refuse(
              "local-state",
              `The disk has no room for it: /state${file} has ${WorkspaceSaves.sizeOf(bytes)} in that save, and only ${WorkspaceSaves.sizeOf(free)} are free. Restore a part of it.`,
            );
          yield* saves.bring(workspace, found.id, file, directory);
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
      const all = yield* saves.all(record.workspace);
      const surplus = new Set(yield* saves.surplus(record.workspace, keep, needed(record, yield* readLease(name))));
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
        const { workspace } = before.record;
        const surplus = yield* saves.surplus(workspace, keep, before.needed);
        // Another machine can have taken over meanwhile, and made a save with a clock that is behind.
        const now = yield* thinnable(name);
        if (now === undefined || now.record.claim !== before.record.claim) return undefined;
        return { workspace, surplus };
      }),
    );
    if (chosen === undefined) return null;
    yield* saves.thin(chosen.workspace, chosen.surplus);
    return chosen.surplus.length;
  });

  const release = Effect.fn("WorkspaceHost.release")(function* (name: string) {
    const releasing = Effect.gen(function* () {
      const { stored, lease } = yield* owned(name);
      if (stored.record.state === "saved") {
        yield* containers.stop(lease.id);
        yield* keep(name, { ...lease, phase: "released" });
        return [];
      }
      const directory = stateDir(name, lease.current!.state);
      // Old saves can be on their way out for minutes. The workspace goes on meanwhile.
      yield* saves.free(stored.record.workspace);
      yield* stopIdle(name, lease);
      const without = yield* contents.unreadable(directory);
      // Before the record says that another machine may continue without these files.
      if (without.length > 0)
        yield* keep(name, {
          ...lease,
          kept: [...new Set([...lease.kept, lease.current!.state])],
        });
      const snapshot = yield* saves.backup({
        name,
        workspace: stored.record.workspace,
        directory,
        parents: [stored.record.snapshot],
        source: "still",
        without,
      });
      const noted = yield* publish(name, "saved", snapshot, stored.record.claim);
      yield* keep(name, { ...noted, phase: "released" });
      return without;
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
      const { scope, workspace } = yield* exclusively(name, stopAndMark(input)).pipe(
        Effect.tapError(() => Effect.ignore(supervise(name))),
      );
      if (scope !== "files") {
        // Not under the lock: other workspaces' saves can hold this up.
        yield* saves.remove(workspace);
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
          yield* local(changeStates(name, removeUnused(name, lease)));
          for (const entry of ["states", "problem.json", "lease.json"])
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
      const threads = yield* Effect.result(contents.runs(stateDir(name, lease.current!.state)));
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
    const nothing = yield* keep(name, {
      id: lease.id,
      phase: "released",
      current: null,
      pending: [],
      saved: [],
      kept: [],
      deleting: plan.workspace,
    });
    // One by one, because that is how subvolumes go at once.
    yield* local(changeStates(name, removeUnused(name, nothing)));
    for (const entry of ["states", "stage"]) yield* local(discard(path.join(root(name), entry)));
    return plan;
  });

  const requireLocal = Effect.fn("WorkspaceHost.requireLocal")(function* (name: string) {
    const lease = yield* readLease(name);
    if (lease?.current == null) return yield* refuse("missing", `${name} is not on this machine.`);
    return { ...lease, current: lease.current };
  });
  const runs = Effect.fn("WorkspaceHost.runs")(function* (name: string) {
    const lease = yield* requireLocal(name);
    return yield* contents.runs(stateDir(name, lease.current.state));
  });
  const chat = Effect.fn("WorkspaceHost.chat")(function* (name: string, thread: string, most: number) {
    const lease = yield* requireLocal(name);
    return yield* contents.chat(stateDir(name, lease.current.state), thread, most);
  });
  const exec = Effect.fn("WorkspaceHost.exec")(function* (
    name: string,
    args: ReadonlyArray<string>,
    options?: { readonly stdin?: string; readonly show?: boolean },
  ) {
    return yield* containers.exec((yield* requireLocal(name)).id, args, options);
  });
  const enter: WorkspaceHost["Service"]["enter"] = Effect.fn("WorkspaceHost.enter")(
    function* (name, args, terminal) {
      const start = Effect.gen(function* () {
        const { id, current } = yield* requireLocal(name);
        const status = yield* containers.status(id);
        // An interrupted save left it so.
        if (status === "paused") yield* containers.unpause(id);
        else if (status !== "running")
          return yield* refuse(
            "missing",
            `${name} does not run here. Start it with \`roamspace start ${name}\`.`,
          );
        // The command removes this file when it starts. The engine does not tell.
        const waiting = path.join("cache", `.starts-${yield* uuid}`);
        const file = path.join(stateDir(name, current.state), waiting);
        if (!WorkspaceContents.staysInside(stateDir(name, current.state), file))
          return yield* refuse("local-state", `The folder /state/cache of ${name} is a link that leads out of the workspace.`);
        // Anyone may empty the cache, also while the workspace runs.
        yield* local(fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 }));
        yield* local(fs.writeFileString(file, ""));
        const command = yield* containers
          .enter(id, ["sh", "-c", 'rm -f "$1"; shift; exec "$@"', "sh", `/state/${waiting}`, ...args], terminal)
          .pipe(Effect.ensuring(Effect.ignore(fs.remove(file, { force: true }))), Effect.forkScoped);
        for (let attempt = 0; attempt < 400 && (yield* local(fs.exists(file))); attempt += 1)
          yield* Effect.sleep("50 millis");
        return command;
      });
      // The engine refuses to start a command while a save holds the workspace still. So it starts under the lock.
      // Once it runs, a save may go on: the command then stands still for a moment too.
      return yield* Effect.scoped(Effect.flatMap(exclusively(name, start), Fiber.join));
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
    return {
      name,
      phase: lease?.phase ?? "idle",
      kept: (lease?.kept ?? []).map((state) => stateDir(name, state)),
      container,
      record:
        answer._tag === "Failure"
          ? undefined
          : stored === undefined
            ? null
            : (record as WorkspaceStatus["record"]),
      owned: owns(stored, lease),
    };
  });

  const localNames = Effect.gen(function* () {
    const names: string[] = [];
    for (const entry of yield* fs.readDirectory(options.directory))
      if (yield* fs.exists(path.join(options.directory, entry, "lease.json"))) names.push(entry);
    return names;
  }).pipe(Effect.orElseSucceed(() => []));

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
    const exists = others.filter(({ record }) => record !== null && record?.state !== "deleted");
    return { workspaces: [...mine, ...exists], missing };
  });

  return WorkspaceHost.of({
    prepare,
    devices: containers.devices,
    shareImage,
    start,
    release,
    save,
    history,
    bring,
    weighKeep,
    thin,
    planRemoval,
    remove,
    supervise,
    runs,
    chat,
    status,
    exec,
    enter,
    local: localNames,
    all,
  });
});

export const layer = (options: { readonly directory: string; readonly machine: string }) =>
  Layer.effect(WorkspaceHost, make(options));
