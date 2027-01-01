import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { propose } from "./disk.ts";
import * as ProcessRunner from "./ProcessRunner.ts";
import * as T3 from "./t3.ts";

/** More events than one copy adds between two launches. */
const HISTORY_GAP = 1_000_000_000;

export class WorkspaceContentsError extends Schema.TaggedError<WorkspaceContentsError>()(
  "WorkspaceContentsError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface WorkspaceRuns {
  readonly busy: number;
  readonly total: number;
}

export interface Disk {
  /** The same for all folders on it, also in other subvolumes and mounts. */
  readonly id: string;
  /** Where it is mounted, to name it to people. */
  readonly at: string;
  /** In bytes. */
  readonly free: number;
}

/** Reads and copies a workspace's state directory from outside its container. */
export class WorkspaceContents extends Context.Service<
  WorkspaceContents,
  {
    readonly runs: (directory: string) => Effect.Effect<WorkspaceRuns, WorkspaceContentsError>;
    /** How many turns wait for an answer of the user. */
    readonly asking: (directory: string) => Effect.Effect<number, WorkspaceContentsError>;
    /** Work in the background that agents wait for, after their turn. */
    readonly awaited: (directory: string) => Effect.Effect<number, WorkspaceContentsError>;
    /** The threads that a stop would cut short. Without the turn that runs in `but`. */
    readonly work: (directory: string, but?: string) => Effect.Effect<T3.Work, WorkspaceContentsError>;
    /** The last messages of a thread. Empty if there is no such thread. */
    readonly chat: (
      directory: string,
      thread: string,
      most: number,
    ) => Effect.Effect<ReadonlyArray<T3.Said>, WorkspaceContentsError>;
    /** Fails when a restored T3 database is damaged. */
    readonly check: (directory: string) => Effect.Effect<void, WorkspaceContentsError>;
    /** Makes an empty subvolume for a workspace's disk. Fails where this user cannot make and delete those. */
    readonly create: (directory: string) => Effect.Effect<void, WorkspaceContentsError>;
    /** Fails if `create` would, in this folder. */
    readonly canCreate: (parent: string) => Effect.Effect<void, WorkspaceContentsError>;
    /** Which disk a folder is on. Fails if this user may not look there. */
    readonly disk: (directory: string) => Effect.Effect<Disk, WorkspaceContentsError>;
    /**
     * Where this user may delete subvolumes, a program in one workspace can delete those of others by their number,
     * without seeing them. Not if the folder that they are in cannot be written to.
     */
    readonly protect: (parent: string, open?: "open") => Effect.Effect<void, WorkspaceContentsError>;
    /** Copies everything at once, however much it is, while programs go on. As a loss of power at that moment would leave it. */
    readonly snapshot: (directory: string, target: string) => Effect.Effect<void, WorkspaceContentsError>;
    /** Fails if a snapshot misses something: it has an empty folder in place of a subvolume that was inside. */
    readonly mustBeWhole: (snapshot: string, asRoot?: ReadonlyArray<string>) => Effect.Effect<void, WorkspaceContentsError>;
    /**
     * How many bytes are free after these subvolumes are deleted: what they share with no other, such as an image. Undefined if
     * btrfs does not tell.
     */
    readonly frees: (directories: ReadonlyArray<string>, asRoot?: ReadonlyArray<string>) => Effect.Effect<number | undefined>;
    /** How many bytes are in a folder. Undefined if that takes too long to count, as with millions of files. */
    readonly measure: (directory: string, asRoot?: ReadonlyArray<string>) => Effect.Effect<number | undefined>;
    /** Deletes a subvolume at once. False if it is none, or if this user may not do that. */
    readonly drop: (directory: string) => Effect.Effect<boolean>;
    /**
     * Forgets a copy's T3 Connect link and Tailscale device. After a loss, the other machine may
     * still answer there. The environment's own key stays, so the relay recognises it when linked
     * again.
     */
    readonly forgetAddresses: (directory: string) => Effect.Effect<void, WorkspaceContentsError>;
    /**
     * Numbers the events of a copy that continues after a loss apart from those of every other
     * copy. Otherwise a device that saw the lost copy resumes in the middle of this one: it keeps
     * showing the lost turns and never shows the new ones. Only one claim wins each `epoch`, so
     * two copies made from the same save differ too.
     */
    readonly separateHistory: (
      directory: string,
      epoch: number,
    ) => Effect.Effect<void, WorkspaceContentsError>;
    /** Of a copy from an older save: its turns do not go on by themselves, such as with what broke the workspace. */
    readonly endTurns: (directory: string) => Effect.Effect<void, WorkspaceContentsError>;
    /**
     * Puts the pieces of the thread database together. btrfs writes each change in a new place, so after some days it is in more than
     * 100,000 pieces, and each save reads it one by one. Its contents and dates stay as they are, and T3 Code goes on.
     */
    readonly gather: (directory: string) => Effect.Effect<void, WorkspaceContentsError>;
    /** Forces a directory's files to disk. */
    readonly sync: (directory: string) => Effect.Effect<void, WorkspaceContentsError>;
  }
