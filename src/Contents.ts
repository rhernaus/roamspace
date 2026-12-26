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
    /** The last messages of a thread. Empty if there is no such thread. */
    readonly chat: (
      directory: string,
      thread: string,
      most: number,
    ) => Effect.Effect<ReadonlyArray<T3.Said>, WorkspaceContentsError>;
    /** Fails when a restored T3 database is damaged. */
    readonly check: (directory: string) => Effect.Effect<void, WorkspaceContentsError>;
    /**
     * What the owner cannot read: a container inside made it as another user, or it has no read
     * permission. GNU tar makes such files for links, until it is done. No save can hold it. The whole
     * folder counts when that is what cannot be read.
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

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const database = (directory: string) => path.join(directory, ...T3.DATABASE);

  const query = <A>(
    directory: string,
    use: (db: NodeSqlite.DatabaseSync) => A,
    { readOnly = true }: { readonly readOnly?: boolean } = {},
  ) =>
    Effect.try({
      try: () => {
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
          directory, "-mindepth", "1", "-xdev",
          ...T3.NOT_SAVED.flatMap((left) => ["-path", `${directory}/${left}`, "-prune", "-o"]),
          // A link can be read, also when it leads nowhere.
          "!", "-type", "l", "(", "!", "-readable", "-o", "-type", "d", "!", "-executable", ")", "-prune", "-print0",
        ],
        timeout: "5 minutes",
      })
      .pipe(
        Effect.mapError(
          (cause) => new WorkspaceContentsError({ detail: "Could not read the workspace.", cause }),
        ),
      );
    return stdout.split("\0").filter((file) => file !== "");
  });

  const bytes = (directory: string) =>
    Effect.map(run("Could not measure the workspace.", "du", [
      "-sxk",
      ...T3.NOT_SAVED.map((left) => `--exclude=${directory}/${left}`),
      directory,
    ]), (output) => {
      const kilobytes = Number.parseInt(output, 10);
      return Number.isNaN(kilobytes) ? 0 : kilobytes * 1024;
    });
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
  const sync = (directory: string) =>
    Effect.asVoid(run("Could not write the workspace to disk.", "sync", ["-f", directory]));

  const forgetAddresses = (directory: string) =>
    Effect.forEach(
      [
        ...T3.CONNECT_SECRETS.map((name) => path.join(directory, ...T3.SECRETS, `${name}.bin`)),
        path.join(directory, "tailscale"),
      ],
      (target) => fs.remove(target, { recursive: true, force: true }),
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
    chat,
    check,
    unreadable,
    bytes,
    copy,
    forgetAddresses,
    separateHistory,
    sync,
  });
});

export const layer = Layer.effect(WorkspaceContents, make);
