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

/** Reads and copies a workspace's state directory from outside its container. */
export class WorkspaceContents extends Context.Service<
  WorkspaceContents,
  {
    readonly runs: (directory: string) => Effect.Effect<WorkspaceRuns, WorkspaceContentsError>;
    /** How many turns wait for an answer of the user. */
    readonly asking: (directory: string) => Effect.Effect<number, WorkspaceContentsError>;
    /** The last messages of a thread. Empty if there is no such thread. */
    readonly chat: (
      directory: string,
      thread: string,
      most: number,
    ) => Effect.Effect<ReadonlyArray<T3.Said>, WorkspaceContentsError>;
    /** Fails when a restored T3 database is damaged. */
    readonly check: (directory: string) => Effect.Effect<void, WorkspaceContentsError>;
    /**
     * What the owner cannot read, such as what a container inside made as another user. No save can
     * hold it. The whole folder counts when that is what cannot be read.
     */
    readonly unreadable: (
      directory: string,
    ) => Effect.Effect<ReadonlyArray<string>, WorkspaceContentsError>;
    readonly bytes: (directory: string) => Effect.Effect<number, WorkspaceContentsError>;
    /** `target` must not exist yet. */
    readonly copy: (
      directory: string,
      target: string,
    ) => Effect.Effect<void, WorkspaceContentsError>;
    /**
     * Makes an empty folder for a workspace's files. That is a subvolume, for `snapshot`, if this user can make and
     * delete those here.
     */
    readonly create: (directory: string) => Effect.Effect<void, WorkspaceContentsError>;
    /**
     * Where this user may delete subvolumes, a program in one workspace can delete those of others by their number,
     * without seeing them. Not if the folder that they are in cannot be written to.
     */
    readonly protect: (parent: string, open?: "open") => Effect.Effect<void, WorkspaceContentsError>;
    readonly canSnapshot: (directory: string) => Effect.Effect<boolean>;
    /**
     * Copies everything at once, however much it is, without the sign-ins that no save holds. False if that did not
     * work.
     */
    readonly snapshot: (directory: string, target: string) => Effect.Effect<boolean>;
    /** Whether a snapshot misses something: it has an empty folder in place of a subvolume that was inside. */
    readonly hasGaps: (snapshot: string) => Effect.Effect<boolean, WorkspaceContentsError>;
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
/** What btrfs gives the top folder of each subvolume, and the empty folder that a snapshot has in place of one. */
const TOP = 256;
const GAP = "2";
const isOnBtrfs = (directory: string) => {
  try {
    return NodeFS.statfsSync(directory).type === BTRFS;
  } catch {
    return false;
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

  const unreadable = Effect.fn("WorkspaceContents.unreadable")(function* (directory: string) {
    // Its exit code also says that a file disappeared meanwhile.
    const { stdout } = yield* runner
      .run({
        command: "find",
        args: [
          // If the folder itself cannot be read, the save has to fail, and not leave out everything.
          directory, "-mindepth", "1", "-xdev", "-path", `${directory}/cache`, "-prune", "-o",
          // It says the same of a link that leads nowhere.
          "!", "-type", "l", "(", "!", "-readable", "-o", "-type", "d", "!", "-executable", ")", "-prune", "-print0",
        ],
        timeout: "5 minutes",
      })
      .pipe(
        Effect.mapError(
          (cause) => new WorkspaceContentsError({ detail: "Could not read the workspace.", cause }),
        ),
      );
    // It also says it of what disappeared meanwhile. A name that is not UTF-8 is damaged here, so nobody can tell.
    return stdout
      .split("\0")
      .filter((file) => file !== "" && (file.includes("\ufffd") || NodeFS.lstatSync(file, { throwIfNoEntry: false }) !== undefined));
  });

  const bytes = (directory: string) =>
    runner
      .run({
        command: "du",
        args: ["-sxk", `--exclude=${directory}/cache`, directory],
        timeout: "5 minutes",
      })
      .pipe(
        Effect.mapError(({ message }) => message),
        // Its exit code also says that a file disappeared meanwhile, and then the rest still counts.
        Effect.flatMap(({ stdout, stderr }) => {
          const kilobytes = Number.parseInt(stdout, 10);
          return Number.isNaN(kilobytes) ? Effect.fail(stderr.trim().slice(-300)) : Effect.succeed(kilobytes * 1024);
        }),
        Effect.mapError(
          (why) => new WorkspaceContentsError({ detail: `Could not measure the workspace. ${why}` }),
        ),
      );
  /** All but what no save holds, such as caches, which can be larger than the rest. */
  const copy = Effect.fn("WorkspaceContents.copy")(function* (directory: string, target: string) {
    const failed = (cause: { readonly message: string }) =>
      new WorkspaceContentsError({ detail: `Could not copy the workspace. ${cause.message}`, cause });
    // Not even for a moment: an agent's sign-in stays where the agent put it.
    const copyFolder: (folder: string) => Effect.Effect<void, WorkspaceContentsError> = Effect.fn(
      "WorkspaceContents.copyFolder",
    )(function* (folder) {
      const to = path.join(target, folder);
      yield* Effect.mapError(fs.makeDirectory(to, { mode: 0o700 }), failed);
      const whole: string[] = [];
      for (const entry of yield* Effect.mapError(fs.readDirectory(path.join(directory, folder)), failed)) {
        const one = path.join(folder, entry);
        if (T3.NOT_SAVED.includes(one)) continue;
        const isFolder =
          !(yield* Effect.isSuccess(fs.readLink(path.join(directory, one)))) &&
          (yield* Effect.mapError(fs.stat(path.join(directory, one)), failed)).type === "Directory";
        if (isFolder && T3.NOT_SAVED.some((left) => left.startsWith(`${one}/`))) yield* copyFolder(one);
        else whole.push(path.join(directory, one));
      }
      if (whole.length > 0)
        yield* run("Could not copy the workspace.", "cp", ["-a", "--reflink=auto", ...whole, to]);
    });
    yield* copyFolder("");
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
  const create = Effect.fn("WorkspaceContents.create")(function* (directory: string) {
    const failed = (cause: { readonly message: string }) =>
      new WorkspaceContentsError({ detail: `Could not make a folder for the workspace. ${cause.message}`, cause });
    if (isOnBtrfs(path.dirname(directory)) && (yield* btrfs("create", directory)) === null) {
      // Deleting a snapshot file by file, after every save, is too much work for the disk.
      if ((yield* drop(directory)) && (yield* btrfs("create", directory)) === null)
        return yield* Effect.mapError(fs.chmod(directory, 0o700), failed);
      yield* Effect.mapError(fs.remove(directory, { recursive: true, force: true }), failed);
    }
    yield* Effect.mapError(fs.makeDirectory(directory, { mode: 0o700 }), failed);
  });
  const protect = (parent: string, open?: "open") =>
    Effect.suspend(() => (isOnBtrfs(parent) ? fs.chmod(parent, open === undefined ? 0o500 : 0o700) : Effect.void)).pipe(
      Effect.mapError((cause) => new WorkspaceContentsError({ detail: `Could not protect ${parent}. ${cause.message}`, cause })),
    );
  const canSnapshot = (directory: string) => Effect.sync(() => isSubvolume(directory));
  const snapshot = Effect.fn("WorkspaceContents.snapshot")(function* (directory: string, target: string) {
    // Not a read-only one: only root could delete that.
    const problem = yield* btrfs("snapshot", directory, target);
    if (problem !== null) {
      yield* Effect.logWarning(`Could not make a snapshot, so this save holds the workspace still for longer. ${problem}`);
      return false;
    }
    yield* Effect.sync(() => {
      for (const one of T3.NOT_SAVED) {
        const file = path.join(target, one);
        try {
          // Behind a link, it is something else, such as a file of a project.
          const isThere = NodeFS.realpathSync(path.dirname(file)) === path.join(NodeFS.realpathSync(target), path.dirname(one));
          if (isThere && NodeFS.lstatSync(file).isFile()) NodeFS.unlinkSync(file);
        } catch {
          // Not there, or in a folder that nobody may change. The upload leaves it out too.
        }
      }
    });
    return true;
  });
  const hasGaps = Effect.fn("WorkspaceContents.hasGaps")(function* (directory: string) {
    if (!isSubvolume(directory)) return false;
    const { stdout } = yield* runner
      .run({
        command: "find",
        args: [directory, "-path", `${directory}/cache`, "-prune", "-o", "-type", "d", "-inum", GAP, "-print", "-quit"],
        timeout: "5 minutes",
      })
      .pipe(
        Effect.mapError((cause) => new WorkspaceContentsError({ detail: "Could not read the workspace.", cause })),
      );
    return stdout !== "";
  });
  const sync = (directory: string) =>
    Effect.asVoid(run("Could not write the workspace to disk.", "sync", ["-f", directory]));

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

  return WorkspaceContents.of({
    runs,
    asking,
    chat,
    check,
    unreadable,
    bytes,
    copy,
    create,
    protect,
    canSnapshot,
    snapshot,
    hasGaps,
    drop,
    forgetAddresses,
    separateHistory,
    sync,
  });
});

export const layer = Layer.effect(WorkspaceContents, make);