>()("roamspace/WorkspaceContents") {}

/** False if a link in the workspace leads out of it. The service would then touch this machine's own files. */
export const staysInside = (directory: string, file: string) => {
  try {
    const [root, folder] = [directory, NodePath.dirname(file)].map((one) => NodeFS.realpathSync(one)) as [string, string];
    return folder === root || folder.startsWith(`${root}${NodePath.sep}`);
  } catch (error) {
    // Then there is nothing to touch.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
};

const BTRFS = 0x9123683e;
/** What btrfs gives the top folder of each subvolume. */
const TOP = 256;
export const isOnBtrfs = (directory: string) => {
  try {
    return NodeFS.statfsSync(directory).type === BTRFS;
  } catch {
    return false;
  }
};
/** Of Linux on x64. It opens a folder only to ask about it, which needs no right to read it. */
const O_PATH = 0x200000;
const diskOf = (directory: string): Disk => {
  const { bavail, bsize } = NodeFS.statfsSync(directory);
  const file = NodeFS.openSync(directory, O_PATH);
  try {
    const mount = /^mnt_id:\s*(\d+)$/mu.exec(NodeFS.readFileSync(`/proc/self/fdinfo/${file}`, "utf8"))![1]!;
    const line = NodeFS.readFileSync("/proc/self/mountinfo", "utf8").split("\n").find((one) => one.startsWith(`${mount} `))!;
    const [, , id, , at] = line.split(" ");
    return { id: id!, at: at!.replace(/\\(\d{3})/gu, (_, code) => String.fromCharCode(parseInt(code, 8))), free: bavail * bsize };
  } finally {
    NodeFS.closeSync(file);
  }
};
const isSubvolume = (directory: string) => {
  const found = NodeFS.lstatSync(directory, { throwIfNoEntry: false });
  return found?.isDirectory() === true && found.ino === TOP && isOnBtrfs(directory);
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const database = (directory: string) => path.join(directory, ...T3.DATABASE);

  /** A workspace can put anything there. A pipe would hold up all others here, because this waits for it. */
  const isUsable = (directory: string, file: string) =>
    staysInside(directory, file) &&
    ["", "-wal", "-shm", "-journal"].every(
      (part) => NodeFS.lstatSync(`${file}${part}`, { throwIfNoEntry: false })?.isFile() !== false,
    );
  const query = <A>(
    directory: string,
    use: (db: NodeSqlite.DatabaseSync) => A,
    { readOnly = true }: { readonly readOnly?: boolean } = {},
  ) =>
    Effect.try({
      try: () => {
        if (!isUsable(directory, database(directory))) throw new Error("not a file in the workspace");
        const db = new NodeSqlite.DatabaseSync(database(directory), {
          readOnly,
          timeout: 5000,
        });
        try {
          return use(db);
        } finally {
          db.close();
        }
      },
      catch: (cause) =>
        new WorkspaceContentsError({ detail: "The workspace's threads are unreadable.", cause }),
    });

  // A new workspace has no database until T3 first starts.
  const hasDatabase = (directory: string) =>
    Effect.mapError(
      fs.exists(database(directory)),
      (cause) =>
        new WorkspaceContentsError({ detail: "The workspace's threads are unreadable.", cause }),
    );

  const runs = Effect.fn("WorkspaceContents.runs")(function* (directory: string) {
    if (!(yield* hasDatabase(directory))) return { busy: 0, total: 0 };
    return yield* query(directory, T3.countRuns);
  });

  const asking = Effect.fn("WorkspaceContents.asking")(function* (directory: string) {
    if (!(yield* hasDatabase(directory))) return 0;
    return yield* query(directory, T3.countAsking);
  });

  const awaited = Effect.fn("WorkspaceContents.awaited")(function* (directory: string) {
    if (!(yield* hasDatabase(directory))) return 0;
    return yield* query(directory, T3.countAwaited);
  });

  const work = Effect.fn("WorkspaceContents.work")(function* (directory: string, but?: string) {
    if (!(yield* hasDatabase(directory))) return { asks: [], works: [], awaits: [] };
    return yield* query(directory, (db) => T3.readWork(db, but));
  });

  const chat = Effect.fn("WorkspaceContents.chat")(function* (
    directory: string,
    thread: string,
    most: number,
  ) {
    if (!(yield* hasDatabase(directory))) return [];
    return yield* query(directory, (db) => T3.readChat(db, thread, most));
  });

  const check = Effect.fn("WorkspaceContents.check")(function* (directory: string) {
    if (!(yield* hasDatabase(directory))) return;
    const result = yield* query(directory, (db) => db.prepare("PRAGMA quick_check").get());
    if (result?.quick_check !== "ok")
      return yield* new WorkspaceContentsError({
        detail: "The saved workspace's thread database is damaged.",
      });
  });

  const run = Effect.fn("WorkspaceContents.run")(function* (
    detail: string,
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const result = yield* runner
      .run({ command, args, timeout: "30 minutes" })
      .pipe(Effect.mapError((cause) => new WorkspaceContentsError({ detail, cause })));
    if (result.code !== 0)
      return yield* new WorkspaceContentsError({
        detail: `${detail} ${result.stderr.trim().slice(-300)}`,
      });
    return result.stdout;
  });

  /** Null if it worked, or else why not. */
  const btrfs = (...args: ReadonlyArray<string>) =>
    runner.run({ command: "btrfs", args: ["subvolume", ...args], timeout: "1 minute" }).pipe(
      Effect.map(({ code, stderr }) => (code === 0 ? null : stderr.trim().slice(-300))),
      Effect.catch(({ message }) => Effect.succeed(message)),
    );
  const drop = (directory: string) =>
    Effect.suspend(() =>
      isSubvolume(directory)
        ? Effect.map(btrfs("delete", directory), (problem) => problem === null)
        : Effect.succeed(false),
    );
  const failed = (detail: string) => (cause: { readonly message: string }) =>
    new WorkspaceContentsError({ detail: `${detail} ${cause.message}`, cause });
  const create = Effect.fn("WorkspaceContents.create")(function* (directory: string) {
    if (!isOnBtrfs(path.dirname(directory)))
      return yield* new WorkspaceContentsError({ detail: propose(yield* disk(path.dirname(directory))) });
    const problem = yield* btrfs("create", directory);
    if (problem !== null) return yield* new WorkspaceContentsError({ detail: `Could not make a disk for the workspace. ${problem}` });
    yield* Effect.mapError(fs.chmod(directory, 0o700), failed("Could not make a disk for the workspace."));
  });
  const canCreate = Effect.fn("WorkspaceContents.canCreate")(function* (parent: string) {
    yield* Effect.mapError(fs.makeDirectory(parent, { recursive: true, mode: 0o700 }), failed("Could not make a folder."));
    const probe = path.join(parent, `.probe-${NodeCrypto.randomUUID()}`);
    yield* create(probe);
    if (yield* drop(probe)) return;
    yield* Effect.ignore(fs.remove(probe, { recursive: true, force: true }));
    const at = yield* Effect.match(disk(parent), { onSuccess: ({ at }) => at, onFailure: () => parent });
    return yield* new WorkspaceContentsError({
      detail: `The disk at ${at} has btrfs, but its mount option user_subvol_rm_allowed is missing. Run \`sudo mount -o remount,user_subvol_rm_allowed,flushoncommit '${at}'\`, and add both options to its line in /etc/fstab.`,
    });
  });
  const disk = (directory: string) =>
    Effect.try({ try: () => diskOf(directory), catch: (cause) => failed(`Could not look at the disk of ${directory}.`)(cause as Error) });
  const protect = (parent: string, open?: "open") =>
    Effect.suspend(() => (isOnBtrfs(parent) ? fs.chmod(parent, open === undefined ? 0o500 : 0o700) : Effect.void)).pipe(
      Effect.mapError((cause) => new WorkspaceContentsError({ detail: `Could not protect ${parent}. ${cause.message}`, cause })),
    );
  const snapshot = Effect.fn("WorkspaceContents.snapshot")(function* (directory: string, target: string) {
    // Not a read-only one: only root could delete that.
    const problem = yield* btrfs("snapshot", directory, target);
    if (problem !== null) return yield* new WorkspaceContentsError({ detail: `Could not make a snapshot of the workspace. ${problem}` });
  });
  const mustBeWhole = Effect.fn("WorkspaceContents.mustBeWhole")(function* (directory: string, asRoot: ReadonlyArray<string> = []) {
    // btrfs gives such a folder this number.
    const [command, ...args] = [...asRoot, "find", directory, "-path", `${directory}/cache`, "-prune", "-o", "-type", "d", "-inum", "2", "-print", "-quit"];
    const { code, stdout, stderr } = yield* runner
      .run({ command: command!, args, timeout: "5 minutes" })
      .pipe(Effect.mapError(failed("Could not read the workspace.")));
    if (stdout !== "")
      return yield* new WorkspaceContentsError({ detail: `A save would miss the btrfs subvolume ${path.relative(directory, stdout.trim())}.` });
    // Where it may not look, there can be one too.
    if (code !== 0) return yield* new WorkspaceContentsError({ detail: `Could not read all of the workspace. ${stderr.trim().slice(-300)}` });
  });
  const frees = (directories: ReadonlyArray<string>, asRoot: ReadonlyArray<string> = []) => {
    // As the root of the containers, who can read all of it. A few seconds for 50 GB.
    const [command, ...args] = [...asRoot, "btrfs", "filesystem", "du", "-s", "--raw", ...directories];
    return run("Could not measure.", command!, args).pipe(
      // All of it, what is only there, what they share, and the name. Above that, the names of the columns.
      Effect.map((text) => [...text.matchAll(/^ *\d+ +(\d+) +\S+ +\//gmu)].reduce((sum, [, bytes]) => sum + Number(bytes), 0)),
      Effect.orElseSucceed(() => undefined),
    );
  };
  const measure = (directory: string, asRoot: ReadonlyArray<string> = []) => {
    const [command, ...args] = [...asRoot, "du", "-s", "--block-size=1", directory];
    return runner.run({ command: command!, args, timeout: "20 seconds", group: true }).pipe(
      // It also fails if a file goes away meanwhile, and then still says how much there is.
      Effect.map(({ stdout }) => (/^\d+/u.test(stdout) ? parseInt(stdout, 10) : undefined)),
      Effect.orElseSucceed(() => undefined),
    );
  };
  const sync = (directory: string) =>
    Effect.asVoid(run("Could not write the workspace to disk.", "sync", ["-f", directory]));

  const gather = Effect.fn("WorkspaceContents.gather")(function* (directory: string) {
    if (!(yield* hasDatabase(directory)) || !isUsable(directory, database(directory))) return;
    // Larger pieces stay where they are. Without this, it writes the whole file again each time.
    yield* run("Could not put the pieces of the thread database together.", "btrfs", ["filesystem", "defragment", "-t", "256K", database(directory)]);
  });

  const forgetAddresses = (directory: string) =>
    Effect.forEach(
      [
        ...T3.CONNECT_SECRETS.map((name) => path.join(directory, ...T3.SECRETS, `${name}.bin`)),
        path.join(directory, "tailscale"),
      ],
      (target) =>
        Effect.andThen(
          Effect.try({
            try: () => {
              if (!staysInside(directory, target)) throw new Error("a link leads out of the workspace");
            },
            catch: (cause) => cause as Error,
          }),
          fs.remove(target, { recursive: true, force: true }),
        ),
      { discard: true },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceContentsError({
            detail: "Could not reset the T3 Connect link and the Tailscale device.",
            cause,
          }),
      ),
    );

  const separateHistory = Effect.fn("WorkspaceContents.separateHistory")(function* (
    directory: string,
    epoch: number,
  ) {
    if (!(yield* hasDatabase(directory))) return;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* query(
      directory,
      (db) => T3.startHistoryAt(db, epoch * HISTORY_GAP, now),
      { readOnly: false },
    );
  });

  const endTurns = Effect.fn("WorkspaceContents.endTurns")(function* (directory: string) {
    if (!(yield* hasDatabase(directory))) return;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* query(directory, (db) => T3.endTurns(db, now), { readOnly: false });
  });

  return WorkspaceContents.of({
    runs,
    asking,
    awaited,
    work,
    chat,
    check,
    create,
    canCreate,
    disk,
    protect,
    snapshot,
    mustBeWhole,
    frees,
    measure,
    drop,
    forgetAddresses,
    separateHistory,
    endTurns,
    gather,
    sync,
  });
});

export const layer = Layer.effect(WorkspaceContents, make);
