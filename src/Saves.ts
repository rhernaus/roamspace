import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "./ProcessRunner.ts";
import * as WorkspaceContainers from "./Containers.ts";
import * as T3 from "./t3.ts";
import { WorkspaceStorage } from "./Records.ts";

export class SaveError extends Schema.TaggedError<SaveError>()("SaveError", {
  operation: Schema.String,
  detail: Schema.String,
  /** The repository does not exist. */
  missing: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Could not ${this.operation} the workspace: ${this.detail}`;
  }
}

export class WorkspaceSaves extends Context.Service<
  WorkspaceSaves,
  {
    /**
     * Uploads a directory. `still` files do not change meanwhile. `live` is being written, so the
     * result only speeds up the next save. `frozen` holds up the workspace, so it gives up early.
     */
    readonly backup: (input: {
      readonly name: string;
      readonly workspace: string;
      readonly directory: string;
      /** Earlier saves to compare with. The first one in the workspace's own repository counts. */
      readonly parents: ReadonlyArray<string | null>;
      readonly source: "still" | "live" | "frozen";
      /** Absolute paths to leave out. */
      readonly without?: ReadonlyArray<string>;
    }) => Effect.Effect<string, SaveError>;
    /** `directory` must not exist yet. */
    readonly restore: (
      workspace: string,
      snapshot: string,
      directory: string,
    ) => Effect.Effect<void, SaveError>;
    /** False for a save from before each workspace had its own repository. */
    readonly isOwn: (workspace: string, snapshot: string) => Effect.Effect<boolean, SaveError>;
    /** Removes all its saves. Other saves in the repository that was shared wait for it. */
    readonly remove: (workspace: string) => Effect.Effect<void, SaveError>;
    /** The bucket's copy of a workspace image, if it has one. */
    readonly findImage: (tag: string) => Effect.Effect<string | undefined, SaveError>;
    /** Feeds that copy to the engine's `load` command. */
    readonly loadImage: (id: string, load: ReadonlyArray<string>) => Effect.Effect<void, SaveError>;
    /** Keeps what the engine's `save` command writes, and the two images before it. */
    readonly keepImage: (
      tag: string,
      save: ReadonlyArray<string>,
    ) => Effect.Effect<void, SaveError>;
    /**
     * Fetches the save tool and proves the save key: the first setup leaves something that only the
     * same key opens. A rented machine cannot see that.
     */
    readonly prepare: Effect.Effect<void, SaveError>;
  }
>()("roamspace/WorkspaceSaves") {}

/** Relative to the bucket's prefix. */
export const savesPrefix = (workspace: string) => `saves-${workspace}/`;

/** Opens one workspace's saves and no other's. */
export const workspaceKey = (saveKey: string, workspace: string) =>
  NodeCrypto.createHmac("sha256", saveKey.trim()).update(`workspace ${workspace}`).digest("hex");

/** Where the images are, relative to the bucket's prefix. */
export const IMAGES = "images/";
export const imagesKey = (saveKey: string) =>
  NodeCrypto.createHmac("sha256", saveKey.trim()).update("images").digest("hex");
const IMAGE_FILE = "image.tar";

/** How a rented machine reads the images. It cannot change them: other machines run them too. */
export const ImagesAccess = Schema.Struct({
  storage: WorkspaceStorage,
  key: Schema.NonEmptyString,
});
const decodeImagesAccess = Schema.decodeEffect(Schema.fromJsonString(ImagesAccess));

const RESTIC_IMAGE =
  "docker.io/restic/restic@sha256:39d9072fb5651c80d75c7a811612eb60b4c06b32ffe87c2e9f3c7222e1797e76";
const EXCLUDED = [...T3.NOT_SAVED, "tailscale/derpmap.cached.json", "tailscale/dns-cache"];
// How Cargo marks `target` and its downloads, which can be many gigabytes. Not every folder with this file can go:
// uv puts one in each Python environment.
const CARGO_CACHE =
  "Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.";

const summaryLine = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      message_type: Schema.Literal("summary"),
      // Absent when nothing changed since the parent.
      snapshot_id: Schema.optionalKey(Schema.String),
    }),
  ),
);

/** What restic says went wrong: the first thing, and how it ended. With `--json`, each line is an object. */
export const describeErrors = (stderr: string): string => {
  const lines = stderr.trim().split("\n").map((line) => {
    try {
      const { error, message } = JSON.parse(line);
      return String(error?.message ?? message ?? line);
    } catch {
      return line;
    }
  });
  // The path is at the start, and the reason at the end.
  const cut = (line: string) => (line.length > 800 ? `${line.slice(0, 400)}…${line.slice(-400)}` : line);
  return [...new Set([lines[0]!, lines.at(-1)!])].map(cut).join("\n");
};

/** Its exit codes for a repository that does not exist, and one that another run holds. */
const MISSING = 10;
const LOCKED = 11;

/** Which repository: the one that all workspaces shared before, or a workspace's own. */
type Repository = "shared" | "images" | { readonly workspace: string };

const snapshotList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String }))),
);

const make = Effect.fn("WorkspaceSaves.make")(function* (options: {
  readonly storage: WorkspaceStorage;
  readonly keyFile: string;
  /** A rented machine has no saves, only images. */
  readonly rented: boolean;
  /** On a rented machine, a file with `ImagesAccess`. */
  readonly imagesFile: string;
  readonly cacheDir: string;
  /** Where the restic binary is kept. */
  readonly binary: string;
}) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const containers = yield* WorkspaceContainers.WorkspaceContainers;
  // The image's binary is static, so it runs on the host and needs no user mapping.
  const installing = yield* Semaphore.make(1);
  const install = installing.withPermits(1)(
    Effect.gen(function* () {
      if (yield* fs.exists(options.binary)) return;
      const extracted = `${options.binary}.extracted`;
      const partial = `${options.binary}.partial`;
      yield* containers.extract(RESTIC_IMAGE, "/usr/bin/restic", extracted);
      // The engine may run as root and own what it wrote. A copy is ours.
      yield* fs.copyFile(extracted, partial);
      yield* fs.remove(extracted, { force: true });
      yield* fs.chmod(partial, 0o700);
      yield* fs.rename(partial, options.binary);
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SaveError({ operation: "fetch the save tool for", detail: cause.message, cause }),
      ),
    ),
  );

  /** Restic's settings for one repository. */
  const access = Effect.fn("WorkspaceSaves.access")(
    function* (repository: Repository) {
      let { storage } = options;
      let folder = "saves";
      let password = (yield* fs.readFileString(options.keyFile)).trim();
      if (repository === "images") {
        folder = IMAGES.slice(0, -1);
        if (options.rented) {
          const images = yield* decodeImagesAccess(yield* fs.readFileString(options.imagesFile));
          storage = images.storage;
          password = images.key;
        } else password = imagesKey(password);
      } else if (repository !== "shared") {
        folder = savesPrefix(repository.workspace).slice(0, -1);
        password = workspaceKey(password, repository.workspace);
      }
      return {
        RESTIC_CACHE_DIR: options.cacheDir,
        // Its JSON progress would outgrow the output limit during a long upload.
        RESTIC_PROGRESS_FPS: "0.01",
        RESTIC_PASSWORD: password,
        RESTIC_REPOSITORY: `s3:${storage.endpoint}/${storage.bucket}/${storage.prefix}/${folder}`,
        AWS_ACCESS_KEY_ID: storage.accessKeyId,
        AWS_SECRET_ACCESS_KEY: storage.secretAccessKey,
        AWS_DEFAULT_REGION: storage.region,
        ...(storage.sessionToken === undefined ? {} : { AWS_SESSION_TOKEN: storage.sessionToken }),
      };
    },
    Effect.mapError(
      (cause) => new SaveError({ operation: "open the saves of", detail: cause.message, cause }),
    ),
  );
  /** For commands that also start the container engine, which needs this user's own settings. */
  const withOwn = (settings: Readonly<Record<string, string>>) => ({
    ...Object.fromEntries(
      Object.entries(process.env).flatMap(([name, value]) =>
        value === undefined ? [] : [[name, value]],
      ),
    ),
    ...settings,
  });

  const restic = Effect.fn("WorkspaceSaves.restic")(function* (
    operation: string,
    repository: Repository,
    args: ReadonlyArray<string>,
    scope?: {
      readonly cwd: string;
      readonly timeout: "2 minutes" | "12 hours";
      readonly partial: boolean;
    },
  ) {
    yield* install;
    const settings = yield* access(repository);
    const attempt = (attemptArgs: ReadonlyArray<string>) =>
      runner
        .run({
          command: options.binary,
          args: attemptArgs,
          ...(scope === undefined ? {} : { cwd: scope.cwd }),
          timeout: scope?.timeout ?? "12 hours",
          env: {
            PATH: "/usr/bin:/bin",
            HOME: options.cacheDir,
            ...settings,
          },
        })
        .pipe(
          Effect.mapError(
            (cause) => new SaveError({ operation, detail: "restic did not finish", cause }),
          ),
        );
    // A frozen workspace cannot wait. Its save is tried again later.
    const canWait = scope?.timeout !== "2 minutes";
    let result = yield* attempt(canWait ? ["--retry-lock", "1m", ...args] : args);
    if (result.code === LOCKED && canWait) {
      // Removes locks that were not renewed for 30 minutes, or whose process on a machine with
      // this name is gone. That is why no two machines may share a name.
      yield* attempt(["unlock"]);
      result = yield* attempt(["--retry-lock", "5m", ...args]);
    }
    // Exit 3: some files could not be read, so the save is incomplete. Live files come and go.
    if (result.code !== 0 && !(result.code === 3 && scope?.partial === true))
      return yield* new SaveError({
        operation,
        detail: describeErrors(result.stderr),
        missing: result.code === MISSING,
      });
    return result.stdout;
  });
  const parse = <A, E>(operation: string, decoded: Effect.Effect<A, E>) =>
    Effect.mapError(
      decoded,
      (cause) => new SaveError({ operation, detail: "restic's reply was unreadable", cause }),
    );
  /** Creates it only if it is not there: any other trouble could hide saves that exist. */
  const open = (repository: Repository) =>
    restic("open the saves of", repository, ["cat", "config"]).pipe(
      Effect.catch((error) =>
        error.missing === true
          ? restic("create the saves of", repository, ["init"])
          : Effect.fail(error),
      ),
    );
  const opened = new Set<string>();
  const list = Effect.fn("WorkspaceSaves.list")(function* (
    repository: Repository,
    select: ReadonlyArray<string>,
  ) {
    const operation = "look up the saves of";
    return yield* restic(operation, repository, ["snapshots", "--no-lock", "--json", ...select]).pipe(
      Effect.flatMap((output) => parse(operation, snapshotList(output))),
      Effect.catch((error) => (error.missing === true ? Effect.succeed([]) : Effect.fail(error))),
    );
  });
  // A save never moves. "Not there" is asked again: restic also says it when it could not look.
  const known = new Set<string>();
  const isOwn = Effect.fn("WorkspaceSaves.isOwn")(function* (workspace: string, snapshot: string) {
    if (known.has(snapshot)) return true;
    const own = (yield* list({ workspace }, ["--", snapshot])).length > 0;
    if (own) known.add(snapshot);
    return own;
  });
  const backup: WorkspaceSaves["Service"]["backup"] = Effect.fn("WorkspaceSaves.backup")(
    function* (input) {
      // Its own: the service and a command can save at the same time.
      const without = path.join(options.cacheDir, `without-${input.name}-${NodeCrypto.randomUUID()}`);
      return yield* Effect.ensuring(backupWithout(input, without), Effect.ignore(fs.remove(without, { force: true })));
    },
  );
  const backupWithout = Effect.fn("WorkspaceSaves.backupWithout")(
    function* (input: Parameters<WorkspaceSaves["Service"]["backup"]>[0], without: string) {
      // Restic reads patterns. Where a name is not UTF-8, it is damaged here, so there anything has to match.
      const patterns = (input.without ?? []).map((file) => file.replace(/[\\*?[]/gu, "\\$&").replace(/\ufffd+/gu, "*"));
      const [several, lines] = [true, false].map((has) => patterns.filter((one) => one.includes("\n") === has)) as [string[], string[]];
      // In the file, it also reads variables, and drops a space at the end.
      const listed = lines.map((one) => one.replaceAll("$", "$$$$").replace(/[\s\u0085]$/u, "[$&]"));
      yield* fs.makeDirectory(options.cacheDir, { recursive: true, mode: 0o700 }).pipe(
        Effect.andThen(fs.writeFileString(without, listed.join("\n"), { mode: 0o600 })),
        Effect.mapError(
          (cause) => new SaveError({ operation: "save", detail: cause.message, cause }),
        ),
      );
      if (!opened.has(input.workspace)) {
        yield* open({ workspace: input.workspace });
        opened.add(input.workspace);
      }
      let parent: string | null = null;
      for (const earlier of input.parents)
        if (parent === null && earlier !== null && (yield* isOwn(input.workspace, earlier)))
          parent = earlier;
      const output = yield* restic(
        "save",
        { workspace: input.workspace },
        [
          "backup",
          "--json",
          // Otherwise it also looks at every file for an estimate that nobody sees, while the workspace may wait.
          "--no-scan",
          "--host",
          input.name,
          "--tag",
          input.workspace,
          ...(parent === null ? ["--force"] : ["--parent", parent, "--skip-if-unchanged"]),
          ...EXCLUDED.map((entry) => `--exclude=${input.directory}/${entry}`),
          `--exclude-if-present=CACHEDIR.TAG:${CARGO_CACHE}`,
          `--exclude-file=${without}`,
          ...several.map((one) => `--exclude=${one}`),
          ".",
        ],
        {
          cwd: input.directory,
          timeout: input.source === "frozen" ? "2 minutes" : "12 hours",
          partial: input.source === "live",
        },
      );
      const summary = yield* parse("save", summaryLine(output.trim().split("\n").at(-1)));
      const saved = summary.snapshot_id || parent;
      if (saved === null)
        return yield* new SaveError({ operation: "save", detail: "restic named no save" });
      known.add(saved);
      return saved;
    },
  );

  const restore = Effect.fn("WorkspaceSaves.restore")(function* (
    workspace: string,
    snapshot: string,
    directory: string,
  ) {
    const repository = (yield* isOwn(workspace, snapshot)) ? { workspace } : "shared";
    yield* restic("restore", repository, ["restore", "--target", directory, "--", snapshot]);
  });

  const remove = Effect.fn("WorkspaceSaves.remove")(function* (workspace: string) {
    const operation = "delete the saves of";
    // The name is not enough: a newer workspace can have it.
    const forget = ["forget", "--quiet", "--tag", workspace, "--unsafe-allow-remove-all"];
    for (const repository of [{ workspace }, "shared"] as const)
      yield* Effect.gen(function* () {
        yield* restic(operation, repository, forget);
        // Also without saves: an earlier attempt may have stopped before this.
        yield* restic(operation, repository, ["prune", "--quiet"]);
        // An upload that was under way held this up, and can have added one more.
        yield* restic(operation, repository, [...forget, "--prune"]);
      }).pipe(
        Effect.catch((error) => (error.missing === true ? Effect.void : Effect.fail(error))),
      );
  });

  const findImage = (tag: string) =>
    Effect.map(list("images", ["--latest", "1", "--tag", tag]), (found) => found.at(-1)?.id);
  const loadImage = Effect.fn("WorkspaceSaves.loadImage")(function* (
    id: string,
    load: ReadonlyArray<string>,
  ) {
    const operation = "read the image of";
    // It fetches thousands of pieces, with one request each. Its usual 5 connections made this almost three
    // times slower than 32, and those half as fast as 128. At home, that is not worth the memory.
    const connections = options.rented ? 128 : 32;
    const script = `"$1" --no-lock -o s3.connections=${connections} dump "$2" ${IMAGE_FILE} | "\${@:3}"`;
    const result = yield* runner
      .run({
        command: "bash",
        args: ["-o", "pipefail", "-c", script, "bash", options.binary, id, ...load],
        env: withOwn(yield* access("images")),
        timeout: "1 hour",
        group: true,
      })
      .pipe(
        Effect.mapError(
          (cause) => new SaveError({ operation, detail: "it did not finish", cause }),
        ),
      );
    if (result.code !== 0)
      return yield* new SaveError({ operation, detail: result.stderr.trim().slice(-400) });
  });
  const keepImage = Effect.fn("WorkspaceSaves.keepImage")(function* (
    tag: string,
    save: ReadonlyArray<string>,
  ) {
    const operation = "keep the image of";
    yield* open("images");
    // Unlike with a pipe, a save that breaks off leaves no snapshot.
    const from = ["--stdin-from-command", "--stdin-filename", IMAGE_FILE];
    const result = yield* runner
      .run({
        // The workspaces come first.
        command: "nice",
        args: [
          ...["-n", "19", options.binary, "--retry-lock", "5m", "backup", "--quiet"],
          ...["--host", "images", "--tag", tag, ...from, "--", ...save],
        ],
        env: { ...withOwn(yield* access("images")), GOMAXPROCS: "2" },
        timeout: "12 hours",
      })
      .pipe(
        Effect.mapError(
          (cause) => new SaveError({ operation, detail: "it did not finish", cause }),
        ),
      );
    if (result.code !== 0)
      return yield* new SaveError({ operation, detail: result.stderr.trim().slice(-400) });
    const old = ["forget", "--quiet", "--group-by", "host", "--keep-last", "3", "--prune"];
    yield* restic(operation, "images", old);
  });

  const prepare = options.rented ? install : Effect.asVoid(open("shared"));

  return WorkspaceSaves.of({
    backup,
    restore,
    isOwn,
    remove,
    findImage,
    loadImage,
    keepImage,
    prepare,
  });
});

export const layer = (options: Parameters<typeof make>[0]) =>
  Layer.effect(WorkspaceSaves, make(options));
