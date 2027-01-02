import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import { isSea } from "node:sea";

import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest } from "effect/http";

import packageJson from "../package.json" with { type: "json" };
import type { CloudError, Offers } from "./clouds.ts";
import { type DiskPlan, isDirect, isInFstab, planOf, tooLarge } from "./disk.ts";
import { type Facts, failsIn, freeIdIn, judge, judgeBase, judgeSession, judgeWorkspaces, memory, type Needs, numberIn, textIn } from "./doctor.ts";
import * as ProcessRunner from "./ProcessRunner.ts";
import { makeRelay, startOf } from "./relay.ts";
import { judgeWith } from "./reviewer.ts";
import * as WorkspaceContainers from "./Containers.ts";
import * as WorkspaceContents from "./Contents.ts";
import * as WorkspaceHost from "./Host.ts";
import * as WorkspaceRecords from "./Records.ts";
import { type Asked, type Cancelled, isOpen, makeRestarts, TAKEN_BACK } from "./restarts.ts";
import * as Rentals from "./Rentals.ts";
import { PREPARED_WITHIN_MS, problemOfRental, type Rental } from "./Rentals.ts";
import { type AgentPorts, answerAsk, endUnready, forbid, FREE, makeBudgetPort } from "./agents.ts";
import { makeApprovals } from "./approvals.ts";
import { makeSecrets, type Secrets, settingsOn } from "./secrets.ts";
import type { SharedRecords } from "./shared.ts";
import { answerSignIn, SIGN_INS, type SignInPorts } from "./signIns.ts";
import { type Answer, makeAsks } from "./asks.ts";
import { type Budget, type BudgetError, type Cap, type Limits, makeBudgets, type Policy, spentIn } from "./budget.ts";
import { localImage } from "./image.ts";
import {
  closeStorage,
  type Copied,
  Copy,
  CopyError,
  type CopyState,
  copyBack,
  copyStorage,
  decodePlaces,
  type Every,
  forgetMove,
  idOf,
  isDue,
  isInCopy,
  isMoved,
  isSamePlace,
  makeCopies,
  makePrimaries,
  MOVED_AWAY,
  movedTo,
  OldCopy,
  placeOf,
  PLACES,
  readPlaces,
  sayMoved,
  switchPlace,
  takeIntoUse,
  takePrimariesAlong,
  type To,
  writePlaces,
  wrongWithCopy,
} from "./copying.ts";
import { type Lending, makeLender } from "./lending.ts";
import { type AllSaid, FAILS, kindOf, makeMachines, overview, type Said, SAY_EVERY_MS, SAYS, waitsNow, type Wrong, wrongWith } from "./machines.ts";
import { acquireLock } from "./lock.ts";
import {
  isOnInternet,
  freePort,
  portOf,
  makeOwnStorage,
  OwnStorage,
  readServe,
  SERVER_IMAGE,
  SERVER_PATH,
  SERVER_VERSION,
  serverArgs,
  serverSettings,
  serveCommand,
  storageOf,
  withNewKey,
} from "./ownStorage.ts";
import { ASKED_WITHIN_MS, type Heard, type Lender, makeOwn, makePool, OWN } from "./pool.ts";
import { CLOUDS, forAgents } from "./providers.ts";
import { type Access, bootScript, enter, imagesOnly, sshFiles } from "./rented.ts";
import { answerSaved, patient, type SavedPorts } from "./saved.ts";
import { type Answer as SaveAnswer, makeSaveNow } from "./saveNow.ts";
import { Checked, makeChecking } from "./checking.ts";
import { makePolicy, makeThinning } from "./thinning.ts";
import * as WorkspaceSaves from "./Saves.ts";
import { step } from "./steps.ts";
import { installTool } from "./tool.ts";
import { install, isNewer, newest } from "./update.ts";
import { Kept, makeNotify, makeWatch, MESSAGES, wrongAddress } from "./notify.ts";
import { answerUpdate, Failed, makeWanted, UpdateError, type UpdatePorts, type Wanted } from "./updates.ts";

const Machine = Schema.Struct({
  name: Schema.NonEmptyString,
  engine: Schema.NonEmptyArray(Schema.NonEmptyString),
  dns: Schema.Array(Schema.NonEmptyString),
  /** It only gets the workspace image. */
  rented: Schema.optionalKey(Schema.Boolean),
});
const Clouds = Schema.Record(
  Schema.String,
  Schema.Struct({
    key: Schema.NonEmptyString,
    /** Where its machines are, for a provider that lets the owner choose. */
    region: Schema.optionalKey(Schema.NonEmptyString),
  }),
);
const Peers = Schema.Record(
  Schema.String,
  Schema.Struct({ target: Schema.NonEmptyString, command: Schema.NonEmptyString }),
);
export type WorkspacePeer = (typeof Peers.Type)[string];

/** Everything another machine of the same owner needs. Travels over SSH's standard input only. */
export const MachineInvite = Schema.Struct({
  storage: WorkspaceRecords.WorkspaceStorage,
  saveKey: Schema.NonEmptyString,
  login: Schema.NullOr(Schema.String),
  dns: Schema.Array(Schema.NonEmptyString),
  /** Names of the owner's other machines. */
  taken: Schema.Array(Schema.String),
  rented: Schema.optionalKey(Schema.Boolean),
  images: Schema.optionalKey(WorkspaceSaves.ImagesAccess),
  /** The machine that the owner just removed. */
  removed: Schema.optionalKey(Schema.String),
  /** The settings in the storage are encrypted, and it believes no others. */
  settled: Schema.optionalKey(Schema.Boolean),
});
export type MachineInvite = typeof MachineInvite.Type;

export class WorkspaceSetupError extends Schema.TaggedError<WorkspaceSetupError>()(
  "WorkspaceSetupError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface BurstInput {
  readonly name: string;
  /** Null for the only one that was added. */
  readonly cloud: string | null;
  readonly size: string | undefined;
  readonly hours: number;
  readonly idleMinutes: number;
  readonly tell: (text: string) => Effect.Effect<void>;
  /** An agent asked for it. The size then has this price per hour. */
  readonly agent?: { readonly size: string; readonly price: number; readonly approved?: boolean };
  /** False if one of that size is enough, whoever rented it. */
  readonly another?: boolean;
  /** Called when it has a file. False if nobody wants it anymore. */
  readonly onFile?: () => boolean;
}

export interface KnownMachine {
  readonly name: string;
  /** Undefined if it was not added from here, and for this machine itself. */
  readonly peer: WorkspacePeer | undefined;
  /** What it says of itself, if it lends. */
  readonly lender: Lender | undefined;
  /** The workspaces that it runs, or that nobody released since. */
  readonly has: ReadonlyArray<string>;
}
export interface KnownMachines {
  /** The name of this one, which is in the list too. */
  readonly here: string;
  /** The machine that keeps the storage. Null with a bucket. */
  readonly keeper: string | null;
  readonly accessKeyId: string;
  readonly machines: ReadonlyArray<KnownMachine>;
  /** Not in that list: they had a workspace that is released now. The owner may have removed them. */
  readonly earlier: ReadonlyArray<string>;
  /** Why some can be missing. */
  readonly missing: string | null;
}

/** There if this machine lends. */
const LendingFile = Schema.Struct({ address: Schema.NonEmptyString });

/** By name, what was the storage before. */
const Left = Schema.Record(
  Schema.String,
  Schema.Struct({
    storage: WorkspaceRecords.WorkspaceStorage,
    /** Since when. */
    at: Schema.Finite,
    /** It says where the storage is now. */
    isTold: Schema.optionalKey(Schema.Boolean),
  }),
);

/** What the supervisor last ran into, for `roamspace list`. */
/** An older version only wrote `detail`, with all in it. */
const Problem = Schema.Struct({ detail: Schema.optionalKey(Schema.String), docker: Schema.optionalKey(Schema.String) });

const SERVICE = "roamspace.service";
const STORAGE_SERVICE = "roamspace-storage.service";
/**
 * For all workspaces here together, with their Docker and what this machine lends. The rest stays free for the machine itself, which
 * otherwise stops answering. An owner who wants another limit has `systemctl --user edit` for that.
 */
const SLICE_UNIT = "[Unit]\nDescription=roamspace: the workspaces\n\n[Slice]\nMemoryMax=90%\n";
const TIDY_EVERY = "1 hour";
/** The questions that src/saved.ts answers. */
const SAVED: ReadonlySet<string> = new Set(["save", "saves", "missing", "restore", "restored", "restart", "cancel-restart"]);
const SHARE_IMAGES_EVERY_MS = 60_000;
const SHARE_IMAGES_RETRY_MS = 2 * 60 * 60_000;
const SUPERVISE_EVERY = "10 seconds";
/** Whether this machine has something new to say to the others. */
const SAY_LOOK_EVERY = "1 minute";
const UPDATE_RETRY_MS = 10 * 60_000;
/** Of one workspace at the same time. Each one asks the bucket and the provider. */
const MOST_QUESTIONS = 10;
const SAVE_AT_LEAST_EVERY_MS = 5 * 60_000;
/** While no agent works. T3 Code always writes something, so each save looks at all files again. */
const SAVE_QUIET_EVERY_MS = 30 * 60_000;
const SAVE_RETRY_MAX_MS = 5 * 60_000;
const SLOW_SAVE_MS = 15 * 60_000;
/** Not at once: a service that starts again and again would do nothing else. */
const THIN_FIRST = "10 minutes";
const THIN_LOOK_EVERY = "5 minutes";
const COPY_LOOK_EVERY = "5 minutes";
const FOLLOW_EVERY = "1 minute";
/** So long, this machine still serves the folder that was the storage, for machines that were off. */
const SERVES_MS = 7 * 24 * 60 * 60_000;
const COPY_RETRY_MS = 60 * 60_000;
const COPY_BUSY = "This machine makes that copy now already. Try again when it is done.";
const COPY_CHANGED = "Your change is kept, and counts from the next copy on. This machine makes one now already.";

interface Looked {
  readonly wrong: ReadonlyArray<Wrong>;
  /** The restart that waits: what `status` says here, with the titles of threads, and what the other machines hear. */
  readonly waits: { readonly here: string; readonly there: string; readonly onlyT3: boolean } | undefined;
  /** Someone took back the one of an update. */
  readonly isTakenBack: boolean;
}

/** This machine's part in the owner's pool: its settings, its service, and the other machines. */
export class WorkspaceMachine extends Context.Service<
  WorkspaceMachine,
  {
    /**
     * Checks the engine and bucket before this machine counts as set up. Without a save key it
     * makes one, or keeps the one an earlier attempt made. Without storage it keeps what it has,
     * and a new machine then runs the storage itself.
     */
    readonly setup: (
      invite: Omit<MachineInvite, "saveKey" | "storage"> & {
        readonly saveKey: string | null;
        readonly storage: WorkspaceRecords.WorkspaceStorage | null;
        /** The storage is in this folder, such as a copy on another disk. It stays there. */
        readonly folder?: string;
        /** What the owner calls it. */
        readonly named?: string;
      },
    ) => Effect.Effect<
      {
        readonly name: string;
        readonly saveKey: string;
        readonly first: boolean;
        /** The folder with the storage, if this machine keeps it. */
        readonly keeps: string | null;
        /** The storage is now what was the second copy that this machine made. */
        readonly wasCopy: boolean;
        /** With `folder`: where this machine set the storage aside that it kept until now. */
        readonly old: string | null;
      },
      | WorkspaceSetupError
      | WorkspaceRecords.StorageUnavailableError
      | WorkspaceRecords.StorageUnsafeError
      | WorkspaceSaves.SaveError
    >;
    /** For the machine at SSH address `target`. */
    readonly invite: (
      target: string,
      withLogin: boolean,
    ) => Effect.Effect<MachineInvite, WorkspaceSetupError>;
    /** The workspace host of a machine that is set up. */
    readonly host: Effect.Effect<WorkspaceHost.WorkspaceHost["Service"], WorkspaceSetupError>;
    /** Gets an image ahead of time. */
    readonly prepareImage: (image: string) => Effect.Effect<void, WorkspaceSetupError | WorkspaceHost.WorkspaceHostError>;
    /** What this machine is called in the records. */
    readonly name: Effect.Effect<string, WorkspaceSetupError>;
    readonly peers: Effect.Effect<typeof Peers.Type, WorkspaceSetupError>;
    readonly addPeer: (
      name: string,
      peer: WorkspacePeer,
    ) => Effect.Effect<void, WorkspaceSetupError>;
    /** The owner's machines: those that were added here, that lend, that have a workspace, or that keep the storage. */
    readonly known: Effect.Effect<KnownMachines, WorkspaceSetupError | WorkspaceHost.WorkspaceHostError>;
    /** The machine that keeps the storage. Null with a bucket. */
    readonly keeper: Effect.Effect<string | null, WorkspaceSetupError>;
    /** Gives this machine a new key: the one of `storage`, or a new one for the storage that it keeps itself. */
    readonly replaceKey: (
      storage: WorkspaceRecords.WorkspaceStorage | null,
    ) => Effect.Effect<
      void,
      | WorkspaceSetupError
      | WorkspaceRecords.StorageUnavailableError
      | WorkspaceRecords.StorageUnsafeError
      | WorkspaceSaves.SaveError
    >;
    /** Takes a machine out of the lists. */
    readonly forgetMachine: (name: string) => Effect.Effect<void, WorkspaceSetupError | CloudError>;
    /**
     * Makes the copy with this name now, and remembers what is asked of it. With `to` it is a new one, or one that this machine takes
     * over from another.
     */
    readonly copy: (name: string, asked?: { readonly to?: To; readonly every?: Every; /** Null for all. */ readonly only?: ReadonlyArray<string> | null }) => Effect.Effect<Copied & CopyState, WorkspaceSetupError | CopyError>;
    /**
     * Makes this copy the storage for all machines, and what was the storage a copy. Workspaces go on meanwhile. If it stops before the
     * copy is in use, nothing changed. Later, the service goes on with it.
     */
    readonly makePrimary: (name: string) => Effect.Effect<void, WorkspaceSetupError | CopyError>;
    /** The copy with this name, if this machine makes it. */
    readonly ownCopy: (name: string) => Effect.Effect<CopyState, WorkspaceSetupError | CopyError>;
    /** The copy with this name, if it can take the place of a storage that is lost. */
    readonly afterLoss: (name: string) => Effect.Effect<CopyState, WorkspaceSetupError | CopyError>;
    /** Goes on with that copy. Gives the folder in which this machine kept the storage, if it did. */
    readonly replaceLost: (name: string) => Effect.Effect<string | null, WorkspaceSetupError | CopyError>;
    /** What the service does each minute: it goes to where the storage is now, and ends what was cut off here. */
    readonly follow: Effect.Effect<
      void,
      WorkspaceSetupError | CopyError | WorkspaceRecords.StorageUnavailableError | WorkspaceRecords.StorageUnsafeError | WorkspaceSaves.SaveError
    >;
    /**
     * Gives this workspace the place with this name for its saves, which is the storage of all or a copy that this machine makes. It goes on
     * meanwhile. If this stops halfway, nothing changed.
     */
    readonly moveSaves: (name: string, workspace: string) => Effect.Effect<void, WorkspaceSetupError | CopyError>;
    /** Until when that place has the work of a workspace of which the own one is lost. Null if it was never saved. Fails if that one works. */
    readonly lastSaveIn: (name: string, workspace: string) => Effect.Effect<number | null, WorkspaceSetupError | CopyError>;
    /** Goes on with that save. */
    readonly goOnIn: (name: string, workspace: string) => Effect.Effect<void, WorkspaceSetupError | CopyError>;
    /** The places that workspaces have for themselves, of which all machines can read the key: for people, by name. */
    readonly primaries: Effect.Effect<Readonly<Record<string, string>>, WorkspaceSetupError | CopyError>;
    /** Forgets a copy, and leaves the files. Gives the place. */
    readonly removeCopy: (name: string) => Effect.Effect<string, WorkspaceSetupError | CopyError>;
    /** Those that this machine makes, also without the storage. */
    readonly ownCopies: Effect.Effect<Readonly<Record<string, CopyState>>, WorkspaceSetupError>;
    /** The storage itself, in the list of copies. */
    readonly main: Effect.Effect<{ readonly name: string; readonly place: string }, WorkspaceSetupError>;
    /** Those of all machines. */
    readonly copies: Effect.Effect<Readonly<Record<string, CopyState>>, WorkspaceSetupError | CopyError>;
    /** Whether this machine has API keys for the agents in new workspaces. */
    readonly hasApiKeys: Effect.Effect<boolean>;
    /** Null if machines outside the owner's network can reach the storage, and otherwise how to change that. */
    readonly notPublic: Effect.Effect<string | null, WorkspaceSetupError>;
    /** Installs and starts the user service that supervises this machine's workspaces. */
    readonly ensureService: Effect.Effect<void, WorkspaceSetupError>;
    /** Keeps this machine's workspaces running and saved. Never returns. */
    readonly run: Effect.Effect<never, WorkspaceSetupError>;
    readonly problem: (name: string) => Effect.Effect<{ readonly saves?: string; readonly docker?: string }>;
    /** What is wrong with what this machine has of a workspace, and how a restart goes that the service here has to do. */
    readonly look: (workspace: WorkspaceHost.WorkspaceStatus) => Effect.Effect<Looked>;
    /** What all machines say of themselves. */
    readonly said: Effect.Effect<AllSaid, WorkspaceSetupError | WorkspaceRecords.StorageUnavailableError>;
    /** Where messages go when a workspace is no longer saved, or null. See src/notify.ts. */
    readonly notifies: Effect.Effect<string | null, WorkspaceSetupError | WorkspaceRecords.StorageUnavailableError>;
    /** Sends a first message there, and lets all machines use it if that worked. Null ends the messages. */
    readonly notifyAt: (address: string | null) => Effect.Effect<void, WorkspaceSetupError | WorkspaceRecords.StorageUnavailableError>;
    /** Asks the service for a save that begins after this. `hear` has the answer once it is over. */
    readonly saveNow: (name: string) => Effect.Effect<
      {
        readonly hear: Effect.Effect<SaveAnswer | undefined>;
        readonly forget: Effect.Effect<void>;
      },
      WorkspaceSetupError
    >;
    /**
     * How the restarts of the workspaces that run here go. With `isNew`, it first asks the service to restart those that an older
     * version started, each once it is quiet, and only tells of those that wait.
     */
    readonly restarts: (isNew: boolean) => Effect.Effect<ReadonlyArray<Asked>, WorkspaceSetupError | WorkspaceHost.WorkspaceHostError>;
    /** Takes back a restart that waits, of a workspace here with this start number. */
    readonly cancelRestart: (name: string, epoch: number | undefined) => Effect.Effect<Cancelled, WorkspaceSetupError>;
    /** Checks a provider's key and keeps it on this machine. */
    readonly addCloud: (
      cloud: string,
      key: string,
      region: string | null,
      /** What is rented with an earlier key is gone, or the owner ends it. */
      forget?: boolean,
    ) => Effect.Effect<void, WorkspaceSetupError | CloudError>;
    /** The only provider that was added here, unless one is named. */
    readonly cloudNamed: (cloud: string | null) => Effect.Effect<string, WorkspaceSetupError>;
    /** What agents may rent from each provider, and what they rented. */
    readonly budgets: Effect.Effect<
      ReadonlyArray<
        Budget & { readonly cloud: string; readonly market: Offers | null; readonly problem: string | null }
      >,
      WorkspaceSetupError | BudgetError
    >;
    /** Who has a budget where, and what is spent of it this month. Needs no key and no provider. */
    readonly mayRent: Effect.Effect<
      ReadonlyArray<Pick<Policy, "name" | "month"> & { readonly cloud: string; readonly spent: number }>,
      WorkspaceSetupError | BudgetError
    >;
    /**
     * Lets agents in these workspaces rent by themselves, each within these limits, wherever it runs.
     * Without limits, that ends, and so does what they rented. Null is every workspace.
     */
    readonly setBudget: (
      cloud: string,
      names: ReadonlyArray<string> | null,
      limits: Limits | null,
    ) => Effect.Effect<
      void,
      | WorkspaceSetupError
      | CloudError
      | BudgetError
      | Rentals.RentalFileError
      | WorkspaceHost.WorkspaceHostError
    >;
    /** The most, in millionths, that agents in these workspaces may spend per month at all providers together. Null ends that. */
    readonly setTotal: (
      names: ReadonlyArray<string> | null,
      month: number | null,
    ) => Effect.Effect<void, WorkspaceSetupError | BudgetError | WorkspaceHost.WorkspaceHostError>;
    /** The logins that agents may use, for all machines. */
    readonly secrets: Effect.Effect<Secrets, WorkspaceSetupError>;
    /** Which workspaces have these names now. */
    readonly whose: (names: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<{ readonly name: string; readonly workspace: string }>, WorkspaceSetupError | WorkspaceHost.WorkspaceHostError>;
    readonly totals: Effect.Effect<
      ReadonlyArray<Cap & { readonly spent: number }>,
      WorkspaceSetupError | BudgetError
    >;
    /** What a workspace here can use: the owner's machines that lend, and what each provider rents out. */
    readonly offers: Effect.Effect<
      ReadonlyArray<Pick<Offers, "currency" | "offers"> & { readonly cloud: string; readonly problem: string | null }>,
      WorkspaceSetupError
    >;
    /** Rents a machine for a workspace's heavy commands. If that fails, nothing stays rented. */
    readonly burst: (
      input: BurstInput,
    ) => Effect.Effect<
      Rental,
      | WorkspaceSetupError
      | CloudError
      | BudgetError
      | Rentals.RentalFileError
      | WorkspaceHost.WorkspaceHostError
    >;
    /** Ends a rental after the commands that run there. False if the service does not react. */
    readonly stopBurst: (
      rental: Rental,
    ) => Effect.Effect<
      boolean,
      WorkspaceSetupError | Rentals.RentalFileError | WorkspaceHost.WorkspaceHostError
    >;
    /**
     * Lets workspaces on the owner's other machines run commands here, in an empty container. Without
     * an address it uses the one on Tailscale. Gives the address.
     */
    readonly lend: (
      address: string | undefined,
    ) => Effect.Effect<string, WorkspaceSetupError>;
    /** Ends that, also during a command. False if the service did not delete everything yet. */
    readonly stopLending: Effect.Effect<
      boolean,
      WorkspaceSetupError | CloudError | WorkspaceContainers.ContainerError
    >;
    /** The owner's machines that lend, by name. Undefined if the storage does not say yet that this one does. */
    readonly lenders: Effect.Effect<ReadonlyArray<readonly [name: string, lender: Lender | undefined]>, WorkspaceSetupError>;
    /** How much room the storage of all workspaces takes, in bytes. */
    readonly storageSize: Effect.Effect<number, WorkspaceSetupError | WorkspaceRecords.StorageUnavailableError>;
    /** For commands on a machine that only the owner can reach. See src/relay.ts. */
    readonly relay: Effect.Effect<ReturnType<typeof makeRelay>, WorkspaceSetupError>;
    /** Machines this one rented that are not deleted yet. */
    readonly rentals: Effect.Effect<ReadonlyArray<Rental>>;
    /** Which old saves the owner wants to keep. */
    readonly policy: Effect.Effect<ReturnType<typeof makePolicy>, WorkspaceSetupError>;
    /** The command that runs this same program with this same home. */
    readonly command: string;
    /** What this machine needs before it can run workspaces. Empty if it can. */
    readonly lacks: Effect.Effect<ReadonlyArray<string>, WorkspaceSetupError>;
    /** The same for this workspace, which runs elsewhere: also room for it, and the storage. */
    readonly lacksFor: (name: string) => Effect.Effect<ReadonlyArray<string>, WorkspaceSetupError | WorkspaceHost.WorkspaceHostError>;
    /** Fails if this machine cannot have a new disk for its workspaces, or needs none. It changes nothing. */
    readonly planDisk: (size: number) => Effect.Effect<DiskPlan, WorkspaceSetupError>;
    /** After `setup`. If it fails, all is as it was. */
    readonly makeDisk: (plan: DiskPlan) => Effect.Effect<void, WorkspaceSetupError>;
    /** For `roamspace doctor`, also before `setup`. */
    readonly facts: Effect.Effect<Facts, WorkspaceSetupError>;
    /** Replaces this program by that version, if it is newer, and lets the new one do its `refresh`. The service then restarts. */
    readonly updateTo: (version: string) => Effect.Effect<void, UpdateError>;
    /** Tells all machines which version they have to get. */
    readonly askUpdate: (wanted: Wanted) => Effect.Effect<void, WorkspaceSetupError | WorkspaceRecords.StorageUnavailableError>;
    /** An update here that failed while nobody looked. */
    readonly failedUpdate: Effect.Effect<Failed | undefined>;
    readonly keepFailedUpdate: (failed: Failed) => Effect.Effect<void>;
    /** After an update: lets the service, and the storage if it is here, run what came with it. Workspaces go on. */
    readonly refresh: Effect.Effect<void, WorkspaceSetupError>;
    /** This program as one file that another machine can run, if it is one. */
    readonly executable: string | null;
    readonly saveKeyFile: string;
  }
>()("roamspace/WorkspaceMachine") {}

export interface SaveProgress {
  /** Runs in the last save that no running turn was part of. */
  savedRuns: number;
  /** When that was done, and not until when it has the work: a slow upload must not lead to one after another. */
  savedAt: number;
}

export const isSaveDue = (saved: SaveProgress, runs: WorkspaceHost.WorkspaceWork, now: number): boolean =>
  (runs.busy === 0 && runs.total !== saved.savedRuns) ||
  now - saved.savedAt >= (runs.busy > 0 || runs.awaited > 0 ? SAVE_AT_LEAST_EVERY_MS : SAVE_QUIET_EVERY_MS);

const quoteShell = (value: string) =>
  /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
// systemd expands % and $ in ExecStart.
const quoteUnit = (value: string) =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;

/** Without it no save can be opened. */
const makeSaveKey = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const parts = yield* Effect.all([random.uuidV4(), random.uuidV4()]);
  return parts.join("").replaceAll("-", "");
}).pipe(Effect.orDie);

const make = Effect.fn("WorkspaceMachine.make")(function* (options: { readonly home: string }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const context = yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | ProcessRunner.ProcessRunner
    | SecureRandom.SecureRandom
    | HttpClient.HttpClient
  >();
  const root = options.home;
  const files = {
    storage: path.join(root, "storage.json"),
    /** Only on the machine that keeps the storage of all. */
    ownStorage: path.join(root, "storage"),
    ownStorageKeys: path.join(root, "storage", "keys.json"),
    saveKey: path.join(root, "save.key"),
    login: path.join(root, "login.env"),
    machine: path.join(root, "machine.json"),
    peers: path.join(root, "machines.json"),
    workspaces: path.join(root, "workspaces"),
    images: path.join(root, "images.json"),
    clouds: path.join(root, "clouds.json"),
    rentals: path.join(root, "rentals"),
    asks: path.join(root, "asks"),
    relay: path.join(root, "relay"),
    lending: path.join(root, "lending.json"),
    /** Is it there? Then the settings in the storage from before 0.32.0 count for nothing: see `settingsOn`. */
    settled: path.join(root, "settings-encrypted"),
    /** A file for each copy that this machine makes. */
    copies: path.join(root, "copies"),
    /** The only one of 0.32.0 and before. */
    copy: path.join(root, "copy.json"),
    /** What was the storage before, and has to hear where it is now. */
    left: path.join(root, "left.json"),
    update: path.join(root, "update.json"),
    /** What it needs to send a message while the storage does not answer. */
    notify: path.join(root, "notify.json"),
  };
  const asks = makeAsks(files.asks);
  const saveAsks = makeSaveNow(files.workspaces);
  const restartAsks = makeRestarts(files.workspaces);
  const program = isSea()
    ? [process.execPath]
    : [process.execPath, path.resolve(process.argv[1] ?? "")];

  const executable = isSea() ? process.execPath : null;
  const command = ["env", `ROAMSPACE_HOME=${options.home}`, ...program].map(quoteShell).join(" ");

  const failed = (detail: string) => (cause: { readonly message: string }) =>
    new WorkspaceSetupError({ detail: `${detail} ${cause.message}`, cause });

  const load = Effect.fn("WorkspaceMachine.load")(function* <A, I>(
    file: string,
    schema: Schema.Codec<A, I>,
  ) {
    if (!(yield* fs.exists(file).pipe(Effect.mapError(failed(`Could not read ${file}.`)))))
      return undefined;
    return yield* fs
      .readFileString(file)
      .pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(schema))),
        Effect.mapError(failed(`Could not read ${file}.`)),
      );
  });
  /** A reader never sees half a file. */
  const storeText = (file: string, contents: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
      const next = `${file}.${process.pid}.next`;
      yield* fs.writeFileString(next, contents, { mode: 0o600 });
      yield* fs.rename(next, file);
    }).pipe(Effect.mapError(failed(`Could not write ${file}.`)));
  const store = <A, I>(file: string, schema: Schema.Codec<A, I>, value: A) =>
    Schema.encodeEffect(Schema.fromJsonString(schema))(value).pipe(
      Effect.mapError(failed(`Could not write ${file}.`)),
      Effect.flatMap((contents) => storeText(file, contents)),
    );

  const succeeds = (command: ReadonlyArray<string>) =>
    runner.run({ command: command[0]!, args: command.slice(1), timeout: "20 seconds" }).pipe(
      Effect.map(({ code }) => code === 0),
      Effect.orElseSucceed(() => false),
    );
  const detectEngine = Effect.gen(function* () {
    for (const engine of [["podman"], ["docker"], ["sudo", "-n", "docker"]] as const)
      if (yield* succeeds([...engine, "info"])) return engine;
    return yield* new WorkspaceSetupError({
      detail:
        "Neither Docker nor Podman works for this user. Install one, or give this user access to it, and try again.",
    });
  });

  /** The nearest folder that is there. */
  const there = (folder: string): string => (NodeFS.existsSync(folder) ? folder : there(path.dirname(folder)));
  const contents = Effect.map(
    Effect.suspend(() => Layer.build(WorkspaceContents.layer).pipe(Effect.provideContext(context), Effect.scoped)),
    Context.get(WorkspaceContents.WorkspaceContents),
  );
  /** Not every PATH has the folder of `mkfs.btrfs`. */
  const PATH = `${process.env.PATH ?? ""}:/usr/sbin:/sbin`;
  const has = (program: string) => PATH.split(":").some((folder) => folder !== "" && NodeFS.existsSync(path.join(folder, program)));

  const sessionNow = Effect.gen(function* () {
    if (!(yield* succeeds(["systemctl", "--user", "show-environment"])))
      return { session: NodeFS.existsSync("/run/systemd/system") ? "none" : "no systemd", lingers: false, canLinger: false } as const;
    const lingers = yield* runner.run({ command: "loginctl", args: ["show-user", String(process.getuid?.()), "-P", "Linger"] }).pipe(
      Effect.map(({ stdout }) => stdout.trim() === "yes"),
      Effect.orElseSucceed(() => false),
    );
    // What `loginctl enable-linger` asks for. This only looks.
    const canLinger = lingers || process.getuid?.() === 0 || (yield* succeeds(["pkcheck", "--action-id", "org.freedesktop.login1.set-self-linger", "--process", String(process.pid)]));
    return { session: "works", lingers, canLinger } as const;
  });
  const mustHaveSession = Effect.gen(function* () {
    const now = yield* sessionNow;
    const lingers = now.lingers || (now.session === "works" && (yield* succeeds(["loginctl", "enable-linger", "--no-ask-password"])));
    const { state, about, detail } = judgeSession({ ...now, lingers });
    if (state !== "ok") return yield* new WorkspaceSetupError({ detail: `There is a problem here: ${about}. ${detail} Then try again.` });
  });

  /** Without an engine, that of a machine where `setup` did not run yet. */
  const needsWith = Effect.fn("WorkspaceMachine.needsWith")(function* (given?: ReadonlyArray<string>) {
    const engine = given ?? (yield* Effect.orElseSucceed(detectEngine, () => ["podman"] as const));
    const isDocker = engine.at(-1) === "docker";
    const [command, ...prefix] = engine;
    const FORMAT = "{{.Host.OCIRuntime.Name}}{{with .Host.IDMappings}}{{range .UIDMap}} {{.Size}}{{end}} /{{range .GIDMap}} {{.Size}}{{end}}{{end}} v{{.Version.Version}}";
    const said = yield* runner.run({ command: command!, args: [...prefix, "info", ...(isDocker ? [] : ["--format", FORMAT])], timeout: "20 seconds" }).pipe(
      Effect.map(({ code, stdout }) => (code === 0 ? stdout.trim() : undefined)),
      Effect.orElseSucceed(() => undefined),
    );
    const [, runtime = "", users, groups, version = ""] = (isDocker ? null : /^(\S+)(?:((?: \d+)*) \/((?: \d+)*))?(?: v(\d+\.\d+\.\d+)\S*)?$/u.exec(said ?? "")) ?? [];
    const isRoot = process.getuid?.() === 0;
    const total = (sizes: string) => sizes.split(" ").reduce((sum, size) => sum + Number(size), 0);
    const hasTools = has("mkfs.btrfs");
    const parent = there(files.workspaces);
    const isMissing = !WorkspaceContents.isOnBtrfs(parent) && isInFstab(textIn("/etc/fstab"), files.workspaces);
    return {
      engine: isDocker ? "Docker" : "Podman",
      isInstalled: has(engine.at(-1)!),
      answers: said !== undefined,
      isRoot,
      runtime,
      version,
      hasIds: isRoot || users === undefined || groups === undefined || [users, groups].every((one) => total(one) >= 65_536),
      freeId: freeIdIn(`${textIn("/etc/subuid")}\n${textIn("/etc/subgid")}`),
      ...(yield* sessionNow),
      hasTools,
      noDisk: isMissing
        ? `The disk of the workspaces is in /etc/fstab, but it is not mounted. Run \`sudo mount '${files.workspaces}'\`.`
        : !hasTools && WorkspaceContents.isOnBtrfs(parent)
          ? null // Nobody can tell yet.
          : // In the words of a start, which looks at the same.
            yield* Effect.match(Effect.flatMap(contents, (one) => one.canCreate(parent)), { onSuccess: () => null, onFailure: ({ message }) => message }),
    } satisfies Needs;
  });

  const planDisk = Effect.fn("WorkspaceMachine.planDisk")(function* (size: number) {
    const directory = files.workspaces;
    const [file, old] = [`${directory}.btrfs`, `${directory}.old`];
    const refuse = (detail: string) => new WorkspaceSetupError({ detail: `No disk is made, and nothing changed. ${detail}` });
    const parent = there(directory);
    // With the engine that `setup` chooses.
    const needs = yield* needsWith();
    if (WorkspaceContents.isOnBtrfs(parent))
      return yield* refuse(`${directory} is on a disk with btrfs already. Leave out --disk.${needs.noDisk === null ? "" : ` ${needs.noDisk}`}`);
    if (isInFstab(textIn("/etc/fstab"), directory)) return yield* refuse(needs.noDisk!);
    for (const one of [file, old])
      if (NodeFS.existsSync(one)) return yield* refuse(`${one} is there already, and can have work in it. Look what it is. If you do not need it, delete it or give it another name.`);
    const missing = failsIn([...judgeBase(needs), ...judgeWorkspaces({ ...needs, noDisk: null })]);
    if (missing.length > 0) return yield* refuse(`First:\n${missing.map((one) => `  - ${one}`).join("\n")}`);
    const entries = NodeFS.existsSync(directory) ? NodeFS.readdirSync(directory) : [];
    const names = entries.filter((name) => NodeFS.existsSync(path.join(directory, name, "lease.json")));
    const running = names.filter((name) => JSON.parse(textIn(path.join(directory, name, "lease.json"))).phase === "running");
    if (running.length > 0) return yield* refuse(`First save and release what is here: ${running.map((name) => `\`roamspace release ${name}\``).join(", ")}. Start them again after this.`);
    const large = tooLarge(size, yield* Effect.mapError(Effect.flatMap(contents, (one) => one.disk(parent)), failed("Could not look how much room there is.")));
    if (large !== undefined) return yield* refuse(large);
    return planOf({ directory, file, old: entries.length === 0 ? null : old, names, size, user: `${process.getuid?.()}:${process.getgid?.()}` });
  });
  const makeDisk = Effect.fn("WorkspaceMachine.makeDisk")(function* ({ commands, undo }: DiskPlan) {
    // `sudo` can ask for a password, for as long as the owner needs.
    const show = (script: string) =>
      runner.show({ command: "sh", args: ["-ec", script], env: { ...(process.env as Record<string, string>), PATH }, stdin: { caller: true }, timeout: "1 hour" }).pipe(Effect.orElseSucceed(() => 1));
    const isRunning = yield* succeeds(["systemctl", "--user", "is-active", SERVICE]);
    if (isRunning) yield* succeeds(["systemctl", "--user", "stop", SERVICE]);
    yield* Effect.gen(function* () {
      if ((yield* show(commands.join("\n"))) === 0) return;
      const isBack = (yield* show(undo)) === 0;
      return yield* new WorkspaceSetupError({
        detail: `The disk is not made. The lines above say why. ${isBack ? "Nothing of it is left. Solve that, and run this again." : `Something of it is left: look at ${files.workspaces}*.`}`,
      });
    }).pipe(Effect.ensuring(isRunning ? succeeds(["systemctl", "--user", "start", SERVICE]) : Effect.void));
  });

  const services = (machine: typeof Machine.Type, storage: WorkspaceRecords.WorkspaceStorage) => {
    const user = [process.getuid?.() ?? 1000, process.getgid?.() ?? 1000].join(":");
    const containers = WorkspaceContainers.layer({
      engine: machine.engine,
      dns: machine.dns,
      loginFile: files.login,
      asks,
      buildDir: path.join(root, "image"),
      helperDir: path.join(root, "docker"),
      programsDir: path.join(root, "programs"),
      user,
    });
    const ports = Layer.mergeAll(
      WorkspaceRecords.layer(storage),
      containers,
      WorkspaceContents.layer,
      WorkspaceSaves.layer({
        storage,
        primary: (name) => Effect.flatMap(recordsAt(storage), (records) => primaryNamed(records, storage, name)),
        keyFile: files.saveKey,
        rented: machine.rented === true,
        imagesFile: files.images,
        cacheDir: path.join(root, "cache"),
        binary: path.join(root, `restic-${WorkspaceSaves.RESTIC_VERSION}`),
      }).pipe(Layer.provide(containers)),
    );
    return WorkspaceHost.layer({ directory: files.workspaces, machine: machine.name, keyFile: files.saveKey }).pipe(
      Layer.provideMerge(ports),
    );
  };

  const configured = Effect.gen(function* () {
    const [machine, storage] = [
      yield* load(files.machine, Machine),
      yield* load(files.storage, WorkspaceRecords.WorkspaceStorage),
    ];
    if (machine === undefined || storage === undefined)
      return yield* new WorkspaceSetupError({
        detail:
          "Workspaces are not set up on this machine. Run `roamspace setup` here, or `roamspace machine add` on a machine that has them.",
      });
    return { machine, storage };
  });
  const built = Effect.gen(function* () {
    const { machine, storage } = yield* configured;
    return yield* Layer.build(services(machine, storage)).pipe(
      Effect.provideContext(context),
      Effect.scoped,
    );
  });
  const host = Effect.map(built, Context.get(WorkspaceHost.WorkspaceHost));

  const prepareImage = (image: string) =>
    Effect.flatMap(Effect.all([host, configured]), ([workspaces, { machine }]) =>
      // A rented one only runs commands.
      machine.rented === true ? workspaces.fetch(image) : workspaces.prepare(image),
    );

  /** Anthropic does not allow others to pass on the sign-in of a Claude subscription. One in a workspace stays in that. */
  const refuseSubscription = (login: string) =>
    /^\s*CLAUDE_CODE_OAUTH_TOKEN\s*=\s*\S|=\s*["']?sk-ant-oat/mu.test(login)
      ? new WorkspaceSetupError({
          detail: `The agents' sign-in file has the token of a Claude subscription. It would go to every workspace, and to machines that you add. Give \`roamspace setup --login\` a file with an API key, or an empty one, and sign in to Claude inside the workspace.`,
        })
      : Effect.void;

  const isLocal = ({ endpoint }: WorkspaceRecords.WorkspaceStorage) => endpoint.startsWith("http://127.0.0.1:");
  /** For all machines. A copy in a folder has the same bucket as the storage, so `idOf` does not tell them apart. */
  const whereIs = (storage: WorkspaceRecords.WorkspaceStorage) => at({ ...storage, endpoint: storage.address ?? storage.endpoint });
  const at = ({ endpoint, bucket, prefix }: WorkspaceRecords.WorkspaceStorage) => [endpoint, bucket, prefix].join("/");
  const setup: WorkspaceMachine["Service"]["setup"] = Effect.fn("WorkspaceMachine.setup")(
    function* (invite) {
      yield* refuseSubscription(
        invite.login ?? (yield* Effect.orElseSucceed(fs.readFileString(files.login), () => "")),
      );
      const existing = yield* load(files.storage, WorkspaceRecords.WorkspaceStorage);
      const { folder } = invite;
      /** This machine kept the storage until now, also if the disk is gone. */
      const wasHere = existing?.own === true && isLocal(existing);
      // A folder that was the storage once counts only if someone names it.
      const kept =
        folder !== undefined
          ? yield* load(path.join(folder, "keys.json"), OwnStorage)
          : existing === undefined || wasHere
            ? yield* load(files.ownStorageKeys, OwnStorage)
            : undefined;
      if (folder !== undefined && kept === undefined)
        return yield* new WorkspaceSetupError({ detail: `There is no storage in ${folder}, and nothing changed. Is its disk connected? It is the folder that you gave \`roamspace storage add\`, and it has a file keys.json.` });
      const named = invite.storage ?? (kept === undefined ? undefined : storageOf(kept));
      const enrolled = yield* load(files.machine, Machine);
      // A rented one is new, and roamspace prepares it.
      if (enrolled === undefined && invite.rented !== true) {
        const missing = failsIn(judgeBase(yield* needsWith()));
        if (missing.length > 0)
          return yield* new WorkspaceSetupError({ detail: `This machine is not ready yet, and nothing changed. First:\n${missing.map((one) => `  - ${one}`).join("\n")}\nThen try again.` });
      }
      // Another engine cannot see the containers this one runs.
      if (enrolled !== undefined && !(yield* succeeds([...enrolled.engine, "info"])))
        return yield* new WorkspaceSetupError({
          detail: `This machine runs its workspaces with \`${enrolled.engine.join(" ")}\`, which does not work now. Fix that first.`,
        });
      // Workspaces need Podman since 0.18.0. But while one still runs with Docker, a second copy of it could start with that.
      const mayChange =
        enrolled !== undefined &&
        enrolled.engine.at(-1) === "docker" &&
        (yield* succeeds(["podman", "info"])) &&
        (yield* succeeds(["sh", "-c", 'none=$("$@") && [ -z "$none" ]', "sh", ...enrolled.engine, "ps", "-aq", "--filter", "label=roamspace"]));
      const machine = {
        name: NodeOS.hostname(),
        engine: enrolled === undefined || mayChange ? yield* detectEngine : enrolled.engine,
        dns: invite.dns.length === 0 ? (enrolled?.dns ?? []) : invite.dns,
        ...(invite.rented === true ? { rented: true } : {}),
      };
      // The save tool takes a lock from a machine with its own name for a dead one.
      if (invite.taken.includes(machine.name))
        return yield* new WorkspaceSetupError({
          detail: `Another of your machines is also named ${machine.name}. Give this one its own hostname, then try again.`,
        });
      const port = Effect.tryPromise({
        try: () => freePort({ first: kept?.port }),
        catch: (cause) => failed("Could not start the storage.")(cause as Error),
      });
      const isHere = kept !== undefined && existing?.endpoint === storageOf(kept).endpoint;
      // One that this machine gave to others can come back to it, with its own address.
      const isBack = isHere && invite.storage?.own === true && invite.storage.endpoint === existing.address;
      const own =
        (invite.storage !== null && !isBack) || (kept === undefined && existing !== undefined)
          ? undefined
          : kept === undefined
            ? makeOwnStorage(yield* port)
            : folder !== undefined && wasHere
              ? // In the place of the one before, so that the other machines notice nothing.
                { bucket: existing.bucket, port: Number(new URL(existing.endpoint).port), accessKeyId: existing.accessKeyId, secretAccessKey: existing.secretAccessKey }
              : isHere
                ? kept
                : // A copy from the machine that kept it before. Its port can be in use here.
                  { ...kept, port: yield* port };
      if (own !== undefined && kept === undefined && invite.saveKey !== null)
        return yield* new WorkspaceSetupError({
          detail: `That key opens saves that exist, and this machine has none. If they are in an S3 bucket, add --storage. If you have a copy of the storage folder, first put it in ${files.ownStorage}.`,
        });
      const data = path.join(files.ownStorage, "data");
      if (own !== undefined && kept !== undefined && !(yield* Effect.orElseSucceed(fs.exists(path.join(folder ?? files.ownStorage, "data", kept.bucket)), () => false)))
        return yield* new WorkspaceSetupError({
          detail: `${path.join(folder ?? files.ownStorage, "data")} is not complete, so the saves are not there. Copy the whole storage folder again.`,
        });
      /** Such as with a new key. */
      const isSame = folder === undefined && existing !== undefined && (named === undefined || isBack || at(existing) === at(named));
      const called = invite.named ?? invite.storage?.name ?? (isSame ? existing.name : undefined);
      const storage: WorkspaceRecords.WorkspaceStorage = {
        ...(own === undefined
          ? (invite.storage ?? existing!)
          : { ...storageOf(own), ...(wasHere && existing.address !== undefined ? { address: existing.address } : {}) }),
        ...(called === undefined ? {} : { name: called }),
      };
      yield* fs
        .makeDirectory(files.workspaces, { recursive: true, mode: 0o700 })
        .pipe(Effect.mapError(failed(`Could not create ${root}.`)));
      const storedKey = yield* fs
        .readFileString(files.saveKey)
        .pipe(
          // Any other trouble must not put a new key in its place: only this one opens the saves.
          Effect.catch((error) =>
            error.reason._tag === "NotFound" ? Effect.succeed(undefined) : Effect.fail(error),
          ),
          Effect.mapError(failed(`Could not read ${files.saveKey}, which opens your saves.`)),
        );
      if (storedKey !== undefined && invite.saveKey !== null && storedKey !== invite.saveKey)
        return yield* new WorkspaceSetupError({
          detail: `${files.saveKey} holds another save key. Did setup never finish on this machine? Then remove that file, and try again.`,
        });
      // Only on a machine that never had these saves. A new key could not open them, and would be in the way of the right one.
      if (storedKey === undefined && invite.saveKey === null && own !== undefined && kept !== undefined)
        return yield* new WorkspaceSetupError({
          detail: `The saves in ${folder ?? files.ownStorage} only open with their own save key. Put it in a file, and try again with \`--save-key <file>\`.`,
        });
      const isNew = invite.rented !== true && named !== undefined && !isSame;
      const places = isNew ? yield* placesAt(named, invite.storage === null ? (folder ?? files.ownStorage) : undefined) : undefined;
      if (existing !== undefined && named !== undefined && isNew) {
        // Local copies would lose the record they are fenced by.
        if (idOf(existing) !== idOf(named) && places?.from.includes(idOf(existing)) !== true)
          return yield* new WorkspaceSetupError({
            detail: `This machine already keeps its workspaces in ${at(existing)}, and that is not a copy of it. Nothing changed. To take them there, first make a copy there with \`roamspace storage add <name>\`, and then run: roamspace storage primary <name>`,
          });
        // Or some machines would use the one, and others the other.
        if (places?.copy) {
          if (!(yield* isGone(existing)))
            return yield* new WorkspaceSetupError({
              detail: "The storage of your workspaces still works, so this copy cannot take its place. Nothing changed. To use it from now on, without losing anything: roamspace storage primary <name>",
            });
        }
      }
      if (places?.copy?.until === null)
        return yield* new WorkspaceSetupError({ detail: "This copy was never complete, so it cannot be the storage. Nothing changed." });
      const saveKey =
        storedKey ?? invite.saveKey ?? (yield* makeSaveKey.pipe(Effect.provideContext(context)));
      // It was the storage once, and can be a copy of the new one by now.
      const next = places?.copy && invite.storage !== null ? yield* Effect.orElseSucceed(Effect.flatMap(recordsAt(invite.storage), (old) => movedTo(old, saveKey)), () => undefined) : undefined;
      if (next !== undefined && !(yield* isGone(next)))
        return yield* new WorkspaceSetupError({ detail: `Your storage is at ${placeOf({ storage: next })} now, and this is a copy of it. Nothing changed. Use that one, or run \`roamspace machine add\` for this machine on one that has it.` });
      if (storedKey === undefined) yield* storeText(files.saveKey, saveKey);
      const ports = yield* Layer.build(services(machine, storage)).pipe(
        Effect.provideContext(context),
        Effect.scoped,
      );
      const before = existing === undefined ? undefined : (yield* main).name;
      const old = own !== undefined && folder !== undefined ? yield* takeFolder(folder, kept!.bucket, own.bucket) : null;
      // It is a copy from now on, unless it was lost. At once, because whoever goes on after a stop does not know of it anymore.
      if (old !== null && places?.copy === null)
        yield* keepCopy(before!, { to: { folder: old }, state: stateOfOld(machine.name, { folder: old }, yield* Clock.currentTimeMillis) });
      if (own !== undefined) {
        // With the keys, it counts as one that has saves.
        yield* fs
          .makeDirectory(path.join(data, own.bucket), { recursive: true, mode: 0o700 })
          .pipe(Effect.mapError(failed(`Could not create ${data}.`)));
        yield* store(files.ownStorageKeys, OwnStorage, own);
        yield* runStorage(own, Context.get(ports, WorkspaceContainers.WorkspaceContainers));
      }
      const records = Context.get(ports, WorkspaceRecords.WorkspaceRecords);
      // A rented machine cannot write to the bucket.
      if (invite.rented !== true) yield* records.verify;
      yield* Context.get(ports, WorkspaceSaves.WorkspaceSaves).prepare.pipe(
        // A wrong one must not be in the way of the right one. The owner still has it.
        Effect.tapError(() =>
          storedKey === undefined && invite.saveKey !== null ? Effect.ignore(fs.remove(files.saveKey)) : Effect.void,
        ),
      );
      // From now on, nobody may write over it.
      if (places?.copy) yield* takeIntoUse(records.files, places, false, called);
      // Only with a new save key: whoever has one already has a setup, which goes on as it was.
      if (existing === undefined && invite.saveKey === null)
        yield* Effect.andThen(storeText(files.settled, ""), makePolicy(settingsFor(records)).begin).pipe(
          Effect.mapError((cause) => new WorkspaceSetupError({ detail: cause.message, cause })),
        );
      const copies = Object.entries(yield* ownCopies);
      const isNow = ({ to }: Copy) =>
        "storage" in to ? at(to.storage) === at(storage) : own !== undefined && NodeFS.existsSync(to.folder) && NodeFS.realpathSync(to.folder) === NodeFS.realpathSync(files.ownStorage);
      const wasCopy = copies.some(([, copy]) => isNow(copy));
      // Before this machine forgets that one. Others can still use it, and it must never decide again who runs what.
      if (isNew && existing !== undefined && (wasHere ? own === undefined : wasCopy))
        yield* store(files.left, Left, { ...(yield* load(files.left, Left)), [before!]: { storage: existing, at: yield* Clock.currentTimeMillis } });
      if (existing !== undefined) yield* takePrimariesAlong(records, ownKey, existing, storage);
      yield* store(files.storage, WorkspaceRecords.WorkspaceStorage, storage);
      if (invite.images !== undefined)
        yield* store(files.images, WorkspaceSaves.ImagesAccess, invite.images);
      if (invite.settled === true) yield* storeText(files.settled, "");
      if (invite.login !== null) yield* storeText(files.login, invite.login);
      else if (!(yield* fs.exists(files.login).pipe(Effect.orElseSucceed(() => false))))
        yield* storeText(files.login, "");
      yield* store(files.machine, Machine, machine);
      for (const [name, copy] of copies)
        yield* Effect.ignore(isNow(copy) ? Effect.andThen(copiesOn(records).remove(name), fs.remove(copyFile(name))) : copiesOn(records).set(name, copy.state));
      // A running service keeps the settings it started with. This ends what runs in the service itself, so it is the last thing.
      if (
        (yield* succeeds(["systemctl", "--user", "is-active", SERVICE])) &&
        !(yield* succeeds(["systemctl", "--user", "restart", SERVICE]))
      )
        return yield* new WorkspaceSetupError({
          detail: `The settings are saved, but the running service still uses the old ones. Run \`systemctl --user restart ${SERVICE}\`.`,
        });
      return {
        ...{ name: machine.name, saveKey, first: existing === undefined },
        ...{ keeps: own === undefined ? null : files.ownStorage, wasCopy, old },
      };
    },
  );

  const recordsAt = (storage: WorkspaceRecords.WorkspaceStorage) =>
    Layer.build(WorkspaceRecords.layer(storage)).pipe(Effect.provideContext(context), Effect.scoped, Effect.map(Context.get(WorkspaceRecords.WorkspaceRecords)));
  /** One that was deleted or emptied answers too, but has no workspaces anymore. */
  const isGone = (storage: WorkspaceRecords.WorkspaceStorage) =>
    Effect.flatMap(recordsAt(storage), (old) => Effect.flatMap(isMoved(old), (moved) => (moved ? Effect.succeed(true) : Effect.map(old.names, ({ length }) => length === 0)))).pipe(
      Effect.orElseSucceed(() => true),
    );
  /** What a storage says about where it came from. One in a folder here does not run yet, but its server keeps each file as it is. */
  const placesAt = Effect.fn("WorkspaceMachine.placesAt")(function* (storage: WorkspaceRecords.WorkspaceStorage, folder: string | undefined) {
    if (folder === undefined) return yield* Effect.mapError(readPlaces((yield* recordsAt(storage)).files), (cause) =>
        new WorkspaceSetupError({ detail: cause._tag === "CopyError" ? cause.detail : `${placeOf({ storage })} does not work (${cause.detail}). Nothing changed.`, cause }));
    const file = path.join(folder, "data", storage.bucket, storage.prefix, PLACES);
    if (!(yield* Effect.orElseSucceed(fs.exists(file), () => false))) return undefined;
    return yield* Effect.mapError(Effect.flatMap(fs.readFileString(file), decodePlaces), failed(`Could not read ${file}.`));
  });
  const stopStorage = Effect.gen(function* () {
    yield* succeeds(["systemctl", "--user", "disable", "--now", STORAGE_SERVICE]);
    if (yield* succeeds(["systemctl", "--user", "is-active", STORAGE_SERVICE]))
      return yield* new WorkspaceSetupError({
        detail: `The old storage on this machine does not stop. Run \`systemctl --user stop ${STORAGE_SERVICE}\`, and try again.`,
      });
  });
  /** From now on, the storage here is the one in this folder, which stays where it is. Gives where the one before is now. */
  const takeFolder = Effect.fn("WorkspaceMachine.takeFolder")(function* (folder: string, from: string, bucket: string) {
    const here = NodeFS.lstatSync(files.ownStorage, { throwIfNoEntry: false });
    const real = (one: string) => (NodeFS.existsSync(one) ? NodeFS.realpathSync(one) : undefined);
    let old: string | null = null;
    yield* Effect.gen(function* () {
      if (here !== undefined && real(files.ownStorage) !== real(folder)) {
        yield* stopStorage;
        old = here.isSymbolicLink() ? path.resolve(root, NodeFS.readlinkSync(files.ownStorage)) : `${files.ownStorage}-until-${yield* Clock.currentTimeMillis}`;
        yield* here.isSymbolicLink() ? fs.remove(files.ownStorage) : fs.rename(files.ownStorage, old);
        for (const [name, copy] of Object.entries(yield* ownCopies)) if ("folder" in copy.to && copy.to.folder === files.ownStorage) yield* keepCopy(name, { ...copy, to: { folder: old }, state: { ...copy.state, place: old } });
      }
      if (real(files.ownStorage) !== real(folder)) yield* Effect.andThen(fs.makeDirectory(root, { recursive: true, mode: 0o700 }), fs.symlink(real(folder)!, files.ownStorage));
      const data = path.join(files.ownStorage, "data");
      if (from !== bucket && !NodeFS.existsSync(path.join(data, bucket))) yield* fs.rename(path.join(data, from), path.join(data, bucket));
    }).pipe(Effect.mapError((cause) => (cause._tag === "WorkspaceSetupError" ? cause : failed(`Could not use ${folder} as the storage.`)(cause))));
    return old;
  });

  const ownKey = fs.readFileString(files.saveKey).pipe(
    Effect.mapError((cause) => new WorkspaceRecords.StorageUnavailableError({ detail: `this machine cannot read ${files.saveKey}`, rejected: false, cause })),
  );
  const isSettled = Effect.sync(() => NodeFS.existsSync(files.settled));
  const settingsFor = (records: SharedRecords) => settingsOn(records, ownKey, isSettled);
  /** Nothing of this was in the storage before it was encrypted. */
  const copiesOn = (records: SharedRecords) => makeCopies(settingsOn(records, ownKey, Effect.succeed(true)));
  const copiesOf = (ports: Effect.Success<typeof built>) => copiesOn(Context.get(ports, WorkspaceRecords.WorkspaceRecords));
  const primariesOf = (ports: Effect.Success<typeof built>) => Effect.map(configured, ({ storage }) => makePrimaries(Context.get(ports, WorkspaceRecords.WorkspaceRecords), ownKey, storage));
  const primaryNamed = Effect.fnUntraced(function* (records: SharedRecords, main: WorkspaceRecords.WorkspaceStorage, name: string) {
    const all = yield* makePrimaries(records, ownKey, main).read;
    if (!Object.hasOwn(all, name)) return yield* new CopyError({ detail: `Your storage does not have the key of ${name}. Give it again: roamspace storage add ${name} --storage <file>` });
    return all[name]!;
  });
  const settingsOf = (ports: Effect.Success<typeof built>) => settingsFor(Context.get(ports, WorkspaceRecords.WorkspaceRecords));
  /** Takes over all settings from before 0.32.0, once. */
  const settle = Effect.gen(function* () {
    if (yield* isSettled) return;
    const settings = settingsOf(yield* built);
    for (const key of ["keep", "notify", "budgets/total", ...Object.keys(CLOUDS).map((cloud) => `budgets/${cloud}`)]) yield* settings.readShared(key);
    yield* storeText(files.settled, "");
  });

  const peers = Effect.map(load(files.peers, Peers), (stored) => stored ?? {});
  const invite = Effect.fn("WorkspaceMachine.invite")(function* (
    target: string,
    withLogin: boolean,
  ) {
    const { machine } = yield* configured;
    const { address, ...storage } = yield* shareStorage;
    const read = (file: string) =>
      fs.readFileString(file).pipe(Effect.mapError(failed(`Could not read ${file}.`)));
    const made = {
      storage: address === undefined ? storage : { ...storage, endpoint: address },
      saveKey: yield* read(files.saveKey),
      login: withLogin ? yield* Effect.tap(read(files.login), refuseSubscription) : null,
      dns: machine.dns,
      settled: true,
      taken: [
        machine.name,
        ...Object.entries(yield* peers).flatMap(([name, peer]) =>
          peer.target === target ? [] : [name],
        ),
      ],
    };
    // So that the other machine need not believe what is not encrypted.
    yield* Effect.mapError(settle, failed("Could not read the settings in your storage."));
    return made;
  });

  const addPeer = Effect.fn("WorkspaceMachine.addPeer")(function* (
    name: string,
    peer: WorkspacePeer,
  ) {
    yield* store(files.peers, Peers, { ...(yield* peers), [name]: peer });
  });

  const keeper = Effect.gen(function* () {
    const { machine, storage } = yield* configured;
    return storage.own !== true ? null : isLocal(storage) ? machine.name : new URL(storage.endpoint).hostname.split(".")[0]!;
  });
  const known = Effect.gen(function* () {
    const { machine, storage } = yield* configured;
    const ports = yield* built;
    // If the storage does not answer, `missing` says so.
    const [added, { workspaces, missing }, lending] = [
      yield* peers,
      yield* Context.get(ports, WorkspaceHost.WorkspaceHost).all,
      yield* lenders,
    ];
    const active = workspaces.flatMap(({ name, record }) => (record?.state === "active" ? [{ name, on: record.machine }] : []));
    const names = new Set([machine.name, ...Object.keys(added), ...lending.map(([name]) => name), ...active.map(({ on }) => on)]);
    const keeps = yield* keeper;
    // An address has no capitals, and the name of a machine can.
    if (keeps !== null && ![...names].some((name) => name.toLowerCase() === keeps.toLowerCase())) names.add(keeps);
    const earlier = new Set(workspaces.flatMap(({ record }) => (record != null && !names.has(record.machine) ? [record.machine] : [])));
    return {
      earlier: [...earlier],
      here: machine.name,
      keeper: keeps,
      accessKeyId: storage.accessKeyId,
      machines: [...names].map((name) => ({
        name,
        peer: name === machine.name ? undefined : added[name],
        lender: lending.find(([one]) => one === name)?.[1],
        has: active.filter(({ on }) => on === name).map((one) => one.name),
      })),
      missing,
    };
  });
  const said = Effect.flatMap(built, (ports) => makeMachines(Context.get(ports, WorkspaceRecords.WorkspaceRecords)).read);
  const replaceKey = Effect.fn("WorkspaceMachine.replaceKey")(function* (
    storage: WorkspaceRecords.WorkspaceStorage | null,
  ) {
    const own = yield* keptHere;
    if (own !== undefined) yield* store(files.ownStorageKeys, OwnStorage, withNewKey(own));
    yield* setup({ storage: own === undefined ? storage : null, saveKey: null, login: null, dns: [], taken: [] });
  });
  const forgetMachine = Effect.fn("WorkspaceMachine.forgetMachine")(function* (name: string) {
    const { [name]: gone, ...others } = yield* peers;
    if (gone !== undefined) yield* store(files.peers, Peers, others);
    const ports = yield* built;
    yield* poolOf(ports).change(name, () => undefined);
    yield* Effect.ignore(copiesOf(ports).forget(name));
    yield* Effect.ignore(makeMachines(Context.get(ports, WorkspaceRecords.WorkspaceRecords)).set(name, undefined));
    yield* Effect.ignore(makeNotify(settingsOf(ports)).forget(name));
  });

  /** Installs a user service, starts it, and restarts it if its text changed. */
  const keepRunning = Effect.fn("WorkspaceMachine.keepRunning")(function* (service: {
    readonly name: string;
    readonly lines: ReadonlyArray<string>;
    /** In the text of ours. Without it, the service is of another folder. */
    readonly mark: string;
    /** Something that it reads when it starts is new. */
    readonly isChanged?: boolean;
  }) {
    const { name } = service;
    yield* mustHaveSession;
    const unit = path.join(NodeOS.homedir(), ".config/systemd/user", name);
    const text = [...service.lines, "", "[Install]", "WantedBy=default.target", ""].join("\n");
    const current = yield* fs.readFileString(unit).pipe(Effect.orElseSucceed(() => ""));
    if (current !== text || service.isChanged === true) {
      if (current !== "" && !current.includes(service.mark))
        return yield* new WorkspaceSetupError({
          detail: `${unit} is of a roamspace with another folder, and each user can have one. Use that folder, or do this as another user.`,
        });
      yield* storeText(unit, text);
      if (
        !(yield* succeeds(["systemctl", "--user", "daemon-reload"])) ||
        !(yield* succeeds(["systemctl", "--user", "restart", name]))
      ) {
        // The next try then does this again.
        yield* Effect.ignore(fs.remove(unit));
        return yield* new WorkspaceSetupError({
          detail: `${name} did not start. See \`journalctl --user -u ${name}\`, and try again.`,
        });
      }
    }
    if (!(yield* succeeds(["systemctl", "--user", "enable", "--now", name])))
      return yield* new WorkspaceSetupError({
        detail: `${name} did not start. See \`systemctl --user status ${name}\`.`,
      });
  });

  /** Installs the storage's server and keeps it running. A newer roamspace can bring a newer one. */
  const runStorage = Effect.fn("WorkspaceMachine.runStorage")(function* (
    own: OwnStorage,
    containers: WorkspaceContainers.WorkspaceContainers["Service"],
  ) {
    const binary = path.join(files.ownStorage, `versitygw-${SERVER_VERSION}`);
    const data = path.join(files.ownStorage, "data");
    const settings = path.join(files.ownStorage, "server.env");
    yield* installTool(fs, containers, { name: "the storage server", image: SERVER_IMAGE, source: SERVER_PATH, binary }).pipe(
      Effect.mapError(failed("Could not get the storage server.")),
    );
    const before = yield* fs.readFileString(settings).pipe(Effect.orElseSucceed(() => ""));
    yield* storeText(settings, serverSettings(own));
    yield* keepRunning({
      isChanged: before !== serverSettings(own),
      name: STORAGE_SERVICE,
      mark: quoteUnit(data),
      lines: [
        "[Unit]",
        "Description=roamspace: keeps the storage of all your workspaces",
        "",
        "[Service]",
        // systemd takes quotes here for a part of the name.
        `EnvironmentFile=${settings.replaceAll("%", "%%")}`,
        `ExecStart=${[binary, ...serverArgs(own, data)].map(quoteUnit).join(" ")}`,
        "UMask=0077",
        "Restart=always",
        "RestartSec=2",
      ],
    });
    yield* answersAt(
      storageOf(own).endpoint,
      () => new WorkspaceSetupError({ detail: `The storage on this machine does not answer. See \`journalctl --user -u ${STORAGE_SERVICE}\`.` }),
    );
  });
  /** It needs a moment to start. Without a key it refuses, which is an answer too. */
  const answersAt = <E>(endpoint: string, silent: () => E) =>
    HttpClient.get(endpoint).pipe(
      Effect.timeout("5 seconds"),
      Effect.retry({ schedule: Schedule.spaced("500 millis").pipe(Schedule.upTo({ duration: "5 minutes" })) }),
      Effect.provideContext(context),
      Effect.mapError(silent),
    );

  /** Its keys, if this machine keeps the storage. A copied folder only counts after `setup`. */
  const keptHere = Effect.gen(function* () {
    const { storage } = yield* configured;
    const own = yield* load(files.ownStorageKeys, OwnStorage);
    return own !== undefined && storage.endpoint === storageOf(own).endpoint ? own : undefined;
  });

  const ensureStorage = Effect.gen(function* () {
    const own = yield* keptHere;
    if (own !== undefined)
      yield* runStorage(own, Context.get(yield* built, WorkspaceContainers.WorkspaceContainers));
  });
  const refresh = Effect.gen(function* () {
    // First the storage: the service saves all workspaces as soon as it starts.
    const isSetUp = (yield* load(files.machine, Machine)) !== undefined;
    if (isSetUp) yield* ensureStorage;
    const has = NodeFS.existsSync(path.join(NodeOS.homedir(), ".config/systemd/user", SERVICE));
    if (has && !(yield* succeeds(["systemctl", "--user", "restart", SERVICE])))
      return yield* new WorkspaceSetupError({ detail: `The service did not restart. Run \`systemctl --user restart ${SERVICE}\`.` });
    // Before 0.27.0, a machine that only keeps the storage had none.
    if (!has && isSetUp && (yield* keptHere) !== undefined) yield* ensureService;
  });
  const ensureService = Effect.gen(function* () {
    yield* ensureStorage;
    yield* keepRunning({
      name: SERVICE,
      mark: quoteUnit(`ROAMSPACE_HOME=${options.home}`),
      lines: [
        "[Unit]",
        "Description=roamspace: keeps workspaces running and saved",
        "",
        "[Service]",
        `Environment=${quoteUnit(`ROAMSPACE_HOME=${options.home}`)}`,
        `ExecStart=${[...program, "run"].map(quoteUnit).join(" ")}`,
        // Stopping the supervisor must not stop the workspaces' containers.
        "KillMode=process",
        "Restart=always",
        "RestartSec=5",
      ],
    });
  });

  const lookAtServe = (own: Pick<OwnStorage, "port">) =>
    runner.run({ command: "tailscale", args: ["serve", "status", "--json"], timeout: "10 seconds" }).pipe(
      Effect.flatMap(({ code, stdout }) =>
        code === 0 ? Effect.try(() => readServe(stdout, own.port)) : Effect.fail(undefined),
      ),
      Effect.mapError(
        () =>
          new WorkspaceSetupError({
            detail:
              "Other machines reach the storage on this one over Tailscale, which does not work here. Set it up on all of them, and try again.",
          }),
      ),
    );

  /** Gives what listens on this port an address on the tailnet, unless it has one. */
  const sharePort = Effect.fn("WorkspaceMachine.sharePort")(function* (own: Pick<OwnStorage, "port">) {
    const refuse = (detail: string) => new WorkspaceSetupError({ detail });
    const look = lookAtServe(own);
    let { address, free } = yield* look;
    if (address === undefined) {
      if (free === undefined) return yield* refuse("Tailscale already serves something else on every port that roamspace would use for the storage.");
      const serve = serveCommand("serve", free, own.port);
      // It asks for a click in the browser if the tailnet has no HTTPS yet, and waits for that.
      yield* step("Giving the storage an address on your tailnet");
      yield* succeeds(serve);
      ({ address } = yield* look);
      if (address === undefined)
        return yield* refuse(
          `Your other machines cannot reach the storage on this one yet. Run this, do what it asks, and try again:\n  sudo ${serve.join(" ")}`,
        );
      // Tailscale gets a certificate at the first request, which can take longer than others wait.
      yield* Effect.ignore(Effect.timeout(Effect.provideContext(HttpClient.get(address), context), "1 minute"));
    }
    return address;
  });
  const unshare = (address: string) => succeeds(["tailscale", "serve", `--https=${portOf(address)}`, "off"]);
  /** Lets other machines reach the storage, if it runs here. Any other storage has an address of its own. */
  const shareStorage = Effect.gen(function* () {
    const { storage } = yield* configured;
    const own = yield* keptHere;
    if (own === undefined) return storage;
    const address = yield* sharePort(own);
    const shared = { ...storage, address };
    if (storage.address !== address) yield* store(files.storage, WorkspaceRecords.WorkspaceStorage, shared);
    return shared;
  });

  /**
   * Runs the server for the storage in another folder, as long as the scope lasts. Its key is new each time, so nobody else has
   * it. A new folder gets `bucket` as the name of what it keeps.
   */
  const serveFolder = Effect.fn("WorkspaceMachine.serveFolder")(function* (folder: string, isNew: boolean, bucket: string | undefined) {
    const refuse = (detail: string) => new CopyError({ detail });
    const [keys, data] = [path.join(folder, "keys.json"), path.join(folder, "data")];
    const found = yield* load(keys, OwnStorage);
    if (found === undefined) {
      if (!isNew) return yield* refuse(`${folder} is not there. Is its disk connected?`);
      if (!NodeFS.existsSync(path.dirname(folder))) return yield* refuse(`There is no folder ${path.dirname(folder)}. Is its disk connected?`);
      if (NodeFS.existsSync(folder) && NodeFS.readdirSync(folder).some((name) => name !== "data")) return yield* refuse(`${folder} has other files. Name a new folder in it.`);
    }
    // Also through a link.
    if ((yield* keptHere) !== undefined && NodeFS.existsSync(folder) && NodeFS.realpathSync(folder) === NodeFS.realpathSync(files.ownStorage))
      return yield* refuse(`${folder} is the storage itself.`);
    const { storage } = yield* configured;
    const port = yield* Effect.tryPromise({
      // Not the one of the storage here, also while that is off: `setup` knows by it which of the two a folder is.
      try: () => freePort({ not: Number(new URL(storage.endpoint).port) }),
      catch: (cause) => failed("Could not start the storage of the copy.")(cause as Error),
    });
    const fresh = makeOwnStorage(port);
    const own: OwnStorage = { ...withNewKey(found ?? fresh), port, bucket: found?.bucket ?? bucket ?? fresh.bucket };
    const here = path.join(files.ownStorage, `versitygw-${SERVER_VERSION}`);
    const binary = NodeFS.existsSync(here) ? here : path.join(root, path.basename(here));
    yield* installTool(fs, Context.get(yield* built, WorkspaceContainers.WorkspaceContainers), { name: "the storage server", image: SERVER_IMAGE, source: SERVER_PATH, binary }).pipe(
      Effect.andThen(fs.makeDirectory(path.join(data, own.bucket), { recursive: true, mode: 0o700 })),
      Effect.mapError(failed(`Could not use ${folder}.`)),
    );
    const server = yield* Effect.forkScoped(
      runner.run({
        ...{ command: binary, args: serverArgs(own, data), timeout: Duration.infinity },
        env: Object.fromEntries(serverSettings(own).trim().split("\n").map((line) => line.split("=") as [string, string])),
      }),
    );
    const ended = Effect.matchEffect(Fiber.join(server), {
      onSuccess: ({ stdout, stderr }) => {
        const why = `${stderr}\n${stdout}`.trim();
        return refuse(
          /xattr/iu.test(why)
            ? `The disk of ${folder} cannot keep the storage, because its file system has no extended attributes, as with exFAT and FAT. Use one with ext4 or btrfs.`
            : `The storage of the copy did not start: ${why.slice(-400)}`,
        );
      },
      onFailure: ({ message }) => refuse(`The storage of the copy did not start. ${message}`),
    });
    yield* Effect.raceFirst(answersAt(storageOf(own).endpoint, () => refuse("The storage of the copy does not answer.")), ended);
    yield* store(keys, OwnStorage, own);
    return storageOf(own);
  });

  /** Gets a place ready for a copy. Then `copyNow` can run more than once, as long as the scope lasts. */
  const openPlace = Effect.fn("WorkspaceMachine.openPlace")(function* (name: string, to: To, isNew: boolean, mustVerify: boolean) {
    const { storage } = yield* configured;
    const from = Context.get(yield* built, WorkspaceRecords.WorkspaceRecords);
    const isFolder = "folder" in to;
    if (!isFolder && idOf(to.storage) === idOf(storage)) return yield* new CopyError({ detail: `${placeOf(to)} is the storage itself.` });
    const place = isFolder ? yield* serveFolder(to.folder, isNew, storage.own === true ? storage.bucket : undefined) : to.storage;
    const target = yield* recordsAt(place);
    // It has to be able to take the place of the storage.
    if (mustVerify) yield* Effect.mapError(target.verify, (cause) => new CopyError({ detail: `${placeOf(to)} cannot keep the storage: ${cause.detail}`, cause }));
    const copyNow = Effect.fnUntraced(function* (more: Pick<Parameters<typeof copyStorage>[0], "only" | "begin" | "isLast"> = {}) {
      return yield* copyStorage({
        ...{ from, to: target, name, source: idOf(storage), isKnown: isFolder && idOf(place) === idOf(storage) },
        primary: filesOf,
        ...(isFolder ? { room: (yield* Effect.flatMap(contents, (one) => one.disk(to.folder))).free } : {}),
        ...more,
      });
    });
    return { place, target, copyNow };
  });
  /** Of the storage of all, or of the place with this name where workspaces have their saves. */
  const filesOf = Effect.fnUntraced(function* (name: string | undefined) {
    const records = Context.get(yield* built, WorkspaceRecords.WorkspaceRecords);
    if (name === undefined) return records.files;
    return (yield* recordsAt(yield* primaryNamed(records, (yield* configured).storage, name))).files;
  });
  /** Only one at a time writes in a place. */
  const aloneIn = <A, E>(file: string, work: Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      Effect.suspend(() => {
        let tries = 0;
        // One of a program that ended goes at the first try.
        const waitForRetry = async () => {
          if ((tries += 1) > 5) throw new Error("busy");
        };
        return Effect.tryPromise({ try: () => acquireLock(file, { waitForRetry }), catch: (cause) => new CopyError({ detail: COPY_BUSY, cause }) });
      }),
      () => work,
      (release) => Effect.ignore(Effect.try(release)),
    );

  const copyFile = (name: string) => path.join(files.copies, `${name}.json`);
  const keepCopy = (name: string, copy: Copy) => store(copyFile(name), Copy, copy);
  const main = Effect.gen(function* () {
    const [{ storage }, keeps] = [yield* configured, yield* keeper];
    if (keeps === null) return { name: storage.name ?? storage.bucket, place: placeOf({ storage }) };
    // That one can have put it in another folder, at the same address.
    const said = isLocal(storage) ? undefined : yield* Effect.orElseSucceed(Effect.flatMap(built, (ports) => readPlaces(Context.get(ports, WorkspaceRecords.WorkspaceRecords).files)), () => undefined);
    return { name: said?.name ?? storage.name ?? keeps, place: !isLocal(storage) ? `a folder on ${keeps}` : NodeFS.existsSync(files.ownStorage) ? NodeFS.realpathSync(files.ownStorage) : files.ownStorage };
  });
  /** Gives the only copy of 0.32.0 a name. Does that version still make it? Then this happens once it is done. */
  const takeOverCopy = Effect.gen(function* () {
    if (!NodeFS.existsSync(files.copy)) return;
    const { machine } = yield* configured;
    const { name } = yield* main;
    yield* aloneIn(files.copy, Effect.gen(function* () {
      const before = yield* load(files.copy, OldCopy);
      if (before === undefined) return;
      const bucket = "storage" in before.to ? before.to.storage.bucket : name;
      const { nightly, ...state } = before.state;
      yield* keepCopy(bucket === name ? `copy-${machine.name}` : bucket, { to: before.to, state: { ...state, every: nightly ? "night" : "never", by: machine.name } });
      yield* fs.remove(files.copy).pipe(Effect.mapError(failed(`Could not remove ${files.copy}.`)));
    }));
  });
  const ownCopies = Effect.gen(function* () {
    yield* Effect.ignore(takeOverCopy);
    if (!NodeFS.existsSync(files.copies)) return {};
    const all: Record<string, Copy> = {};
    for (const file of NodeFS.readdirSync(files.copies).filter((one) => one.endsWith(".json")).sort()) {
      const found = yield* load(path.join(files.copies, file), Copy);
      if (found !== undefined) all[file.slice(0, -".json".length)] = found;
    }
    return all;
  });
  const noCopy = (name: string, by: string | undefined, all: Readonly<Record<string, unknown>>) =>
    new CopyError({
      detail: by !== undefined ? `${by} makes the copy ${name}. Run this there.` : `There is no copy named ${name}. ${Object.keys(all).length === 0 ? "You have none." : `You have: ${Object.keys(all).join(", ")}.`}`,
    });

  /** This machine knows it too, for when the storage is gone. Meanwhile, someone can have changed or removed it. */
  const changeCopy = Effect.fnUntraced(function* (records: SharedRecords, name: string, change: (state: CopyState) => CopyState) {
    const now = (yield* ownCopies)[name];
    if (now === undefined) return;
    const copy = { ...now, state: change(now.state) };
    yield* keepCopy(name, copy);
    yield* Effect.ignore(copiesOn(records).set(name, copy.state));
  });
  /** All records, for who has saves where. */
  const recordsOf = Effect.fnUntraced(function* (records: Pick<WorkspaceRecords.WorkspaceRecords["Service"], "names" | "read">) {
    const found = yield* Effect.forEach(yield* records.names, (name) => Effect.map(records.read(name), (stored) => ({ name, stored })), { concurrency: 10 });
    return found.flatMap(({ name, stored }) => (stored === undefined ? [] : [{ name, ...stored }]));
  });
  /** A new key for a place where workspaces have their saves has to reach all machines. If none has, only this machine gets it. */
  const renew = Effect.fnUntraced(function* (name: string, to: To) {
    const ports = yield* built;
    const isUsed = (yield* recordsOf(Context.get(ports, WorkspaceRecords.WorkspaceRecords))).some(({ record }) => record.storage === name && record.state !== "deleted");
    yield* (yield* primariesOf(ports)).change((all) => {
      const { [name]: known, ...others } = all;
      return Effect.succeed(isUsed && "storage" in to ? { ...others, [name]: to.storage } : known === undefined ? all : others);
    });
  });

  const copy: WorkspaceMachine["Service"]["copy"] = Effect.fn("WorkspaceMachine.copy")(function* (name, asked = {}) {
    const { machine } = yield* configured;
    const last = (yield* ownCopies)[name];
    const to = asked.to ?? last?.to;
    const from = Context.get(yield* built, WorkspaceRecords.WorkspaceRecords);
    const list = copiesOn(from);
    const tell = (more: Partial<CopyState>) => changeCopy(from, name, (state) => ({ ...state, ...more }));
    /** From here on, a failure is one of this copy. One that never began changes nothing. */
    let isOwn = asked.to === undefined && last !== undefined;
    const work = Effect.gen(function* () {
      if (yield* isMoved(from)) return yield* new CopyError({ detail: MOVED_AWAY });
      // Whoever can write in the storage can make this unreadable. That must not hold up a copy.
      const all = yield* last !== undefined && asked.to === undefined ? Effect.orElseSucceed(list.read, () => ({}) as Effect.Success<typeof list.read>) : list.read;
      const other = all[name]?.by;
      const isOthers = other !== undefined && other !== machine.name;
      if (asked.to === undefined && last !== undefined && isOthers) {
        isOwn = false;
        yield* Effect.ignore(fs.remove(copyFile(name)));
      }
      if (to === undefined || (asked.to === undefined && isOthers)) return yield* noCopy(name, other, all);
      const { only: asks, every } = asked;
      if (asks) {
        const names = yield* from.names;
        const strange = asks.filter((one) => !names.includes(one));
        if (strange.length > 0) return yield* new CopyError({ detail: `There is no workspace named ${strange.join(" or ")}. You have: ${names.join(", ")}.` });
      }
      // Whoever names the place again gives a new key, which the other machines do not know.
      const { only: before, wasMain, ...state }: CopyState = last?.state ?? all[name] ?? { place: "", until: null, problem: null, every: "night", by: machine.name };
      const only = asks === undefined ? before : (asks ?? undefined);
      const start: CopyState = { ...state, problem: null, place: placeOf(to), by: machine.name, every: every ?? state.every, ...(only === undefined ? {} : { only }), ...(wasMain === true && asked.to === undefined ? { wasMain } : {}) };
      const keep = Effect.andThen(keepCopy(name, { to, state: start }), Effect.ignore(list.set(name, start)));
      const isChange = isOwn && (asks !== undefined || every !== undefined);
      if (isChange) yield* keep;
      const isSame = last !== undefined && isSamePlace(last.to, to);
      return yield* aloneIn(
        copyFile(name),
        Effect.scoped(
          Effect.gen(function* () {
            const { target, copyNow } = yield* openPlace(name, to, !isSame, asked.to !== undefined);
            const copied = yield* copyNow({
              only,
              begin: (isThere) =>
                Effect.gen(function* () {
                  if (isOwn) return;
                  const taken = all[name];
                  if (taken !== undefined && !isThere && !isSame)
                    return yield* new CopyError({ detail: `${name} is the copy in ${taken.place} already, by ${taken.by}. Choose another name.` });
                  const twice = Object.entries(all).find(([one, { place, by }]) => one !== name && place === placeOf(to) && ("storage" in to || by === machine.name));
                  if (isThere && twice !== undefined) return yield* new CopyError({ detail: `${placeOf(to)} has the copy ${twice[0]} already. To make that one here: roamspace storage add ${twice[0]}, with the same place.` });
                  yield* renew(name, to);
                  yield* keep;
                  isOwn = true;
                }).pipe(Effect.mapError((cause) => (cause._tag === "CopyError" ? cause : new CopyError({ detail: cause.message, cause })))),
            });
            if ("folder" in to) return { ...copied, back: {} };
            const { back, problems } = yield* copyBack({ records: from, place: target.files, name, only });
            return { ...copied, problems: [...copied.problems, ...problems], back };
          }),
        ),
      ).pipe(Effect.mapError((cause) => (isChange && cause.message === COPY_BUSY ? new CopyError({ detail: COPY_CHANGED }) : cause)));
    }).pipe(
      Effect.mapError((cause) => (cause._tag === "WorkspaceSetupError" || cause._tag === "CopyError" ? cause : failed("The copy is not made.")(cause))),
      Effect.tapError(({ message }) => (isOwn && message !== COPY_BUSY && message !== COPY_CHANGED ? tell({ problem: message }) : Effect.void)),
    );
    const copied = yield* work;
    const { problems, saved } = copied;
    const known = (yield* ownCopies)[name]?.state;
    // One that failed still has what was there. One that is left out now goes from there.
    const back = { ...Object.fromEntries(Object.entries(known?.back ?? {}).filter(([workspace]) => isInCopy(known!, workspace))), ...copied.back };
    yield* tell({ saved, ...(known?.back === undefined && Object.keys(back).length === 0 ? {} : { back }), ...(problems.length === 0 ? { until: copied.until, problem: null } : { problem: problems.join(" ") }) });
    const now = (yield* ownCopies)[name]?.state;
    return { ...copied, back, ...(now ?? { place: placeOf(to!), every: "never" as const, by: machine.name }), until: copied.until, problem: problems.length === 0 ? null : problems.join(" ") };
  });
  const saveKeyText = Effect.mapError(ownKey, (cause) => new WorkspaceSetupError({ detail: cause.message, cause }));
  const asCopyError = (cause: { readonly _tag: string; readonly message: string }) =>
    cause instanceof CopyError || cause instanceof WorkspaceSetupError ? cause : new CopyError({ detail: cause.message, cause });
  const ownCopy = Effect.fn("WorkspaceMachine.ownCopy")(function* (name: string) {
    const mine = (yield* ownCopies)[name];
    if (mine !== undefined) return mine;
    const all = yield* Effect.orElseSucceed(copiesOf(yield* built).read, () => ({}) as Readonly<Record<string, CopyState>>);
    return yield* noCopy(name, all[name]?.by, all);
  });
  /** Also those that only say so themselves, such as the one that added this machine. */
  const hasOthers = Effect.gen(function* () {
    const { machine } = yield* configured;
    const { machines, earlier } = yield* known;
    return [...machines.map(({ name }) => name), ...earlier, ...Object.keys(yield* said)].some((name) => name !== machine.name);
  });
  const use = (to: To, named: string) =>
    setup({ ...("folder" in to ? { storage: null, folder: to.folder } : { storage: to.storage }), named, saveKey: null, login: null, dns: [], taken: [] });
  /** What was the storage is a copy from now on, which this machine makes. `until` is null if it can lack something. */
  const stateOfOld = (by: string, to: To, until: number | null): CopyState => ({ place: placeOf(to), every: "night", by, until, problem: null, ...("storage" in to ? { wasMain: true } : {}) });
  const addOld = Effect.fn("WorkspaceMachine.addOld")(function* (name: string, to: To, until: number | null) {
    const state = stateOfOld((yield* configured).machine.name, to, until);
    yield* keepCopy(name, { to, state });
    yield* copiesOf(yield* built).set(name, state);
  });

  const makePrimary: WorkspaceMachine["Service"]["makePrimary"] = Effect.fn("WorkspaceMachine.makePrimary")(function* (name) {
    const mine = yield* ownCopy(name);
    const { to } = mine;
    const isFolder = "folder" in to;
    return yield* aloneIn(
      copyFile(name),
      Effect.gen(function* () {
        const { machine, storage } = yield* configured;
        const saveKey = yield* saveKeyText;
        const isHere = isFolder && isLocal(storage);
        // An earlier try, or the service, did all but the end.
        const isDone = isFolder ? isHere && NodeFS.existsSync(files.ownStorage) && NodeFS.existsSync(to.folder) && NodeFS.realpathSync(files.ownStorage) === NodeFS.realpathSync(to.folder) : idOf(to.storage) === idOf(storage);
        let isClosed = false;
        if (!isDone)
          yield* Effect.scoped(
            Effect.gen(function* () {
              const from = Context.get(yield* built, WorkspaceRecords.WorkspaceRecords);
              const { place, target, copyNow } = yield* openPlace(name, to, false, true);
              // A folder on the machine that kept the storage gets its address and its keys. Else the others need one before all else, because later is too late.
              const address = isHere ? undefined : isFolder && (yield* hasOthers) ? yield* sharePort({ port: Number(new URL(place.endpoint).port) }) : undefined;
              const next = { ...(isHere ? storage : place), ...(address === undefined ? {} : { endpoint: address }), name };
              const isInUse = Effect.map(readPlaces(target.files), (places) => places?.copy === null);
              // Its key is a new one each time.
              if (yield* isInUse) return yield* Effect.ignore(sayMoved(from, next, saveKey));
              yield* keepCopy(name, { ...mine, becomesPrimary: true });
              isClosed = true;
              yield* Effect.gen(function* () {
                yield* closeStorage(from, next, saveKey);
                const { problems } = yield* copyNow({ isLast: true });
                if (problems.length > 0) return yield* new CopyError({ detail: problems.join("\n") });
                yield* takeIntoUse(target.files, (yield* readPlaces(target.files))!, true, name);
              }).pipe(
                // Not if nobody can tell. Then the service tries again.
                Effect.onExit((exit) =>
                  exit._tag === "Success" ? Effect.void : Effect.ignore(Effect.flatMap(isInUse, (done) => (done ? Effect.void : Effect.andThen(Effect.andThen(forgetMove(from), keepCopy(name, { to, state: mine.state })), Effect.sync(() => void (isClosed = false)))))),
                ),
              );
            }),
          ).pipe(
            Effect.mapError((cause) => new CopyError({ detail: isClosed ? `${cause.message}\nThis is not done, and until it is, nothing is saved. This machine tries again each minute.` : `Nothing changed. ${cause.message}`, cause })),
          );
        yield* use(to, name);
        yield* tellLeft;
      }).pipe(Effect.mapError(asCopyError)),
    );
  });

  const afterLoss: WorkspaceMachine["Service"]["afterLoss"] = Effect.fn("WorkspaceMachine.afterLoss")(function* (name) {
    const { state } = yield* ownCopy(name);
    if (state.until === null) return yield* new CopyError({ detail: `The copy ${name} was never complete, so it cannot be the storage. Nothing changed.` });
    const before = yield* main;
    if (!(yield* isGone((yield* configured).storage)))
      return yield* new CopyError({ detail: `Your storage ${before.name} still works, so nothing changed. To use ${name} from now on, without losing anything: roamspace storage primary ${name}` });
    return state;
  });
  const replaceLost: WorkspaceMachine["Service"]["replaceLost"] = Effect.fn("WorkspaceMachine.replaceLost")(function* (name) {
    const { to } = yield* ownCopy(name);
    return yield* aloneIn(
      copyFile(name),
      Effect.gen(function* () {
        return (yield* use(to, name)).old;
      }).pipe(Effect.mapError(asCopyError)),
    );
  });

  /**
   * Tells what was the storage where it is now, so that each machine that still uses it follows. After a loss, it can take long until it
   * answers again. Then it is a copy. Its server here goes on for a week, for machines that are off.
   */
  const tellLeft = Effect.gen(function* () {
    const left = (yield* load(files.left, Left)) ?? {};
    const told: Array<string> = [];
    for (const [name, one] of Object.entries(left)) {
      const { storage } = yield* configured;
      const now = yield* Clock.currentTimeMillis;
      const isOwn = one.storage.own === true && isLocal(one.storage);
      const forget = Effect.gen(function* () {
        const { [name]: _, ...others } = (yield* load(files.left, Left)) ?? {};
        yield* store(files.left, Left, others);
      });
      const unshareOld = one.storage.address === undefined || one.storage.address === storage.address ? Effect.void : Effect.ignore(unshare(one.storage.address));
      // It is the storage again.
      if (whereIs(one.storage) === whereIs(storage) || (isOwn && isLocal(storage))) {
        yield* Effect.andThen(unshareOld, forget);
        continue;
      }
      if (one.isTold === true) {
        if (now - one.at < SERVES_MS) continue;
        yield* Effect.andThen(stopStorage, Effect.andThen(unshareOld, forget));
        continue;
      }
      yield* Effect.gen(function* () {
        const [old, records] = [yield* recordsAt(one.storage), Context.get(yield* built, WorkspaceRecords.WorkspaceRecords)];
        const wasLost = !(yield* isMoved(old));
        // One machine alone needs no Tailscale. After a loss, the others said nothing yet.
        const { address, ...shared } = wasLost || (yield* hasOthers) ? yield* shareStorage : storage;
        yield* sayMoved(old, address === undefined ? shared : { ...shared, endpoint: address }, yield* saveKeyText);
        // Another machine can have said it there already.
        const said = (yield* readPlaces(old.files))?.copy;
        const until = said ? said.until : wasLost ? null : one.at;
        const from = (yield* readPlaces(records.files))?.from ?? [];
        yield* writePlaces(old.files, { from: [...new Set([...from, idOf(storage)])], copy: { until } });
        if (isOwn || one.storage.own !== true) yield* addOld(name, isOwn ? { folder: files.ownStorage } : { storage: one.storage }, until);
        yield* isOwn ? store(files.left, Left, { ...(yield* load(files.left, Left)), [name]: { ...one, isTold: true } }) : forget;
        told.push(name);
      }).pipe(Effect.ignore);
    }
    return told;
  });

  /** Goes to where the storage is now, if another machine gave it another place. Or ends what was cut off here. */
  const follow = Effect.gen(function* () {
    const own = Object.entries(yield* ownCopies).find(([, { becomesPrimary }]) => becomesPrimary === true);
    if (own !== undefined) return yield* makePrimary(own[0]);
    for (const name of yield* tellLeft) yield* Effect.logInfo("What was the storage says where it is now, and is a copy from now on", { name });
    const saveKey = yield* saveKeyText;
    const { storage } = yield* configured;
    let to = storage;
    for (const seen = new Set([whereIs(storage)]); ; ) {
      const next = yield* movedTo(yield* recordsAt(to), saveKey);
      if (next === undefined) break;
      // To a folder on the machine that kept it, which then takes its place.
      if (seen.has(whereIs(next))) return;
      seen.add(whereIs(next));
      to = next;
    }
    if (to === storage) return;
    // Until then, whoever began can still undo it.
    if ((yield* readPlaces((yield* recordsAt(to)).files))?.copy !== null) return;
    yield* Effect.logInfo("The storage has another place, and this machine goes there too", { place: placeOf({ storage: to }) });
    yield* setup({ storage: to, saveKey: null, login: null, dns: [], taken: [] });
  });

  /** Where one workspace can have its saves: the storage of all, which has no `to`, or a bucket of which this machine makes the copy. */
  const placeFor = Effect.fnUntraced(function* (name: string) {
    if (name === (yield* main).name) return { storage: undefined, to: undefined };
    const { to } = yield* ownCopy(name);
    if ("folder" in to || isLocal(to.storage))
      return yield* new CopyError({ detail: `${name} is on this machine, and only a bucket can have the saves of one workspace: all your machines have to reach it, also while this one is off. For all workspaces together, a folder does too: roamspace storage primary ${name}` });
    return { storage: name, to: to.storage };
  });
  const recordNamed = Effect.fnUntraced(function* ({ read }: Pick<WorkspaceRecords.WorkspaceRecords["Service"], "read">, workspace: string) {
    const stored = yield* read(workspace);
    return stored === undefined || stored.record.state === "deleted" || stored.record.state === "deleting" ? yield* new CopyError({ detail: `Nothing changed. There is no workspace named ${workspace}.` }) : stored;
  });
  const share = (ports: Effect.Success<typeof built>, name: string, to: WorkspaceRecords.WorkspaceStorage) =>
    Effect.flatMap(primariesOf(ports), (primaries) => primaries.change((all) => Effect.succeed({ ...all, [name]: to })));
  const moveSaves: WorkspaceMachine["Service"]["moveSaves"] = Effect.fn("WorkspaceMachine.moveSaves")(
    function* (name, workspace) {
      const ports = yield* built;
      const records = Context.get(ports, WorkspaceRecords.WorkspaceRecords);
      const { storage, to } = yield* placeFor(name);
      const before = (yield* recordNamed(records, workspace)).record.storage;
      const move = Effect.gen(function* () {
        if (to !== undefined) {
          yield* share(ports, name, to);
          // First, or what the storage of all has of it would go a week later.
          yield* changeCopy(records, name, ({ only, ...state }) => ({ ...state, ...(only === undefined ? {} : { only: [...new Set([...only, workspace])] }) }));
        }
        const { savedAt } = yield* switchPlace({ records, name: workspace, storage, filesOf });
        // What was there until now is the copy.
        if (to !== undefined && before === undefined && savedAt !== null) yield* changeCopy(records, name, (state) => ({ ...state, back: { ...state.back, [workspace]: Date.parse(savedAt) } }));
      });
      // Not while this machine makes a copy with one of the two.
      const busy = storage ?? before;
      yield* busy !== undefined && (yield* ownCopies)[busy] !== undefined ? aloneIn(copyFile(busy), move) : move;
    },
    Effect.mapError((cause) => asCopyError(cause)),
  );

  /** The last save that `name` has of a workspace of which the own place is lost. */
  const findLost = Effect.fnUntraced(function* (name: string, workspace: string) {
    const refuse = (detail: string) => new CopyError({ detail: `Nothing changed. ${detail}` });
    const ports = yield* built;
    const { storage, to } = yield* placeFor(name);
    const stored = yield* recordNamed(Context.get(ports, WorkspaceRecords.WorkspaceRecords), workspace);
    const { record } = stored;
    if (record.storage === storage) return yield* refuse(`${workspace} has its saves in ${name} already.`);
    if (record.storage === undefined) return yield* refuse(`${workspace} has its saves in ${(yield* main).name}, the storage of all. Is that lost? Then run: roamspace storage primary ${name} --lost`);
    if (record.snapshot === null) return { stored, storage, last: undefined };
    const at = `${WorkspaceSaves.savesPrefix(record.workspace)}snapshots/`;
    const isThere = yield* Effect.orElseSucceed(Effect.map(Effect.flatMap(filesOf(record.storage), (files) => files.all(at)), (all) => all.some(({ key }) => key === `${at}${record.snapshot}`)), () => false);
    if (isThere) return yield* refuse(`${record.storage} works, and has the last save of ${workspace}. To use ${name} from now on, without losing anything: roamspace storage primary ${name} ${workspace}`);
    if (to !== undefined) yield* share(ports, name, to);
    const last = (yield* Context.get(ports, WorkspaceSaves.WorkspaceSaves).all({ workspace: record.workspace, ...(storage === undefined ? {} : { storage }) })).at(-1);
    if (last === undefined) return yield* refuse(`${name} has no save of ${workspace}.`);
    return { stored, storage, last };
  });
  const lastSaveIn: WorkspaceMachine["Service"]["lastSaveIn"] = Effect.fn("WorkspaceMachine.lastSaveIn")(
    function* (name, workspace) {
      return (yield* findLost(name, workspace)).last?.at ?? null;
    },
    Effect.mapError((cause) => asCopyError(cause)),
  );
  const goOnIn: WorkspaceMachine["Service"]["goOnIn"] = Effect.fn("WorkspaceMachine.goOnIn")(
    function* (name, workspace) {
      const { stored, storage, last } = yield* findLost(name, workspace);
      const records = Context.get(yield* built, WorkspaceRecords.WorkspaceRecords);
      const { record } = stored;
      // With a lower number, the machine that runs it knows that its files are newer. See `wentBack` in src/Host.ts.
      const older = last === undefined || last.id === record.snapshot ? {} : { snapshot: last.id, savedAt: new Date(last.at).toISOString(), saves: Math.max((record.saves ?? 0) - 1, 0) };
      if (yield* isMoved(records)) return yield* new CopyError({ detail: MOVED_AWAY });
      if (!(yield* records.write(workspace, WorkspaceRecords.placedIn({ ...record, ...older }, storage), stored.etag)))
        return yield* new CopyError({ detail: `${workspace} changed just now, so nothing is done. Try again.` });
    },
    Effect.mapError((cause) => asCopyError(cause)),
  );

  const removeCopy = Effect.fn("WorkspaceMachine.removeCopy")(function* (name: string) {
    const ports = yield* built;
    const records = Context.get(ports, WorkspaceRecords.WorkspaceRecords);
    const list = copiesOf(ports);
    const [all, last, { machine }] = [yield* list.read, (yield* ownCopies)[name], yield* configured];
    const place = last?.state.place ?? (all[name]?.by === machine.name ? all[name].place : undefined);
    if (place === undefined) return yield* noCopy(name, all[name]?.by, all);
    const has = (yield* Effect.mapError(recordsOf(records), asCopyError)).filter(({ record }) => record.storage === name);
    const users = has.flatMap((one) => (one.record.state === "deleted" ? [] : [one.name]));
    if (users.length > 0)
      return yield* new CopyError({ detail: `${name} has the saves of ${users.join(", ")}, so it has to stay. To give ${users.length === 1 ? "it" : "them"} another place first: roamspace storage primary ${(yield* main).name} ${users.join(" ")}` });
    // Nobody looks after those anymore.
    yield* Effect.forEach(has, ({ name: gone, record, etag }) =>
      Effect.gen(function* () {
        for (const { key } of yield* records.files.all(WorkspaceSaves.savesPrefix(record.workspace))) yield* records.files.remove(key);
        yield* records.write(gone, WorkspaceRecords.placedIn(record, undefined), etag);
      }).pipe(Effect.mapError(asCopyError)),
    );
    yield* (yield* primariesOf(ports)).change((known) => {
      const { [name]: its, ...others } = known;
      return Effect.succeed(its === undefined ? known : others);
    });
    yield* list.remove(name);
    yield* fs.remove(copyFile(name), { force: true }).pipe(Effect.mapError(failed(`Could not remove ${copyFile(name)}.`)));
    return place;
  });

  const notPublic = Effect.gen(function* () {
    const storage = yield* shareStorage;
    const address = storage.address ?? storage.endpoint;
    if (storage.own !== true) return null;
    const own = yield* keptHere;
    // A name server that is asked too early remembers for minutes that there is nothing.
    const isOff = own !== undefined && !(yield* lookAtServe(own)).isFunnel;
    if (!isOff && (yield* Effect.promise(() => isOnInternet(address)))) return null;
    if (own === undefined)
      return "Your storage cannot be reached from the internet. See Your own storage in the guide. If you just turned that on, try again in a few minutes.";
    return !isOff
      ? "Tailscale Funnel is on for your storage, but it does not answer from the internet yet. That can take 10 minutes. Try again then."
      : `Your storage cannot be reached from the internet. To change that, run this on ${NodeOS.hostname()}:\n  sudo ${serveCommand("funnel", portOf(address), own.port).join(" ")}`;
  });

  /** Why no provider can be used now, or null. A rented machine could not say that it is ready, and would cost money until it ends. */
  const cannotReport = Effect.match(notPublic, {
    onSuccess: (problem) => (problem === null ? null : `A rented machine has to report to your storage. ${problem}`),
    onFailure: ({ message }) => message,
  });

  const cloudOf = Effect.fn("WorkspaceMachine.cloudOf")(function* (name: string) {
    const known = (yield* load(files.clouds, Clouds))?.[name];
    const provider = CLOUDS[name];
    if (known === undefined || provider === undefined)
      return yield* new WorkspaceSetupError({
        detail: `There is no key for ${name} here. Add it with \`roamspace cloud add ${name} --key <file>${provider?.region ? " --region <region>" : ""}\`.`,
      });
    return yield* provider.connect(known.key, known.region ?? "").pipe(Effect.provideContext(context));
  });
  const cloudNamed = Effect.fn("WorkspaceMachine.cloudNamed")(function* (name: string | null) {
    if (name !== null) return name;
    const added = Object.keys((yield* load(files.clouds, Clouds)) ?? {});
    const [only] = added;
    if (only !== undefined && added.length === 1) return only;
    return yield* new WorkspaceSetupError({
      detail:
        only === undefined
          ? "Add a cloud provider first, with `roamspace cloud add`."
          : `Name one of your cloud providers: ${added.join(", ")}.`,
    });
  });
  const rentalFiles = Rentals.makeFiles(fs, files.rentals);
  const addCloud = Effect.fn("WorkspaceMachine.addCloud")(function* (
    name: string,
    key: string,
    region: string | null,
    forget = false,
  ) {
    const refuse = (detail: string) => new WorkspaceSetupError({ detail });
    const provider = CLOUDS[name];
    if (provider === undefined)
      return yield* refuse(`roamspace cannot rent from ${name}. Known: ${Object.keys(CLOUDS).join(", ")}.`);
    if (provider.region === null && region !== null)
      return yield* refuse(`${name} has no regions to choose from. Leave out --region.`);
    if (provider.region !== null && region === null)
      return yield* refuse(`Say where to rent, with --region. For ${name}, that is ${provider.region}.`);
    const cloud = yield* provider.connect(key, region ?? "").pipe(Effect.provideContext(context));
    yield* cloud.find("roamspace-key-check");
    const { offers } = yield* cloud.offers;
    if (region !== null && offers.every(({ price }) => price === null))
      return yield* refuse(
        `${name} has nothing to rent in ${region}, or does not tell its prices there. It needs ${provider.region}.`,
      );
    const added = (yield* load(files.clouds, Clouds)) ?? {};
    const before = added[name];
    // Whoever cannot see a machine takes it for gone, and it would cost money without anyone who ends it.
    if (!forget && before !== undefined && (before.key !== key || (before.region ?? null) !== region))
      for (const { cloud: from, machine } of yield* rentalFiles.all)
        if (from === name && (yield* cloud.find(machine)) === undefined)
          return yield* refuse(
            `${machine} is still rented from ${name}, and this key does not find it${region === null ? "" : ` in ${region}`}. End it first, or use a key of the same project or account. If you deleted it at ${name} yourself, add --forget.`,
          );
    yield* store(files.clouds, Clouds, {
      ...added,
      [name]: { key, ...(region === null ? {} : { region }) },
    });
  });

  /** Connects to a rented machine from here, with the files in a folder of their own. */
  const answers = (access: Access) =>
    Effect.gen(function* () {
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "roamspace-" });
      for (const [name, text] of Object.entries(sshFiles(access, folder)))
        yield* fs.writeFileString(path.join(folder, name), text, { mode: 0o600 });
      return yield* succeeds([
        ...["ssh", "-F", path.join(folder, "ssh_config"), "-o", "ControlMaster=no"],
        ...["-o", "ControlPath=none", "there", `${enter(access)}true`],
      ]);
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => false),
    );
  const relayOf = (ports: Effect.Success<typeof built>) => {
    const workspaces = Context.get(ports, WorkspaceHost.WorkspaceHost);
    return makeRelay({
      root: files.relay,
      machine: NodeOS.hostname(),
      objects: Context.get(ports, WorkspaceRecords.WorkspaceRecords).objects,
      workspace: (name) => Effect.flatMap(workspaces.status(name), startOf),
      review: (name, input) => judgeWith((args, stdin) => workspaces.exec(name, args, stdin === undefined ? {} : { stdin }), input),
      chat: workspaces.chat,
    });
  };
  const budgetsOf = (ports: Effect.Success<typeof built>) =>
    makeBudgets(settingsOf(ports), Object.keys(CLOUDS));
  const secretsOf = Effect.fn("WorkspaceMachine.secretsOf")(function* (ports: Effect.Success<typeof built>) {
    const saveKey = yield* fs.readFileString(files.saveKey).pipe(Effect.mapError(failed(`Could not read ${files.saveKey}.`)));
    return makeSecrets(Context.get(ports, WorkspaceRecords.WorkspaceRecords), saveKey);
  });
  const policyOf = (ports: Effect.Success<typeof built>) =>
    makePolicy(settingsOf(ports));
  const poolOf = (ports: Effect.Success<typeof built>) =>
    makePool(Context.get(ports, WorkspaceRecords.WorkspaceRecords), ownKey);
  const heard: Heard = new Map();
  const ownOf = (ports: Effect.Success<typeof built>) =>
    makeOwn(poolOf(ports), NodeOS.hostname(), heard, (machine) =>
      Effect.flatMap(rentalFiles.all, (all) => {
        const access = all.find((one) => one.machine === machine)?.access;
        return access ? answers(access) : Effect.succeed(false);
      }),
    );
  const rentalPorts = Effect.fn("WorkspaceMachine.rentalPorts")(function* (
    ports: Effect.Success<typeof built>,
    name: string,
  ) {
    const shared = {
      workspaces: Context.get(ports, WorkspaceHost.WorkspaceHost),
      files: rentalFiles,
      door: Rentals.makeDoor(fs, asks.folders),
      answers,
    };
    if (name === OWN) {
      const own = ownOf(ports);
      return { ...shared, cloud: own, ready: own.ready, forgetReport: () => Effect.void, budget: FREE };
    }
    const cloud = yield* cloudOf(name);
    const records = Context.get(ports, WorkspaceRecords.WorkspaceRecords);
    return {
      ...shared,
      cloud,
      ready: Rentals.reported(records, cloud),
      forgetReport: records.forgetReport,
      budget: makeBudgetPort(budgetsOf(ports), NodeOS.hostname()),
    };
  });
  const budgetAt: WorkspaceMachine["Service"]["budgets"] = Effect.gen(function* () {
    const budgets = budgetsOf(yield* built);
    const added = (yield* load(files.clouds, Clouds)) ?? {};
    const silence = Object.keys(added).length === 0 ? null : yield* cannotReport;
    const all = yield* Effect.forEach(
      Object.keys(CLOUDS),
      (cloud) =>
        Effect.gen(function* () {
          const known = yield* budgets.read(cloud);
          // One that another machine set is here too, also without a key.
          if (added[cloud] === undefined && known.policies.length === 0) return [];
          const market = yield* Effect.result(Effect.flatMap(cloudOf(cloud), (one) => one.offers));
          return [
            market._tag === "Success"
              ? { ...known, cloud, market: market.success, problem: silence }
              : { ...known, cloud, market: null, problem: market.failure.message },
          ];
        }),
      { concurrency: "unbounded" },
    );
    return all.flat();
  });
  const mayRent: WorkspaceMachine["Service"]["mayRent"] = Effect.gen(function* () {
    const budgets = budgetsOf(yield* built);
    const now = yield* Clock.currentTimeMillis;
    const all = yield* Effect.forEach(
      Object.keys(CLOUDS),
      (cloud) =>
        Effect.map(budgets.read(cloud), ({ policies, rentals }) =>
          policies.map(({ name, workspace, month }) => ({ name, cloud, month, spent: spentIn({ rentals }, workspace, now) })),
        ),
      { concurrency: "unbounded" },
    );
    return all.flat();
  });
  const offers = Effect.gen(function* () {
    const own = ownOf(yield* built).offers;
    const added = Object.keys((yield* load(files.clouds, Clouds)) ?? {});
    const ask = <E extends Error>(cloud: string, known: Effect.Effect<Pick<Offers, "currency" | "offers">, E>) =>
      Effect.match(known, {
        onSuccess: ({ currency, offers }) => ({ cloud, currency, offers, problem: null }),
        onFailure: ({ message }) => ({ cloud, currency: "", offers: [], problem: message }),
      });
    return yield* Effect.all(
      [
        ask(OWN, Effect.map(own, (offers) => ({ currency: "", offers }))),
        ...added.map((name) => ask(name, Effect.flatMap(cloudOf(name), (cloud) => cloud.offers))),
      ],
      { concurrency: "unbounded" },
    );
  });
  /** The workspaces with these names, as a budget keeps them. */
  const whoseAre = Effect.fn("WorkspaceMachine.whoseAre")(function* (
    ports: Effect.Success<typeof built>,
    names: ReadonlyArray<string>,
  ) {
    const workspaces = Context.get(ports, WorkspaceHost.WorkspaceHost);
    const refuse = (detail: string) => new WorkspaceSetupError({ detail });
    const found: Array<{ readonly name: string; readonly workspace: string }> = [];
    for (const name of names) {
      const { record } = yield* workspaces.status(name);
      if (record === undefined) return yield* refuse("The storage cannot be reached.");
      if (record === null || record.state === "deleted" || record.state === "deleting")
        return yield* refuse(`There is no workspace ${name}.`);
      found.push({ name, workspace: record.workspace });
    }
    return found;
  });
  const setBudget: WorkspaceMachine["Service"]["setBudget"] = Effect.fn(
    "WorkspaceMachine.setBudget",
  )(function* (name, names, limits) {
    const refuse = (detail: string) => new WorkspaceSetupError({ detail });
    // Also to end it. A key is not needed for that.
    if (CLOUDS[name] === undefined)
      return yield* refuse(`roamspace does not know ${name}. Known: ${Object.keys(CLOUDS).join(", ")}.`);
    const ports = yield* built;
    const budgets = budgetsOf(ports);
    const now = yield* Clock.currentTimeMillis;
    if (limits === null) return yield* forbid(budgets, rentalFiles, name, names);
    if (CLOUDS[name]!.ownerOnly !== null)
      return yield* refuse(
        `Agents cannot rent from ${name}. ${CLOUDS[name]!.ownerOnly} You can rent there yourself, with \`roamspace burst\`.`,
      );
    const { offers } = yield* (yield* cloudOf(name)).offers;
    for (const size of limits.sizes)
      if (!offers.some((one) => one.size === size && one.price !== null))
        return yield* refuse(
          `${name} has no size ${size} with a known price. Choose from: ${offers.flatMap((one) => (one.price === null ? [] : [one.size])).join(", ")}.`,
        );
    const whose = yield* whoseAre(ports, names ?? []);
    // A new workspace with an old name is another one, and nobody would notice that its maximum is gone.
    const old = (yield* budgets.caps).find((cap) =>
      whose.some((one) => one.name === cap.name && one.workspace !== cap.workspace),
    );
    if (old !== undefined)
      return yield* refuse(
        `The maximum of ${old.name} is from an earlier workspace with that name. Set it again with \`roamspace cloud budget --total <amount> --for ${old.name}\`, or end it with \`--total none\`.`,
      );
    yield* budgets.allow(name, now, whose.map((one): Policy => ({ ...one, ...limits })));
  });
  const setTotal: WorkspaceMachine["Service"]["setTotal"] = Effect.fn("WorkspaceMachine.setTotal")(
    function* (names, month) {
      const ports = yield* built;
      const budgets = budgetsOf(ports);
      if (month === null) return yield* budgets.uncap(names);
      const whose = yield* whoseAre(ports, names ?? []);
      yield* budgets.cap(whose.map((one): Cap => ({ ...one, month })));
    },
  );
  const totals = Effect.gen(function* () {
    const budgets = budgetsOf(yield* built);
    const now = yield* Clock.currentTimeMillis;
    return yield* Effect.forEach(yield* budgets.caps, (cap) =>
      Effect.map(budgets.total(cap.workspace), (known) => ({ ...cap, spent: known?.at(now) ?? 0 })),
    );
  });
  const makeKey = Effect.gen(function* () {
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "roamspace-" });
    const file = path.join(folder, "id");
    const args = ["-q", "-t", "ed25519", "-N", "", "-C", "roamspace", "-f", file];
    const { code, stderr } = yield* runner.run({ command: "ssh-keygen", args });
    if (code !== 0) return yield* new WorkspaceSetupError({ detail: stderr.trim() });
    return {
      key: yield* fs.readFileString(file),
      publicKey: (yield* fs.readFileString(`${file}.pub`)).trim(),
    };
  }).pipe(Effect.scoped, Effect.mapError(failed("Could not make an SSH key.")));

  /** What a provider's machine needs to set itself up, and how to ask for one. */
  const fromCloud = Effect.fn("WorkspaceMachine.fromCloud")(function* (input: {
    readonly ports: Effect.Success<typeof built>;
    readonly cloud: string;
    readonly machine: string;
    readonly image: string;
    readonly size: string | undefined;
    readonly seconds: number;
    readonly publicKey: string;
  }) {
    const { machine, image, publicKey, size, seconds } = input;
    if (!isSea())
      return yield* new WorkspaceSetupError({
        detail: "This is not the packaged program, so another machine cannot get it.",
      });
    const { storage } = yield* configured;
    const cloud = yield* cloudOf(input.cloud);
    const records = Context.get(input.ports, WorkspaceRecords.WorkspaceRecords);
    // Without a key that reads only the images, the machine builds its own.
    const startSeconds = Math.floor((2 * PREPARED_WITHIN_MS) / 1000);
    const images = imagesOnly(storage, yield* Clock.currentTimeMillis, startSeconds);
    const saveKey = yield* fs
      .readFileString(files.saveKey)
      .pipe(Effect.mapError(failed(`Could not read ${files.saveKey}.`)));
    const invite = yield* Schema.encodeEffect(Schema.fromJsonString(MachineInvite))({
      rented: true,
      // It gets no other access to the bucket than the images.
      storage: {
        endpoint: "https://none.invalid",
        bucket: "none",
        prefix: "none",
        region: "none",
        accessKeyId: "none",
        secretAccessKey: "none",
      },
      saveKey: "none",
      login: null,
      dns: [],
      taken: [],
      ...(images === undefined
        ? {}
        : { images: { storage: images, key: WorkspaceSaves.imagesKey(saveKey) } }),
    }).pipe(Effect.mapError(failed("Could not prepare the machine.")));
    const boot = bootScript({
      image: image,
      tag: localImage(image).tag,
      program: {
        url:
          process.env.ROAMSPACE_PROGRAM_URL ??
          `https://github.com/rhernaus/roamspace/releases/download/v${packageJson.version}/roamspace-linux-x64`,
        sha256: NodeCrypto.createHash("sha256")
          .update(NodeFS.readFileSync(process.execPath))
          .digest("hex"),
      },
      reportLink: yield* records.reportLink(machine, startSeconds),
      invite,
      publicKey,
    });
    return cloud.create({ name: machine, size, seconds, boot });
  });

  const burst: WorkspaceMachine["Service"]["burst"] = Effect.fn("WorkspaceMachine.burst")(
    function* (input) {
      const { name } = input;
      const refuse = (detail: string) => new WorkspaceSetupError({ detail });
      const cloudName = yield* cloudNamed(input.cloud);
      const problem = cloudName === OWN ? null : yield* cannotReport;
      if (problem !== null) return yield* refuse(problem);
      // After that, because it can have given the storage its address.
      const ports = yield* built;
      const workspaces = Context.get(ports, WorkspaceHost.WorkspaceHost);
      if (input.agent !== undefined && cloudName !== OWN && CLOUDS[cloudName]?.ownerOnly !== null)
        return yield* refuse(`Agents cannot rent from ${cloudName}.`);
      const { record, owned } = yield* workspaces.status(name);
      if (record === undefined) return yield* refuse("The storage cannot be reached.");
      if (record?.state !== "active" || !owned)
        return yield* refuse(
          record?.state === "active"
            ? `${name} is on ${record.machine}. Run this there.`
            : `${name} does not run here. Start it first with \`roamspace start ${name}\`.`,
        );
      yield* workspaces.mustBeChosen(name, record);

      const now = yield* Clock.currentTimeMillis;
      const seconds = input.hours * 3600;
      const machine = `roamspace-${NodeCrypto.randomBytes(4).toString("hex")}`;
      const { key, publicKey } = yield* makeKey;
      const asked: Omit<Rental, "label"> = {
        name,
        workspace: record.workspace,
        machine,
        cloud: cloudName,
        id: null,
        until: now + seconds * 1000,
        startBy: now + (cloudName === OWN ? ASKED_WITHIN_MS : PREPARED_WITHIN_MS),
        idleMs: input.idleMinutes * 60_000,
        access: null,
        ending: false,
        stop: false,
        seenAt: now,
        problem: null,
        ...(input.size === undefined ? {} : { size: input.size }),
        ...(input.agent === undefined ? {} : { agent: { ...input.agent, from: now } }),
      };
      const create =
        cloudName === OWN
          ? Effect.as(
              ownOf(ports).create(input.size!, {
                ...{ machine, name, image: record.image, publicKey },
                ...{ until: asked.until, idleMinutes: input.idleMinutes },
              }),
              { id: machine, seconds },
            )
          : yield* fromCloud({
              ...{ ports, cloud: cloudName, machine, image: record.image },
              ...{ size: input.size, seconds, publicKey },
            });
      // Before it exists, so that the service finds it if this command dies.
      const rental = yield* rentalFiles.add(asked, input.another !== false);
      if (rental === undefined) return yield* refuse(`${name} has ${input.size} already.`);
      // Whoever ends it from now on finds the file.
      if (input.onFile?.() === false) {
        yield* rentalFiles.forget(rental);
        return yield* refuse("It was ended before it was there.");
      }
      return yield* Rentals.rent(
        yield* rentalPorts(ports, cloudName),
        rental,
        { seconds, create },
        key,
        input.tell,
      );
    },
  );

  const lending = load(files.lending, LendingFile);
  const lenderOf = (ports: Effect.Success<typeof built>) => {
    const containers = Context.get(ports, WorkspaceContainers.WorkspaceContainers);
    const workspaces = Context.get(ports, WorkspaceHost.WorkspaceHost);
    const host = NodeOS.hostname();
    return makeLender({
      host,
      lending,
      pool: poolOf(ports),
      kept: containers.lent,
      prepare: ({ image }) => workspaces.fetch(image),
      start: ({ machine, image, publicKey, idleMinutes }, { address, seconds, memoryGb }) =>
        containers.lend({
          ...{ machine, image, publicKey, idleMinutes, host, address, seconds },
          memoryBytes: memoryGb * 1024 ** 3,
        }),
      end: containers.endLent,
      load: Effect.sync(() => {
        const cpus = NodeOS.availableParallelism();
        const [busy = 0, five = 0, fifteen = 0] = NodeOS.loadavg();
        let waiting = 100;
        try {
          const pressure = NodeFS.readFileSync("/proc/pressure/cpu", "utf8");
          waiting = Number(/^some .*avg60=([\d.]+)/mu.exec(pressure)?.[1] ?? 0);
        } catch {}
        const [total, free] = [NodeOS.totalmem(), NodeOS.freemem()].map((bytes) => bytes / 1024 ** 3) as [number, number];
        return {
          cpus,
          load: [busy, five, fifteen] as const,
          memory: { total: Math.round(total), used: Math.round(total - free) },
          memoryGb: Math.floor(Math.min(total / 2, free)),
          // As in `away`: that much work, and it has to wait for a CPU often.
          overloaded: busy >= cpus && waiting >= 25,
        };
      }),
    });
  };
  const lend: WorkspaceMachine["Service"]["lend"] = Effect.fn("WorkspaceMachine.lend")(
    function* (asked) {
      yield* configured;
      const name = NodeOS.hostname();
      if (!/^(?!rented-)\w[\w.-]{0,39}$/u.test(name))
        return yield* new WorkspaceSetupError({
          detail: `Agents cannot name this machine, because it is called ${name}. Use up to 40 letters, digits, dots and dashes, and not \`rented-\` at the start.`,
        });
      const address =
        asked ??
        (yield* runner.run({ command: "tailscale", args: ["ip", "-4"], timeout: "10 seconds" }).pipe(
          Effect.map(({ code, stdout }) => (code === 0 ? stdout.trim().split("\n")[0] : undefined)),
          Effect.orElseSucceed(() => undefined),
        ));
      const refuse = (detail: string) => new WorkspaceSetupError({ detail });
      if (!address)
        return yield* refuse(
          "This machine is not on Tailscale. Name one of its addresses that your other machines can reach, with --address.",
        );
      const known = Object.values(NodeOS.networkInterfaces()).flatMap((all) => all ?? []);
      if (!NodeNet.isIPv4(address) || !known.some((one) => one.address === address))
        return yield* refuse(`${address} is not an IPv4 address of this machine.`);
      yield* store(files.lending, LendingFile, { address });
      return address;
    },
  );
  const stopLending = Effect.gen(function* () {
    // First, so that nothing new starts, whatever happens after this.
    yield* fs
      .remove(files.lending, { force: true })
      .pipe(Effect.mapError(failed(`Could not remove ${files.lending}.`)));
    // It deletes the containers. Without it, they end by themselves.
    const hasService = (yield* Effect.result(ensureService))._tag === "Success";
    const ports = yield* built;
    const containers = Context.get(ports, WorkspaceContainers.WorkspaceContainers);
    yield* poolOf(ports).change(NodeOS.hostname(), () => undefined);
    for (let attempt = 0; attempt < 150; attempt += 1) {
      if ((yield* containers.lent).length === 0) return true;
      if (!hasService) return false;
      yield* Effect.sleep("2 seconds");
    }
    return false;
  });
  const lenders: WorkspaceMachine["Service"]["lenders"] = Effect.gen(function* () {
    const known = yield* Effect.orElseSucceed(poolOf(yield* built).read, () => ({ lenders: {} as Record<string, Lender> }));
    // Also one that is off for days: `status` has to say that. One that stops lending takes itself out.
    const all = Object.entries(known.lenders);
    const here = NodeOS.hostname();
    return (yield* lending) === undefined || all.some(([name]) => name === here) ? all : [...all, [here, undefined]];
  });

  const problemFile = (name: string) => path.join(files.workspaces, name, "problem.json");
  const problem = (name: string) =>
    load(problemFile(name), Problem).pipe(
      Effect.map((stored) => ({ ...(stored?.detail === undefined ? {} : { saves: stored.detail }), ...(stored?.docker === undefined ? {} : { docker: stored.docker }) })),
      Effect.orElseSucceed(() => ({})),
    );

  const checkedFile = (name: string) => path.join(files.workspaces, name, "checked.json");
  const lastCheck = (name: string) => Effect.orElseSucceed(load(checkedFile(name), Checked), () => undefined);

  const saveNow = Effect.fn("WorkspaceMachine.saveNow")(function* (name: string) {
    yield* ensureService;
    const id = yield* saveAsks.ask(name).pipe(Effect.mapError(failed("Could not ask the service.")));
    return { hear: saveAsks.hear(name, id), forget: saveAsks.forget(name, id) };
  });

  const look = Effect.fn("WorkspaceMachine.look")(function* (workspace: WorkspaceHost.WorkspaceStatus) {
    const { name, record, owned } = workspace;
    const asked = owned && record ? yield* restartAsks.read(name) : undefined;
    // Someone can have restarted it meanwhile.
    const restart = asked?.epoch === record?.epoch ? asked : undefined;
    const wrong = wrongWith(workspace, { ...(yield* problem(name)), restart: restart?.problem }, yield* Clock.currentTimeMillis);
    const onlyT3 = restart?.onlyT3 === true;
    const waits =
      restart !== undefined && isOpen(restart)
        ? { here: `${waitsNow(undefined, onlyT3)}.${restart.waits === undefined ? "" : ` Now: ${restart.waits}`}`, there: waitsNow(restart.brief, onlyT3), onlyT3 }
        : undefined;
    return { wrong, waits, isTakenBack: restart?.cancelled === true && restart.at !== undefined };
  });
  type Updating = Omit<NonNullable<Said["update"]>, "left" | "failed">;
  /** What this machine says to the others. With the titles of its threads for the workspace `reader`, which never go in the storage. */
  const sayOf = Effect.fn("WorkspaceMachine.sayOf")(function* (workspaces: ReadonlyArray<WorkspaceHost.WorkspaceStatus>, update: Updating | undefined, reader?: string) {
    const now = yield* Clock.currentTimeMillis;
    const looked = yield* Effect.forEach(workspaces, (one) => Effect.map(look(one), (found) => ({ about: one.name, ...found })));
    return {
      at: now,
      version: packageJson.version,
      problems: [
        ...looked.flatMap(({ about, wrong }) => wrong.map(({ what }) => ({ about, what }))),
        ...(yield* rentalFiles.all).flatMap((one) => (problemOfRental(one, now) === null ? [] : [{ about: one.label, what: SAYS.extra }])),
      ],
      waits: looked.flatMap(({ about, waits }) => (waits === undefined ? [] : [{ about, what: about === reader ? waits.here.replace(/\.$/u, "") : waits.there }])),
      ...(update === undefined
        ? {}
        : {
            update: {
              ...update,
              // A restart of only T3 Code is never for an update.
              left: looked.flatMap(({ about, waits }) => (waits === undefined || waits.onlyT3 ? [] : [about])),
              failed: looked.flatMap(({ about, wrong, isTakenBack }) => (isTakenBack || wrong.some(({ what }) => what === SAYS.restart) ? [about] : [])),
            },
          }),
    } satisfies Said;
  });

  /** If it only gets all of this version with a restart. With `at`, once for that update, however it goes. */
  const askRestart = Effect.fn("WorkspaceMachine.askRestart")(function* (
    workspaces: Pick<WorkspaceHost.WorkspaceHost["Service"], "isOutdated">,
    status: WorkspaceHost.WorkspaceStatus,
    at?: number,
  ) {
    const { name, record } = status;
    if (!record || !(yield* workspaces.isOutdated(status))) return;
    const asked = yield* restartAsks.read(name);
    if (at !== undefined && asked?.at === at && asked.epoch === record.epoch) return;
    yield* restartAsks.ask(name, record.epoch, "update", { at }).pipe(Effect.mapError(failed("")));
  });

  /** Its answer has to say that it took the message. */
  const sendMessage = (address: string, text: string) =>
    HttpClient.execute(HttpClientRequest.bodyText(HttpClientRequest.post(address), text, "text/plain")).pipe(
      Effect.timeout("20 seconds"),
      Effect.mapError(() => new WorkspaceSetupError({ detail: "The message was not sent, because that address does not answer." })),
      Effect.filterOrFail(
        ({ status }) => status >= 200 && status < 300,
        ({ status }) => new WorkspaceSetupError({ detail: `The message was not sent. That address answered HTTP ${status}.` }),
      ),
      Effect.asVoid,
      Effect.provideContext(context),
    );
  const notifyAt = Effect.fn("WorkspaceMachine.notifyAt")(function* (address: string | null) {
    const wrong = address === null ? undefined : wrongAddress(address);
    if (wrong !== undefined) return yield* new WorkspaceSetupError({ detail: `Nothing changed. ${wrong}` });
    const ports = yield* built;
    if (address !== null) yield* Effect.mapError(sendMessage(address, MESSAGES.works), failed("Nothing changed."));
    yield* makeNotify(settingsOf(ports)).set(address);
  });

  const failedUpdate = Effect.orElseSucceed(load(files.update, Failed), () => undefined);
  const keepFailedUpdate = (what: Failed) => Effect.ignore(store(files.update, Failed, what));
  const updateTo = Effect.fn("WorkspaceMachine.updateTo")(function* (version: string) {
    if (executable === null) return yield* new UpdateError({ what: "byHand", detail: "This runs from its source, so there is nothing to update. Use `git pull`." });
    if (isNewer(version, packageJson.version))
      yield* Effect.tryPromise({
        try: () => install(version, executable),
        catch: (cause) => {
          const { code, message } = cause as NodeJS.ErrnoException;
          return new UpdateError({ what: ["EACCES", "EPERM", "EROFS"].includes(code ?? "") ? "byHand" : "download", detail: `Not updated. ${message}` });
        },
      });
    // The new program, because only that knows what it needs, such as a newer server for the storage. It restarts the service. If that
    // asked for this, it ends here, and systemd goes on.
    yield* runner.run({ command: "sh", args: ["-c", `${command} refresh`], timeout: "1 hour" }).pipe(
      Effect.flatMap(({ code, stdout, stderr }) => (code === 0 ? Effect.void : Effect.fail(new Error((stderr.trim() || stdout.trim()).slice(-600))))),
      Effect.mapError(({ message }) => new UpdateError({ what: "start", detail: `This machine has ${version}, but the update is not finished. ${message}` })),
    );
  });

  const restarts: WorkspaceMachine["Service"]["restarts"] = Effect.fn("WorkspaceMachine.restarts")(function* (isNew) {
    const workspaces = yield* host;
    const found: Array<Asked> = [];
    for (const name of yield* workspaces.local) {
      const status = yield* workspaces.status(name);
      const { record, owned, silence } = status;
      if (record === undefined) return yield* new WorkspaceSetupError({ detail: silence ?? "The storage does not answer." });
      if (!owned || record?.state !== "active") continue;
      if (isNew) yield* askRestart(workspaces, status);
      const asked = yield* restartAsks.read(name);
      const restart = asked?.onlyT3 === true ? undefined : asked;
      if (isNew && !isOpen(restart)) continue;
      const problem = restart?.cancelled === true ? TAKEN_BACK : restart?.problem;
      found.push({ name, isDone: restart === undefined, ...(restart?.waits === undefined ? {} : { waits: restart.waits }), ...(problem === undefined ? {} : { problem }) });
    }
    if (isNew && found.length > 0) yield* ensureService;
    return found;
  });

  const cancelRestart: WorkspaceMachine["Service"]["cancelRestart"] = (name, epoch) =>
    restartAsks.cancel(name, epoch).pipe(Effect.mapError(({ message }) => new WorkspaceSetupError({ detail: message })));

  /** Containers that are in it already get the limit at once. */
  const limitMemory = Effect.gen(function* () {
    const unit = path.join(NodeOS.homedir(), ".config/systemd/user", WorkspaceContainers.SLICE);
    if ((yield* Effect.orElseSucceed(fs.readFileString(unit), () => "")) === SLICE_UNIT) return;
    yield* storeText(unit, SLICE_UNIT);
    yield* succeeds(["systemctl", "--user", "daemon-reload"]);
  });

  const run = Effect.gen(function* () {
    const ports = yield* built;
    const workspaces = Context.get(ports, WorkspaceHost.WorkspaceHost);
    yield* Effect.catch(limitMemory, (error) => Effect.logWarning(error.message));
    yield* Effect.gen(function* () {
      const images: Array<string> = [];
      for (const name of yield* workspaces.local) {
        const { record } = yield* workspaces.status(name);
        // The storage does not answer, so nobody can tell what this one needs.
        if (record === undefined) return;
        if (record !== null) images.push(record.image);
      }
      const gone = yield* Context.get(ports, WorkspaceContainers.WorkspaceContainers).tidy(images);
      if (gone.length > 0) yield* Effect.logInfo("Images of older versions deleted", { images: gone.join(", ") });
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning(cause)),
      Effect.andThen(Effect.sleep(TIDY_EVERY)),
      Effect.forever,
      Effect.forkDetach,
    );
    interface Progress extends SaveProgress {
      stepping: boolean;
      savingSince: number | null;
      /** Why old saves are still there. */
      old: string | null;
      /** What the weekly check found. */
      checked: string | null;
      lastSave: WorkspaceHost.Saved | undefined;
      failures: number;
      retryAt: number;
      reported: string | null | undefined;
      /** What is wrong with its saves. The workspace itself hears that apart from what is wrong with its Docker. */
      saves: string | null;
      /** The workspace works, but not all of it. */
      docker: string | null;
      tendingDocker: boolean;
      restarting: boolean;
      prepared: boolean;
    }
    const together = (...problems: ReadonlyArray<string | null>) => problems.filter((text) => text !== null).join(" ") || null;
    const progress = new Map<string, Progress>();

    const report = Effect.fn("WorkspaceMachine.report")(function* (
      name: string,
      state: Progress,
      problem: string | null,
    ) {
      const { docker } = state;
      const saves = (state.saves = together(problem, state.checked, state.old));
      const detail = together(saves, docker);
      if (state.reported === detail) return;
      state.reported = detail;
      if (detail === null) return yield* Effect.ignore(fs.remove(problemFile(name)));
      yield* Effect.logWarning("Workspace needs attention", { name, detail });
      yield* Effect.ignore(store(problemFile(name), Problem, { ...(saves === null ? {} : { detail: saves }), ...(docker === null ? {} : { docker }) }));
    });

    /** For whoever waits for a save, unless one is under way: that one answers. */
    const cannotSave = Effect.fn("WorkspaceMachine.cannotSave")(function* (
      name: string,
      state: Progress,
      problem: string,
    ) {
      if (state.savingSince !== null) return;
      yield* saveAsks.answer(name, yield* saveAsks.pending(name), { until: 0, problem });
    });

    /** What to tell whoever waits for it. */
    const save = Effect.fn("WorkspaceMachine.save")(function* (
      name: string,
      state: Progress,
      runs: WorkspaceHost.WorkspaceWork,
      note: string | undefined,
    ) {
      const result = yield* Effect.result(workspaces.save(name, note));
      const now = yield* Clock.currentTimeMillis;
      if (result._tag === "Failure") {
        // A restart or an image change here. The next step saves the new copy.
        if (
          result.failure._tag === "WorkspaceRefusedError" &&
          result.failure.reason !== "local-state" &&
          result.failure.reason !== "moved"
        )
          return { until: 0, problem: result.failure.message };
        state.failures += 1;
        state.retryAt = now + Math.min(SAVE_RETRY_MAX_MS, 10_000 * 2 ** state.failures);
        yield* report(name, state, result.failure.message);
        return { until: 0, problem: result.failure.message };
      }
      Object.assign(state, { savedAt: now, failures: 0, retryAt: 0, lastSave: result.success });
      // A turn that was running is saved again when it ends.
      if (runs.busy === 0) state.savedRuns = runs.total;
      yield* Effect.logInfo("Workspace saved", { name, snapshot: result.success.id.slice(0, 12) });
      yield* report(name, state, null);
      return { until: result.success.at, problem: null, save: result.success.id, ...(note === undefined ? {} : { note }) };
    });

    /** What each workspace knows of this service. */
    const told = new Map<string, string>();
    const tell = Effect.fnUntraced(function* (name: string, what: "version" | "save", text: string) {
      if (told.get(`${name} ${what}`) === text) return;
      yield* Effect.ignore(asks.tell(name, what, text));
      told.set(`${name} ${what}`, text);
    });
    /** Apart from a step, because getting Docker can take minutes. Work and saves go on meanwhile. */
    const tendDocker = (name: string, state: Progress) =>
      Effect.match(workspaces.docker(name), { onSuccess: (how) => ({ how, problem: null }), onFailure: ({ message }) => ({ how: "", problem: message.replaceAll("\n", " ") }) }).pipe(
        Effect.flatMap(({ how, problem }) => {
          state.docker = problem === null ? null : `Docker does not work in it. ${problem}`;
          return Effect.ignore(asks.tell(name, "docker", problem === null ? how : `Docker does not work in this workspace. ${problem}`));
        }),
        Effect.catchCause((cause) => Effect.logWarning(cause)),
        Effect.ensuring(Effect.sync(() => (state.tendingDocker = false))),
      );
    const startOne = yield* Semaphore.make(1);
    /** An update can bring a new image. Then the next start does not wait for that, such as after a reboot, also if nobody asked for a restart. */
    const prepareNext = (name: string) =>
      workspaces.status(name).pipe(
        Effect.flatMap(({ record, owned }) => (owned && record?.state === "active" ? startOne.withPermits(1)(workspaces.prepareFor(name, record)) : Effect.void)),
        Effect.tapError(({ message }) => Effect.logWarning("The next start of a workspace is not prepared. This tries again in an hour", { name, detail: message })),
        Effect.retry(Schedule.spaced("1 hour")),
      );
    const step = Effect.fn("WorkspaceMachine.step")(function* (name: string, state: Progress) {
      const now = yield* Clock.currentTimeMillis;
      const supervised = yield* Effect.annotateLogs(workspaces.supervise(name), { name });
      yield* tell(name, "version", packageJson.version);
      // Until when the last save has the work, in seconds, and what is wrong with its saves.
      if (state.lastSave !== undefined || state.saves) yield* tell(name, "save", `${Math.floor((state.lastSave?.at ?? 0) / 1000)}\n${state.saves ?? ""}`);
      const cannot = (detail: string) =>
        Effect.andThen(cannotSave(name, state, detail), report(name, state, detail));
      if (supervised === "offline")
        return yield* cannot(
          "The storage cannot be reached. Work continues, but nothing is saved.",
        );
      if (supervised === "storage-refused")
        return yield* cannot(
          "The storage refuses this machine's credentials. Work continues, but nothing is saved. Run `roamspace setup` with new ones.",
        );
      if (supervised === "record-missing")
        return yield* cannot("Its ownership record is gone from the storage.");
      if (supervised === "fenced" || supervised === "released" || supervised === "not-here") {
        state.savedAt = 0;
        state.lastSave = undefined;
        state.savedRuns = -1;
        state.docker = null;
        yield* cannotSave(name, state, "It does not run here anymore.");
        return yield* report(name, state, null);
      }
      if (supervised === "started") yield* Effect.logInfo("Workspace started", { name });
      if (!state.tendingDocker) {
        state.tendingDocker = true;
        yield* Effect.forkDetach(tendDocker(name, state));
      }
      // Only once it runs. Its start prepares the same.
      if (!state.prepared) {
        state.prepared = true;
        yield* Effect.forkDetach(prepareNext(name));
      }
      if (!state.restarting && isOpen(yield* restartAsks.read(name))) {
        state.restarting = true;
        yield* Effect.forkDetach(
          Effect.ensuring(
            restartAsks.carryOut(workspaces, name, startOne.withPermits(1)),
            Effect.sync(() => (state.restarting = false)),
          ),
        );
      }
      if (state.savingSince === null && state.failures === 0)
        yield* report(name, state, null);
      if (state.savingSince !== null) {
        if (now - state.savingSince > SLOW_SAVE_MS)
          yield* report(name, state, "A save, or deleting old ones, has taken more than 15 minutes.");
        return;
      }
      const asked = yield* saveAsks.pending(name);
      if (now < state.retryAt && asked.length === 0) return;
      const runs = yield* workspaces.runs(name);
      if (asked.length === 0 && !isSaveDue(state, runs, now)) return;
      // Deleting old saves can have begun meanwhile.
      if (state.savingSince !== null) return;
      state.savingSince = now;
      yield* Effect.forkDetach(
        saveAsks.noteOf(name, asked).pipe(
          Effect.flatMap((note) => save(name, state, runs, note)),
          Effect.flatMap((answer) => saveAsks.answer(name, asked, answer)),
          Effect.ensuring(
            Effect.sync(() => {
              state.savingSince = null;
            }),
          ),
        ),
      );
    });

    const thinning = makeThinning({
      policy: policyOf(ports).read,
      names: workspaces.local,
      thin: workspaces.thin,
      alone: Effect.fnUntraced(function* (name: string, work: Effect.Effect<void>) {
        // Restic cannot save meanwhile. A save mostly takes seconds.
        for (let seconds = 0; seconds < 120; seconds += 1) {
          const state = progress.get(name);
          if (state !== undefined && state.savingSince === null) {
            state.savingSince = yield* Clock.currentTimeMillis;
            yield* Effect.ensuring(work, Effect.sync(() => (state.savingSince = null)));
            return true;
          }
          yield* Effect.sleep("1 second");
        }
        return false;
      }),
      report: (name, problem) =>
        Effect.sync(() => {
          const state = progress.get(name);
          if (state !== undefined) state.old = problem;
        }),
    });
    const checking = makeChecking({
      names: workspaces.local,
      last: lastCheck,
      keep: (name, checked) => Effect.ignore(checked === undefined ? fs.remove(checkedFile(name)) : store(checkedFile(name), Checked, checked)),
      check: workspaces.check,
      report: (name, problem) =>
        Effect.sync(() => {
          const state = progress.get(name);
          if (state !== undefined) state.checked = problem;
        }),
    });
    // One after the other: a check would take what is being deleted for damage.
    yield* Effect.sleep(THIN_FIRST).pipe(
      Effect.andThen(
        thinning.pipe(
          Effect.catchCause((cause) => Effect.logWarning(cause)),
          Effect.andThen(checking),
          Effect.catchCause((cause) => Effect.logWarning(cause)),
          Effect.andThen(Effect.sleep(THIN_LOOK_EVERY)),
          Effect.forever,
        ),
      ),
      Effect.forkDetach,
    );

    let notFollowed = "";
    yield* follow.pipe(
      Effect.matchEffect({
        onSuccess: () => Effect.sync(() => void (notFollowed = "")),
        // Without the storage, each workspace says so itself.
        onFailure: ({ message }) => (message === notFollowed ? Effect.void : Effect.andThen(Effect.sync(() => void (notFollowed = message)), Effect.logInfo(`Could not look if the storage has another place. ${message}`))),
      }),
      Effect.catchCause((cause) => Effect.logWarning(cause)),
      Effect.andThen(Effect.sleep(FOLLOW_EVERY)),
      Effect.forever,
      Effect.forkDetach,
    );
    /** When to try again what failed. */
    const copyAgainAt = new Map<string, number>();
    const makeDue = Effect.gen(function* () {
      // One after the other, because each can be large.
      for (const [name, { state }] of Object.entries(yield* ownCopies)) {
        const now = yield* Clock.currentTimeMillis;
        if (now < (copyAgainAt.get(name) ?? 0) || !isDue(state, now)) continue;
        const made = yield* Effect.result(copy(name));
        const problem = made._tag === "Failure" ? made.failure.message : made.success.problem;
        if (problem === null) {
          yield* Effect.logInfo("A copy is up to date", { name, place: state.place });
          continue;
        }
        copyAgainAt.set(name, (yield* Clock.currentTimeMillis) + COPY_RETRY_MS);
        yield* Effect.logWarning(`The copy ${name} is not made, and this tries again in an hour. ${problem}`);
      }
    });
    yield* Effect.sleep(COPY_LOOK_EVERY).pipe(
      Effect.andThen(makeDue.pipe(Effect.catchCause((cause) => Effect.logWarning(cause)))),
      Effect.forever,
      Effect.forkDetach,
    );
    // The others do not know of one from before 0.33.0 yet.
    yield* Effect.gen(function* () {
      const list = copiesOf(ports);
      const all = yield* list.read;
      for (const [name, { state }] of Object.entries(yield* ownCopies)) if (all[name] === undefined) yield* list.set(name, state);
    }).pipe(Effect.retry(Schedule.spaced("1 minute")), Effect.ignore, Effect.forkDetach);

    // Agents hear it too if a copy is late or fails, also one that another machine makes.
    yield* Effect.gen(function* () {
      const all = Object.entries(yield* copiesOf(ports).read);
      const now = yield* Clock.currentTimeMillis;
      const wrong = all.flatMap(([name, state]) => wrongWithCopy(name, state, now) ?? []).join(" ");
      for (const name of yield* workspaces.local) yield* asks.tell(name, "copy", wrong.replaceAll("\n", " "));
    }).pipe(
      // Without the storage, they keep what they heard, and hear that nothing is saved.
      Effect.ignore,
      Effect.catchCause((cause) => Effect.logWarning(cause)),
      Effect.andThen(Effect.sleep(COPY_LOOK_EVERY)),
      Effect.forever,
      Effect.forkDetach,
    );

    // While the storage does not answer, each setting is still taken over when someone first reads it.
    yield* settle.pipe(Effect.retry(Schedule.spaced("1 minute")), Effect.ignore, Effect.forkDetach);
    const { name: here } = (yield* configured).machine;
    const machines = makeMachines(Context.get(ports, WorkspaceRecords.WorkspaceRecords));
    const wantedUpdate = makeWanted(Context.get(ports, WorkspaceRecords.WorkspaceRecords));
    let unsent = "";
    const watch = makeWatch({
      ...{ here, said: machines.read, all: workspaces.all },
      send: (address, text) =>
        sendMessage(address, text).pipe(
          Effect.tap(() => Effect.sync(() => void (unsent = ""))),
          Effect.tapError(({ message }) => (message === unsent ? Effect.void : Effect.andThen(Effect.logWarning(`${message} This tries again.`), Effect.sync(() => void (unsent = message))))),
        ),
      notify: makeNotify(settingsOf(ports)),
      load: Effect.orElseSucceed(load(files.notify, Kept), () => undefined),
      keep: (kept) => Effect.ignore(kept === undefined ? fs.remove(files.notify) : store(files.notify, Kept, kept)),
    });
    let last = { text: "", at: 0 };
    let unwritten = "";
    let updating: Updating | undefined;
    /** The update whose restarts it asked for, and the one that it tried itself. */
    let [handled, tried] = [0, { at: 0, again: 0 }];
    /** What it does now of the last update that someone asked for. Gives that, if this machine still has to get it. */
    const lookAtUpdate = Effect.fnUntraced(function* (found: ReadonlyArray<WorkspaceHost.WorkspaceStatus>) {
      const wanted = yield* wantedUpdate.read;
      const isBehind = wanted !== null && isNewer(wanted.version, packageJson.version);
      let failed = yield* failedUpdate;
      if (failed !== undefined && !isNewer(failed.to, packageJson.version)) {
        yield* Effect.ignore(fs.remove(files.update));
        failed = undefined;
      }
      // Not for a later version than someone asked to restart for.
      const restartAt = wanted?.restart === true && wanted.version === packageJson.version ? (wanted.restartAt ?? wanted.at) : undefined;
      if (restartAt !== undefined && handled !== restartAt) {
        yield* Effect.forEach(found, (one) => askRestart(workspaces, one, restartAt), { discard: true });
        // Without an answer about one of them, the next look asks again. It passes over those that were asked.
        if (found.every(({ record }) => record !== undefined)) handled = restartAt;
      }
      // One that failed earlier says nothing about this one.
      const isOld = isBehind && failed?.at !== wanted.at;
      updating =
        failed !== undefined && !isOld
          ? { at: wanted?.at ?? 0, to: failed.to, problem: FAILS[failed.what] }
          : wanted === null
            ? undefined
            : { at: wanted.at, to: wanted.version };
      return isBehind ? wanted : undefined;
    });
    yield* Effect.gen(function* () {
      const found = yield* Effect.forEach(yield* workspaces.local, workspaces.status);
      yield* watch(found);
      // After an update, once. If that fails, such as on a full disk, those workspaces count as outdated until it works.
      yield* Effect.catch(Context.get(ports, WorkspaceContainers.WorkspaceContainers).refresh, (error) => (error.message === unwritten ? Effect.void : Effect.logWarning((unwritten = error.message))));
      const wanted = yield* Effect.orElseSucceed(lookAtUpdate(found), () => undefined);
      const say = Effect.gen(function* () {
        // Podman does not always answer. Then the next look says it, and nobody hears that all is up to date.
        const outdated = (yield* Effect.filter(found, workspaces.isOutdated).pipe(Effect.retry({ times: 5, schedule: Schedule.spaced("2 seconds") }))).map(({ name }) => name);
        const mine = { ...(yield* sayOf(found, updating)), outdated };
        const text = JSON.stringify({ ...mine, at: 0, waits: mine.waits.map(({ about, what }) => [about, kindOf(what)]) });
        if (text === last.text && Math.abs(mine.at - last.at) < SAY_EVERY_MS) return;
        yield* machines.set(here, mine);
        last = { text, at: mine.at };
      });
      yield* say;
      const now = yield* Clock.currentTimeMillis;
      if (wanted === undefined || (tried.at === wanted.at && now < tried.again)) return;
      tried = { at: wanted.at, again: now + UPDATE_RETRY_MS };
      const { at, version: to } = wanted;
      yield* Effect.logInfo("This machine updates itself, as someone asked for all machines", { to });
      yield* updateTo(to).pipe(
        Effect.catch(({ what, detail }) =>
          Effect.logWarning("The update did not work, and this tries again in ten minutes", { to, detail }).pipe(
            Effect.andThen(keepFailedUpdate({ at, to, what, detail })),
            Effect.andThen(Effect.sync(() => (updating = { at, to, problem: FAILS[what] }))),
          ),
        ),
      );
      yield* say;
    }).pipe(
      // Without the storage, the others hear nothing, and say that.
      Effect.ignore,
      Effect.catchCause((cause) => Effect.logWarning(cause)),
      Effect.andThen(Effect.sleep(SAY_LOOK_EVERY)),
      Effect.forever,
      Effect.forkDetach,
    );
    /** For `roamspace status` in a workspace. */
    const answerOverview = (name: string, reply: (answer: Answer) => Effect.Effect<void>) =>
      Effect.gen(function* () {
        const [all, { workspaces: found, missing }, copies, lending, keeps] = yield* Effect.all(
          [machines.read, workspaces.all, copiesOf(ports).read, lenders, keeper],
          { concurrency: "unbounded" },
        );
        if (missing !== null) return yield* new WorkspaceSetupError({ detail: missing });
        const local = new Set(yield* workspaces.local);
        const mine = yield* sayOf(found.filter((one) => local.has(one.name)), updating, name);
        return overview({ all: { ...all, [here]: mine }, workspaces: found, copies, lenders: lending, keeper: keeps, now: mine.at });
      }).pipe(
        patient(reply),
        Effect.matchEffect({
          onSuccess: (text) => reply({ state: "done", text }),
          // Its message can name the storage.
          onFailure: () => reply({ state: "refused", text: "The user's storage does not answer now, so nobody can tell if all is well. Work goes on, but nothing is saved." }),
        }),
      );

    // The next machine then does not have to build it. Work on this one does not wait for that.
    const shared = new Set<string>();
    const shareImages = Effect.gen(function* () {
      const others = { ...(yield* peers), ...(yield* load(files.clouds, Clouds)) };
      if (Object.keys(others).length === 0) return;
      for (const name of yield* workspaces.local) {
        const { record, owned } = yield* workspaces.status(name);
        if (!record || !owned || shared.has(record.image)) continue;
        const result = yield* workspaces.shareImage(record.image);
        if (result === "not here yet") continue;
        if (result === "kept")
          yield* Effect.logInfo("The storage has a copy of the workspace image", { name });
        shared.add(record.image);
      }
    }).pipe(
      Effect.as(SHARE_IMAGES_EVERY_MS),
      // Each try exports the whole image.
      Effect.catch((error) => Effect.as(Effect.logWarning(error.message), SHARE_IMAGES_RETRY_MS)),
      Effect.flatMap((pause) => Effect.sleep(pause)),
      Effect.forever,
    );
    yield* Effect.forkDetach(shareImages);

    let lendingProblem = "";
    yield* lenderOf(ports).look.pipe(
      Effect.as(""),
      Effect.catch((error) => Effect.succeed(error.message)),
      Effect.catchCause((cause) => Effect.as(Effect.logWarning(cause), "")),
      Effect.flatMap((message) => {
        const known = message === lendingProblem;
        lendingProblem = message;
        return known || message === "" ? Effect.void : Effect.logWarning(message);
      }),
      Effect.andThen(Effect.sleep(SUPERVISE_EVERY)),
      Effect.forever,
      Effect.forkDetach,
    );

    const tending = new Set<string>();
    yield* Effect.ignore(endUnready(rentalFiles));
    const offersOf = yield* Cache.make({
      capacity: 10,
      // Agents can ask every second.
      timeToLive: "1 minute",
      // The region is only in the key, because prices differ between them.
      lookup: (key: string) => Effect.flatMap(cloudOf(key.split(" ")[0]!), (cloud) => cloud.offers),
    });
    const relay = relayOf(ports);
    const agentPorts: AgentPorts = {
      machine: NodeOS.hostname(),
      relay: relay.about,
      workspaces,
      rentals: rentalFiles.all,
      clouds: Effect.map(
        Effect.orElseSucceed(load(files.clouds, Clouds), () => undefined),
        (added) => forAgents(Object.keys(added ?? {})),
      ),
      offers: (name) =>
        Effect.flatMap(load(files.clouds, Clouds), (added) =>
          // Whoever stops waiting does not stop this, so that it is there the next time.
          Effect.flatMap(Effect.forkDetach(Cache.get(offersOf, `${name} ${added?.[name]?.region ?? ""}`)), Fiber.join),
        ),
      own: ownOf(ports).offers,
      getting: new Set(),
      stops: new Map(),
      budgets: budgetsOf(ports),
      cannotReport,
      approvals: makeApprovals(),
      chat: (name, thread) => workspaces.chat(name, thread, 1000),
      burst,
      isOpen: Rentals.makeDoor(fs, asks.folders).isOpen,
      stop: (rental) =>
        Rentals.stop({ files: rentalFiles, door: Rentals.makeDoor(fs, asks.folders) }, rental),
    };
    const updatePorts: UpdatePorts = {
      newest: Effect.tryPromise({ try: () => newest(), catch: (cause) => cause as Error }),
      said: machines.read,
      wanted: wantedUpdate.read,
      approvals: agentPorts.approvals,
      chat: agentPorts.chat,
      start: Effect.fnUntraced(function* (version, restart) {
        const line = `${command} update --all${restart ? " --restart" : ""} --yes --to ${version}`;
        const { code, stderr } = yield* runner.run({ command: "systemd-run", args: ["--user", "--collect", "--quiet", "--unit=roamspace-update", "sh", "-c", line], timeout: "1 minute" });
        if (code !== 0) return yield* new WorkspaceSetupError({ detail: `The update did not start. ${stderr.trim().slice(-400)}` });
      }),
    };
    const signInPorts: SignInPorts = {
      secrets: secretsOf(ports),
      workspace: (name) => Effect.map(whoseAre(ports, [name]), ([one]) => one!.workspace),
      fill: (name, screen, question) => workspaces.exec(name, ["/opt/roamspace/lib/fill", "ask", String(screen)], { stdin: question }),
      ...{ approvals: agentPorts.approvals, chat: agentPorts.chat, approved: new Map(), making: new Map(), chosen: new Map() },
    };
    const savedPorts: SavedPorts = {
      workspaces,
      save: Effect.fnUntraced(function* (name: string, note?: string) {
        const id = yield* saveAsks.ask(name, note);
        return yield* Effect.gen(function* () {
          for (;;) {
            const answer = yield* saveAsks.hear(name, id);
            if (answer !== undefined) return answer;
            yield* Effect.sleep("1 second");
          }
        }).pipe(Effect.ensuring(saveAsks.forget(name, id)));
      }),
      restart: (name, epoch, onlyT3) => restartAsks.ask(name, epoch, "agent", { onlyT3 }),
      cancel: restartAsks.cancel,
      out: (name) => asks.folders(name).out,
    };
    yield* Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const name of yield* workspaces.local)
        for (const old of yield* asks.left(name, now)) yield* workspaces.erase(old);
      yield* Effect.sleep("5 minutes");
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning(cause)),
      Effect.forever,
      Effect.forkDetach,
    );
    // Apart from the rest: a bucket that does not answer can hold this up for minutes.
    yield* relay.tidy.pipe(
      Effect.catchCause((cause) => Effect.logWarning(cause)),
      Effect.andThen(Effect.sleep("1 minute")),
      Effect.forever,
      Effect.forkDetach,
    );
    /** How many questions of a workspace are being answered. */
    const open = new Map<string, number>();
    const count = (name: string, change: number) => open.set(name, (open.get(name) ?? 0) + change);
    yield* Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const name of yield* workspaces.local)
        for (const { id, ask } of yield* asks.take(name, now)) {
          const reply = (answer: Answer) => asks.answer(name, id, answer);
          if ((open.get(name) ?? 0) >= MOST_QUESTIONS) {
            yield* reply({ state: "refused", text: "Too many questions at once. Try again." });
            continue;
          }
          count(name, 1);
          yield* Effect.forkDetach(
            Effect.ensuring(
              ask?.ask === "relay"
                ? relay.answer(name, ask, reply)
                : ask?.ask === "overview"
                  ? answerOverview(name, reply)
                  : ask?.ask === "update"
                    ? answerUpdate(updatePorts, name, ask, reply)
                  : ask !== null && SIGN_INS.has(ask.ask)
                    ? answerSignIn(signInPorts, name, ask, reply)
                  : ask !== null && SAVED.has(ask.ask)
                    ? answerSaved(savedPorts, name, id, ask, reply)
                    : answerAsk(agentPorts, name, ask, reply),
              Effect.sync(() => count(name, -1)),
            ),
          );
        }
      yield* Effect.sleep("1 second");
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning(cause)),
      Effect.forever,
      Effect.forkDetach,
    );
    return yield* Effect.gen(function* () {
      for (const rental of yield* rentalFiles.all) {
        if (tending.has(rental.machine)) continue;
        tending.add(rental.machine);
        yield* Effect.forkDetach(
          rentalPorts(ports, rental.cloud).pipe(
            Effect.flatMap((known) => Rentals.tend(known, rental)),
            Effect.catch((error) =>
              error.message === rental.problem
                ? Effect.void
                : Effect.andThen(
                    Effect.logWarning(error.message, { rented: rental.machine }),
                    Effect.ignore(rentalFiles.change(rental, { problem: error.message })),
                  ),
            ),
            Effect.ensuring(Effect.sync(() => tending.delete(rental.machine))),
          ),
        );
      }
      for (const name of yield* workspaces.local) {
        const state: Progress = progress.get(name) ?? {
          stepping: false,
          savingSince: null,
          old: null,
          checked: (yield* lastCheck(name))?.problem ?? null,
          lastSave: undefined,
          savedRuns: -1,
          savedAt: 0,
          failures: 0,
          retryAt: 0,
          reported: undefined,
          saves: null,
          docker: null,
          tendingDocker: false,
          restarting: false,
          prepared: false,
        };
        progress.set(name, state);
        // A start or a stop can outlast the interval.
        if (state.stepping) continue;
        state.stepping = true;
        // One workspace's trouble must not hold up the others.
        yield* Effect.forkDetach(
          step(name, state).pipe(
            Effect.catch((error) =>
              Effect.andThen(cannotSave(name, state, error.message), report(name, state, error.message)),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                state.stepping = false;
              }),
            ),
          ),
        );
      }
      yield* Effect.sleep(SUPERVISE_EVERY);
    }).pipe(Effect.forever);
  });

  const lacks = Effect.gen(function* () {
    const { machine } = yield* configured;
    return failsIn(judgeWorkspaces(yield* needsWith(machine.engine)));
  });

  const facts = Effect.gen(function* () {
    const enrolled = yield* load(files.machine, Machine);
    const needs = yield* needsWith(enrolled?.engine);
    const says = (command: string, ...args: ReadonlyArray<string>) =>
      runner.run({ command, args, timeout: "20 seconds" }).pipe(
        Effect.map(({ code, stdout }) => (code === 0 ? stdout.trim() : "")),
        Effect.orElseSucceed(() => ""),
      );
    const isDocker = needs.engine === "Docker";
    const [engine, ...prefix] = enrolled?.engine ?? [needs.engine.toLowerCase()];
    // Images, and what containers write outside their workspace, can be on another disk.
    const store = yield* says(engine!, ...prefix, "info", "-f", isDocker ? "{{.DockerRootDir}}" : "{{.Store.GraphRoot}}");
    const { disk } = yield* contents;
    const disks = new Map<string, { at: string; free: number; has: Array<"workspaces" | "images" | "settings" | "storage"> }>();
    // It can be a link to another disk.
    const keeps = enrolled !== undefined && (yield* keptHere) !== undefined;
    for (const [folder, what] of [[there(files.workspaces), "workspaces"], [store, "images"], [there(root), "settings"], [keeps ? there(files.ownStorage) : "", "storage"]] as const) {
      if (folder === "") continue;
      const found = yield* Effect.option(disk(folder));
      if (found._tag === "None") continue; // this user may not look there
      const { id, at, free } = found.value;
      const known = disks.get(id);
      if (known === undefined) disks.set(id, { at, free, has: [what] });
      else known.has.push(what);
    }
    const runs = enrolled === undefined || (yield* Effect.flatMap(host, (workspaces) => workspaces.local)).length > 0 || (yield* lending) === undefined;
    const clock = yield* Effect.tryPromise(async () => {
      const began = Date.now();
      const { headers } = await fetch("https://www.cloudflare.com", { method: "HEAD", signal: AbortSignal.timeout(10_000) });
      return (Date.parse(headers.get("date") ?? "") - (began + Date.now()) / 2) / 1000;
    }).pipe(Effect.orElseSucceed(() => undefined));
    const silence =
      enrolled === undefined
        ? undefined
        : yield* Effect.match(Context.get(yield* built, WorkspaceRecords.WorkspaceRecords).names, {
            onSuccess: () => undefined,
            onFailure: ({ message, rejected }) =>
              rejected ? message : `${message} Is this machine online? If another machine of yours keeps the storage, that one has to be on, and Tailscale has to work on both.`,
          });
    const user = process.getuid?.() ?? 1000;
    return {
      ...needs,
      silence,
      service: enrolled === undefined ? undefined : yield* succeeds(["systemctl", "--user", "is-active", SERVICE]),
      storage:
        keeps ? yield* succeeds(["systemctl", "--user", "is-active", STORAGE_SERVICE]) : undefined,
      watches: numberIn("/proc/sys/fs/inotify/max_user_watches"),
      instances: numberIn("/proc/sys/fs/inotify/max_user_instances"),
      // Docker's own daemon divides them.
      controllers: isDocker ? "memory" : textIn(`/sys/fs/cgroup/user.slice/user-${user}.slice/user@${user}.service/cgroup.controllers`),
      disks: [...disks.values()],
      direct: isDirect(`${files.workspaces}.btrfs`),
      ...memory(),
      clock: clock === undefined || Number.isNaN(clock) ? undefined : clock,
      runs,
    };
  });

  const lacksFor = Effect.fn("WorkspaceMachine.lacksFor")(function* (name: string) {
    const now = yield* facts;
    const fails = (comes?: number) =>
      // A start also starts the service.
      judge({ ...now, runs: true, service: undefined, comes }).flatMap(({ state, about, detail }) => (state === "fail" ? [`${about}. ${detail}`] : []));
    const without = fails();
    if (without.length > 0) return without;
    // Only a machine that can read the save knows how large it is.
    const workspaces = yield* host;
    const most = yield* workspaces.weighMost(name);
    // Mostly there is room for all of it. Else it counts what an old copy has already, for which restic reads all of that.
    return most !== undefined && fails(most).length === 0 ? [] : fails(yield* workspaces.weigh(name));
  });

  return WorkspaceMachine.of({
    setup,
    planDisk,
    makeDisk,
    invite,
    host,
    prepareImage,
    name: Effect.map(configured, ({ machine }) => machine.name),
    peers,
    addPeer,
    known,
    keeper,
    replaceKey,
    forgetMachine,
    copy,
    makePrimary,
    ownCopy: (name) => Effect.map(ownCopy(name), ({ state }) => state),
    afterLoss,
    replaceLost,
    follow,
    removeCopy,
    ownCopies: Effect.map(ownCopies, (all) => Object.fromEntries(Object.entries(all).map(([name, { state }]) => [name, state]))),
    main,
    copies: Effect.flatMap(built, (ports) => copiesOf(ports).read),
    ...{ moveSaves, lastSaveIn, goOnIn },
    primaries: Effect.map(Effect.flatMap(Effect.flatMap(built, primariesOf), (all) => all.read), (all) => Object.fromEntries(Object.entries(all).map(([name, storage]) => [name, placeOf({ storage })]))),
    hasApiKeys: fs.readFileString(files.login).pipe(
      Effect.map((login) => /^\s*\w+\s*=\s*\S/mu.test(login)),
      Effect.orElseSucceed(() => false),
    ),
    notPublic,
    ensureService,
    run,
    problem,
    saveNow,
    restarts,
    cancelRestart,
    look,
    said,
    notifies: Effect.flatMap(built, (ports) => Effect.map(makeNotify(settingsOf(ports)).read, (settings) => settings?.address ?? null)),
    notifyAt,
    addCloud,
    cloudNamed,
    budgets: budgetAt,
    mayRent,
    setBudget,
    secrets: Effect.flatMap(built, secretsOf),
    whose: (names) => Effect.flatMap(built, (ports) => whoseAre(ports, names)),
    setTotal,
    totals,
    offers,
    burst,
    stopBurst: (rental) =>
      Rentals.stop({ files: rentalFiles, door: Rentals.makeDoor(fs, asks.folders) }, rental),
    lend,
    stopLending,
    lenders,
    storageSize: Effect.flatMap(built, (ports) => Context.get(ports, WorkspaceRecords.WorkspaceRecords).size),
    relay: Effect.map(built, relayOf),
    policy: Effect.map(built, policyOf),
    rentals: rentalFiles.all,
    command,
    lacks,
    lacksFor,
    facts,
    refresh,
    updateTo,
    askUpdate: (wanted) => Effect.flatMap(built, (ports) => makeWanted(Context.get(ports, WorkspaceRecords.WorkspaceRecords)).ask(wanted)),
    failedUpdate,
    keepFailedUpdate,
    executable,
    saveKeyFile: files.saveKey,
  });
});

export const layer = (options: { readonly home: string }) =>
  Layer.effect(WorkspaceMachine, make(options));
