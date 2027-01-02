import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "./ProcessRunner.ts";
import * as WorkspaceContainers from "./Containers.ts";
import { step } from "./steps.ts";
import { installTool } from "./tool.ts";
import { type WorkspaceRecord, WorkspaceStorage } from "./Records.ts";
import type { Keep } from "./thinning.ts";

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

/** One that can be restored. */
export interface Save {
  readonly id: string;
  /** In milliseconds. */
  readonly at: number;
  /** It has the whole disk. One from before 0.18.0 only has what was in `/state`. */
  readonly whole: boolean;
  /** What someone called it. */
  readonly note?: string;
}
/** How a save is named to people. */
export const shortId = (id: string) => id.slice(0, 8);
/** What a save has at some path. */
export interface Entry {
  readonly kind: "file" | "folder" | "other";
  readonly size: number;
  /** When it was last changed, in whole seconds. */
  readonly changed: string;
}

/** Of which workspace, and in which place: a record says both. */
export type Whose = Pick<WorkspaceRecord, "workspace" | "storage">;

export class WorkspaceSaves extends Context.Service<
  WorkspaceSaves,
  {
    /** Uploads a directory that does not change meanwhile. */
    readonly backup: (input: {
      readonly name: string;
      readonly of: Whose;
      readonly directory: string;
      /** The save before it, to compare with. */
      readonly parent: string | null;
      /** See `Save`. */
      readonly whole: boolean;
      /** In milliseconds. The work until then is in it, and the save gets this time. */
      readonly at: number;
      /** Then it is a save of its own, also if nothing changed. */
      readonly note?: string | undefined;
    }) => Effect.Effect<string, SaveError>;
    /** Makes `directory` as the save is, whatever is in it. Only what differs is downloaded. Tells whether it is a whole disk now. */
    readonly restore: (
      of: Whose,
      snapshot: string,
      directory: string,
    ) => Effect.Effect<boolean, SaveError>;
    /** Its saves, the oldest first. Without the copies of files that changed meanwhile, which older versions made. */
    readonly all: (of: Whose) => Effect.Effect<ReadonlyArray<Save>, SaveError>;
    /** What these saves have at `file`, a path in the workspace. A save without it is not in the answer. */
    readonly find: (
      of: Whose,
      saves: ReadonlyArray<Save>,
      file: string,
    ) => Effect.Effect<ReadonlyMap<string, Entry>, SaveError>;
    /** Writes the names of all that is in a save to `target`: a line of JSON for each, packed with gzip. A folder comes before what is in it. */
    readonly list: (of: Whose, save: Save, target: string) => Effect.Effect<void, SaveError>;
    /** How much room `bring` needs there, in bytes. Null is all of the save, for `restore` over a snapshot of `directory`. */
    readonly weigh: (
      of: Whose,
      save: Save,
      file: string | ReadonlyArray<string> | null,
      directory: string,
    ) => Effect.Effect<number, SaveError>;
    /**
     * How much room all of a save needs, whatever is there already. That is quick: the save tells it. It counts each hard link as a file,
     * and symbolic links not at all, because they need almost nothing. Undefined if the save does not tell.
     */
    readonly most: (of: Whose, snapshot: string) => Effect.Effect<number | undefined, SaveError>;
    /** Puts one file or folder of a save in `directory`, which is empty, under its own name. Several come with the folders above them. */
    readonly bring: (
      of: Whose,
      save: Save,
      file: string | ReadonlyArray<string>,
      directory: string,
    ) => Effect.Effect<void, SaveError>;
    /** The old saves that `keep` does not need. Never one of `always`. */
    readonly surplus: (
      of: Whose,
      keep: Keep,
      always: ReadonlyArray<string | null>,
    ) => Effect.Effect<ReadonlyArray<string>, SaveError>;
    /** Waits until nothing keeps this machine from saving. */
    readonly free: (of: Whose) => Effect.Effect<void, SaveError>;
    /** Deletes these saves, and then what no other save uses. Until that is done, nothing can be saved. */
    readonly thin: (of: Whose, snapshots: ReadonlyArray<string>) => Effect.Effect<void, SaveError>;
    /** What is damaged in its saves, or null. Of the data, it reads one of `CHECK_PARTS` parts, counted from 0. Saves go on meanwhile. */
    readonly check: (of: Whose, part: number) => Effect.Effect<string | null, SaveError>;
    /** Removes all its saves. Other saves in the repository that was shared wait for it. */
    readonly remove: (of: Whose) => Effect.Effect<void, SaveError>;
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

/** Part of the program's name, so that a newer one replaces it. */
export const RESTIC_VERSION = "0.20.0";
const RESTIC_IMAGE =
  "docker.io/restic/restic@sha256:93999df80d4ac6cb148e82d2ef1fe6a81996f17ff535e772723538211b31555a";
/** Marks a save of a whole disk. */
const WHOLE = "disk";
/** Marked a save of files that changed meanwhile, before 0.18.0. Nobody can restore from it. */
const LIVE = "live";
/** Before what someone called a save. Encoded, because restic takes a comma for the start of another tag. */
const NOTE = "note:";
/**
 * btrfs gives a snapshot another device number now and then. Restic stores that of each file, so all folders would be new, and each
 * later save would load a larger index. With this, it only stores the number for hard links, which need it. Restic calls this a test,
 * and will take it away once it is no longer needed: look at it at each update of restic.
 */
const FEATURES = "device-id-for-hardlinks=true";
/** The next save does not need it after this. */
const LIVE_MS = 24 * 3_600_000;
/** At a time, so that no save waits for long. The rest goes the next day. */
const MOST_REPACKED = "500M";
/** With one each week, all data is read in half a year. */
export const CHECK_PARTS = 26;
/** Each save has about 800 characters in the list, and without thinning there are 100,000 in a year. */
const LONGEST_LIST = 400_000_000;
/** What a file or folder needs beside its contents, in bytes. */
export const ENTRY = 4096;
/** In what restic takes for a pattern. */
const escape = (file: string) => file.replace(/[\\*?[]/gu, "\\$&");
/** Where a save has a file of the workspace. Undefined if it cannot have it. */
export const placeIn = (save: Pick<Save, "whole">, file: string): string | undefined => {
  const isState = file.startsWith("/state/");
  // As `docker volume inspect` names it. The workspace itself does not have that folder.
  if (save.whole && /^\/images\/volumes(?:\/|$)/u.test(file)) return file.slice("/images".length);
  if (save.whole) return isState ? file : `/system${file}`;
  return isState ? file.slice("/state".length) : undefined;
};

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

/** Which repository: the one that proves the save key, or a workspace's own. In the first, all workspaces had their saves before 0.3.0. */
type Repository = "shared" | "images" | Whose;
/** The same save can be in more than one place. */
const inPlace = ({ storage = "" }: Whose, what: string) => `${storage} ${what}`;

const Listed = Schema.Struct({
  id: Schema.String,
  time: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  summary: Schema.optionalKey(
    Schema.Struct({
      total_bytes_processed: Schema.optionalKey(Schema.Number),
      total_files_processed: Schema.optionalKey(Schema.Number),
      dirs_new: Schema.optionalKey(Schema.Number),
      dirs_changed: Schema.optionalKey(Schema.Number),
      dirs_unmodified: Schema.optionalKey(Schema.Number),
    }),
  ),
});
const snapshotList = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Listed)));
/** What `backup` and `restore` say on the way, from 0 to 1. A backup does not know how much there is. Undefined for any other line. */
const doneIn = (line: string, total = Infinity): number | undefined => {
  if (!line.startsWith('{"message_type":"status"')) return undefined;
  const { percent_done = 0, bytes_done = 0 } = JSON.parse(line);
  return percent_done || bytes_done / total;
};
/** The last line of `restore --json`. */
const restored = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      total_bytes: Schema.optionalKey(Schema.Number),
      total_files: Schema.optionalKey(Schema.Number),
      /** Those that are the same already. They are not in the other two. */
      files_skipped: Schema.optionalKey(Schema.Number),
    }),
  ),
);
/** What `find -l` says of one file, and before the first one of each save. */
const FOUND_IN = /^Found matching entries in snapshot ([0-9a-f]+) /u;
const FOUND = /^(\S)\S*\s+\d+\s+\d+\s+(\d+) (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) (.*)$/u;

const DAY_MS = 24 * 3_600_000;
export const sizeOf = (bytes: number) => {
  const units = ["bytes", "kB", "MB", "GB"];
  let unit = 0;
  for (; bytes >= 1000 && unit < units.length - 1; unit += 1) bytes /= 1000;
  return `${unit === 0 ? bytes : bytes.toFixed(1)} ${units[unit]}`;
};

/**
 * What `keep` does not need of these, the oldest first. Never the newest one, and never the last one from before `days`:
 * after a rest, that is how the workspace was until just now. One with a note stays as long as the oldest that `keep` needs.
 */
export const surplusOf = (saves: ReadonlyArray<Save>, keep: Keep, now: number): ReadonlyArray<Save> => {
  const longest = Math.max(keep.days, keep.daily, keep.monthly * 31) * DAY_MS;
  const [days, months] = [new Map<string, Save>(), new Map<string, Save>()];
  // The later ones replace the earlier ones, so what stays is the last of each.
  for (const save of saves) {
    const day = new Date(save.at).toISOString().slice(0, 10);
    days.set(day, save);
    months.set(day.slice(0, 7), save);
  }
  const lasts = [
    { until: keep.daily * DAY_MS, saves: new Set(days.values()) },
    { until: keep.monthly * 31 * DAY_MS, saves: new Set(months.values()) },
  ];
  const before = saves.findLast(({ at }) => now - at > keep.days * DAY_MS);
  return saves.filter((save) => {
    const age = now - save.at;
    if (save.note !== undefined && age <= longest) return false;
    return save !== saves.at(-1) && save !== before && age > keep.days * DAY_MS && !lasts.some((last) => age <= last.until && last.saves.has(save));
  });
};

const make = Effect.fn("WorkspaceSaves.make")(function* (options: {
  readonly storage: WorkspaceStorage;
  /** The place with this name, for a workspace that has its saves there. */
  readonly primary: (name: string) => Effect.Effect<WorkspaceStorage, { readonly message: string }>;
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
  const installing = yield* Semaphore.make(1);
  const install = installing.withPermits(1)(
    installTool(fs, containers, { name: "the save tool", image: RESTIC_IMAGE, source: "/usr/bin/restic", binary: options.binary }).pipe(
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
        if (repository.storage !== undefined) storage = yield* options.primary(repository.storage);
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
  /**
   * For commands that also start the container engine, which needs this user's own settings. But not those for restic: this
   * user can have saves of their own, and some of those settings win over ours.
   */
  const withOwn = (settings: Readonly<Record<string, string>>) => ({
    ...Object.fromEntries(
      Object.entries(process.env).flatMap(([name, value]) =>
        value === undefined || /^(?:RESTIC|AWS)_/u.test(name) ? [] : [[name, value]],
      ),
    ),
    ...settings,
  });

  const restic = Effect.fn("WorkspaceSaves.restic")(function* (
    operation: string,
    repository: Repository,
    args: ReadonlyArray<string>,
    scope?: {
      readonly cwd?: string;
      readonly timeout?: "5 minutes" | "30 minutes" | "12 hours";
      /** As the root of this user's containers, who can read and make files of all users in them. */
      readonly asRoot?: boolean;
      readonly env?: Readonly<Record<string, string>>;
      readonly lines?: (line: string) => boolean;
      readonly most?: number;
      /** Writes the output there, packed. */
      readonly into?: string;
      /** For whoever waits. `total` is about how many bytes there are, if restic does not say. */
      readonly step?: { readonly text: string; readonly total?: number | undefined };
    },
  ) {
    yield* install;
    const far = scope?.step === undefined ? undefined : yield* step(scope.step.text);
    const hear = (line: string) => {
      const done = doneIn(line, scope?.step?.total);
      if (done !== undefined) far!(done);
      return done === undefined;
    };
    const settings = yield* access(repository);
    const pack = scope?.into === undefined ? [] : ["bash", "-o", "pipefail", "-c", '"${@:2}" | gzip -1 > "$1"', "bash", scope.into];
    const [command, ...prefix] = [...pack, ...(scope?.asRoot === true ? containers.asRoot : []), options.binary];
    const attempt = (attemptArgs: ReadonlyArray<string>) =>
      runner
        .run({
          command: command!,
          args: [...prefix, ...attemptArgs],
          ...(scope?.cwd === undefined ? {} : { cwd: scope.cwd }),
          ...(far !== undefined ? { lines: hear } : scope?.lines === undefined ? {} : { lines: scope.lines }),
          ...(scope?.most === undefined ? {} : { most: scope.most }),
          timeout: scope?.timeout ?? "12 hours",
          env: {
            ...(scope?.asRoot === true ? withOwn({}) : { PATH: "/usr/bin:/bin", HOME: options.cacheDir }),
            ...scope?.env,
            ...settings,
            ...(far === undefined ? {} : { RESTIC_PROGRESS_FPS: "1" }),
          },
          // Or restic itself would go on.
          ...(scope?.asRoot === true ? { group: true } : {}),
        })
        .pipe(
          Effect.mapError(
            (cause) => new SaveError({ operation, detail: "restic did not finish", cause }),
          ),
        );
    let result = yield* attempt(["--retry-lock", "1m", ...args]);
    if (result.code === LOCKED) {
      // Removes locks that were not renewed for 30 minutes, or whose process on a machine with
      // this name is gone. That is why no two machines may share a name.
      yield* attempt(["unlock"]);
      result = yield* attempt(["--retry-lock", "5m", ...args]);
    }
    // Exit 3: some files could not be read, so the save is incomplete.
    if (result.code !== 0)
      return yield* new SaveError({
        operation,
        // The storage of all works, so nothing else says which place this is about.
        detail: `${typeof repository !== "string" && repository.storage !== undefined ? `in ${repository.storage}: ` : ""}${describeErrors(result.stderr)}`,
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
    const args = ["snapshots", "--no-lock", "--json", ...select];
    return yield* restic(operation, repository, args, { most: LONGEST_LIST }).pipe(
      Effect.flatMap((output) => parse(operation, snapshotList(output))),
      Effect.catch((error) => (error.missing === true ? Effect.succeed([]) : Effect.fail(error))),
    );
  });
  // A save never changes. "Not there" is asked again, because it can come from another machine.
  const known = new Map<string, { readonly whole: boolean; readonly bytes?: number | undefined }>();
  /** Whether it has a whole disk, and how large it is. Undefined if it is not there. */
  const lookAt = Effect.fn("WorkspaceSaves.lookAt")(function* (of: Whose, snapshot: string) {
    const key = inPlace(of, snapshot);
    // Of one that is gone, restic only says that it could not load it. The list of all saves tells that from other trouble.
    const [found] = known.has(key)
      ? []
      : yield* list(of, ["--", snapshot]).pipe(
          Effect.catch(() => Effect.map(list(of, []), (all) => all.filter(({ id }) => id === snapshot))),
        );
    if (found !== undefined) known.set(key, { whole: found.tags?.includes(WHOLE) === true, bytes: found.summary?.total_bytes_processed });
    return known.get(key);
  });
  const backup: WorkspaceSaves["Service"]["backup"] = Effect.fn("WorkspaceSaves.backup")(
    function* ({ name, of, directory, parent: before, whole, at, note }) {
      const { workspace } = of;
      if (!opened.has(inPlace(of, workspace))) {
        yield* open(of);
        opened.add(inPlace(of, workspace));
      }
      // One that is gone counts for nothing, such as after the owner set damaged saves aside. Restic would stop.
      const last = before === null ? undefined : yield* lookAt(of, before);
      const parent = last === undefined ? null : before;
      const output = yield* restic(
        "save",
        of,
        [
          "backup",
          "--json",
          // Otherwise it also looks at every file for an estimate that nobody sees.
          "--no-scan",
          // pnpm shares files between projects with hard links. One link more or less changes this date of the file, and restic would
          // read it again in each project. The size, the other date and the inode still show a change.
          "--ignore-ctime",
          "--host",
          name,
          "--tag",
          [workspace, ...(whole ? [WHOLE] : []), ...(note === undefined ? [] : [`${NOTE}${encodeURIComponent(note)}`])].join(","),
          // Otherwise it takes the moment at which it starts itself.
          "--time",
          new Date(at).toISOString().replace("T", " ").replace("Z", ""),
          ...(parent === null ? ["--force"] : ["--parent", parent, ...(note === undefined ? ["--skip-if-unchanged"] : [])]),
          // Until its first restart with 0.18.0, a workspace can have gigabytes there that no save ever had.
          ...(whole ? [] : [`--exclude=${directory}/cache`]),
          ".",
        ],
        { cwd: directory, asRoot: true, env: { TZ: "UTC", RESTIC_FEATURES: FEATURES }, step: { text: `Saving ${name}`, total: last?.bytes } },
      );
      const summary = yield* parse("save", summaryLine(output.trim().split("\n").at(-1)));
      const saved = summary.snapshot_id || parent;
      if (saved === null)
        return yield* new SaveError({ operation: "save", detail: "restic named no save" });
      known.set(inPlace(of, saved), { whole });
      return saved;
    },
  );

  const restore = Effect.fn("WorkspaceSaves.restore")(function* (
    of: Whose,
    snapshot: string,
    directory: string,
  ) {
    const whole = (yield* lookAt(of, snapshot))?.whole;
    if (whole === undefined)
      return yield* new SaveError({
        operation: "restore",
        detail: `save ${shortId(snapshot)} was not found in the storage. Try again. If it is from before roamspace 0.3.0, first start the workspace with 0.21.0, and wait until it is saved.`,
      });
    // A machine that was lost while it deleted old saves left a lock behind.
    yield* restic("restore", of, ["restore", "--json", "--no-lock", "--delete", "--target", directory, "--", snapshot], { asRoot: whole, step: { text: "Getting the save" } });
    return whole;
  });

  const isLive = ({ tags }: typeof Listed.Type) => tags?.includes(LIVE) === true;
  const dated = (listed: ReadonlyArray<typeof Listed.Type>) =>
    listed
      .map(({ id, time, tags }): Save => {
        const note = tags?.find((tag) => tag.startsWith(NOTE))?.slice(NOTE.length);
        return { id, at: Date.parse(time ?? ""), whole: tags?.includes(WHOLE) === true, ...(note === undefined ? {} : { note: decodeURIComponent(note) }) };
      })
      .filter(({ at }) => !Number.isNaN(at))
      .sort((a, b) => a.at - b.at);
  const all: WorkspaceSaves["Service"]["all"] = Effect.fn("WorkspaceSaves.all")(function* (of) {
    return dated((yield* list(of, ["--tag", of.workspace])).filter((one) => !isLive(one)));
  });
  const find: WorkspaceSaves["Service"]["find"] = Effect.fn("WorkspaceSaves.find")(
    function* (of, saves, file) {
      const found = new Map<string, Entry>();
      const places = new Set(saves.flatMap((save) => placeIn(save, file) ?? []));
      if (places.size === 0) return found;
      // Of a folder, it also names everything in it, for each save.
      const entryOf = (line: string) => {
        const [, type, size, changed, name] = FOUND.exec(line) ?? [];
        const place = [...places].find((one) => name === one || (type === "L" && name?.startsWith(`${one} -> `) === true));
        if (place === undefined) return undefined;
        const kind = /[-ugt]/u.test(type!) ? "file" : type === "d" ? "folder" : "other";
        return { place, entry: { kind, size: Number(size), changed: changed! } } as const;
      };
      const output = yield* restic(
        "look in the saves of",
        of,
        ["find", "--no-lock", "-l", ...saves.flatMap(({ id }) => ["-s", id]), "--", ...[...places].map(escape)],
        { timeout: "5 minutes", env: { TZ: "UTC" }, lines: (line) => FOUND_IN.test(line) || entryOf(line) !== undefined },
      );
      let save: Save | undefined;
      for (const line of output.split("\n")) {
        const start = FOUND_IN.exec(line)?.[1];
        if (start !== undefined) save = saves.find(({ id }) => id.startsWith(start));
        const one = start === undefined ? entryOf(line) : undefined;
        if (save !== undefined && one !== undefined && one.place === placeIn(save, file)) found.set(save.id, one.entry);
      }
      return found;
    },
  );
  const listNames: WorkspaceSaves["Service"]["list"] = (of, save, target) =>
    Effect.asVoid(restic("look in the saves of", of, ["ls", "--no-lock", "--json", "--", save.id], { timeout: "30 minutes", into: target }));
  /** One item of a save, without the folders above it. Or several, with those. Null is all of it. */
  const only = (save: Save, file: string | ReadonlyArray<string> | null) => {
    if (file === null) return ["--no-lock", "--", save.id];
    if (typeof file !== "string")
      return ["--no-lock", ...file.flatMap((one) => ["--include", escape(placeIn(save, one) ?? one)]), "--", save.id];
    const place = placeIn(save, file) ?? file;
    return ["--no-lock", "--include", `/${escape(path.basename(place))}`, "--", `${save.id}:${path.dirname(place)}`];
  };
  const weigh: WorkspaceSaves["Service"]["weigh"] = Effect.fn("WorkspaceSaves.weigh")(
    function* (of, save, file, directory) {
      const operation = "measure what to restore of";
      // It does not count what is there already, so this has to be where it goes.
      const args = ["restore", "--dry-run", "--json", "--target", directory, ...only(save, file)];
      // Over an old copy, it reads all of that to compare.
      const output = yield* restic(operation, of, args, { timeout: file === null ? "12 hours" : "30 minutes", asRoot: save.whole });
      const { total_bytes = 0, total_files = 0, files_skipped = 0 } = yield* parse(operation, restored(output.trim().split("\n").at(-1)));
      // An empty file takes room too, and one that is the same gets its rights and dates again, which a snapshot then no longer shares.
      return total_bytes + (total_files + files_skipped) * ENTRY;
    },
  );
  const most: WorkspaceSaves["Service"]["most"] = Effect.fn("WorkspaceSaves.most")(function* (of, snapshot) {
    const [found] = yield* list(of, ["--", snapshot]);
    const { total_bytes_processed: bytes, total_files_processed: files, dirs_new = 0, dirs_changed = 0, dirs_unmodified = 0 } = found?.summary ?? {};
    return bytes === undefined || files === undefined ? undefined : bytes + (files + dirs_new + dirs_changed + dirs_unmodified) * ENTRY;
  });
  const bring: WorkspaceSaves["Service"]["bring"] = Effect.fn("WorkspaceSaves.bring")(
    function* (of, save, file, directory) {
      yield* restic("restore from", of, ["restore", "--quiet", "--target", directory, ...only(save, file)], { timeout: "30 minutes", asRoot: save.whole });
    },
  );

  const surplus: WorkspaceSaves["Service"]["surplus"] = Effect.fn("WorkspaceSaves.surplus")(
    function* (of, keep, always) {
      const listed = yield* list(of, ["--tag", of.workspace]);
      const saves = dated(listed.filter((one) => !isLive(one)));
      const now = yield* Clock.currentTimeMillis;
      const old = dated(listed.filter(isLive)).filter(({ at }) => now - at > LIVE_MS);
      return [...surplusOf(saves, keep, now), ...old].map(({ id }) => id).filter((id) => !always.includes(id));
    },
  );
  // Restic asks for a lock before it shows this.
  const free = (of: Whose) => Effect.asVoid(open(of));
  const thin: WorkspaceSaves["Service"]["thin"] = Effect.fn("WorkspaceSaves.thin")(
    function* (of, snapshots) {
      const operation = "delete old saves of";
      const limits = { timeout: "30 minutes", env: { GOMAXPROCS: "2" } } as const;
      for (let i = 0; i < snapshots.length; i += 500)
        yield* restic(operation, of, ["forget", "--quiet", "--", ...snapshots.slice(i, i + 500)], limits);
      // Also without any: an earlier attempt may have stopped before this.
      yield* restic(operation, of, ["prune", "--quiet", "--max-repack-size", MOST_REPACKED], limits);
    },
    // A new workspace has none until its first save is done.
    Effect.catch((error) => (error.missing === true ? Effect.void : Effect.fail(error))),
  );

  const check: WorkspaceSaves["Service"]["check"] = Effect.fn("WorkspaceSaves.check")(function* (of, part) {
    // Its own lock would hold up each save. Without one, new saves do no harm: it first looks which saves there are.
    const args = ["check", "--no-lock", "--quiet", `--read-data-subset=${part + 1}/${CHECK_PARTS}`];
    const look = restic("check the saves of", of, args, { env: { GOMAXPROCS: "2" } }).pipe(
      Effect.as(null),
      Effect.catch((error) => (error.detail.includes("repository contains errors") ? Effect.succeed(error.detail.split("\n")[0]!) : Effect.fail(error))),
    );
    // If the connection is lost halfway, restic calls all that it could not read damaged. Then the second look fails, or finds nothing.
    return (yield* look) === null ? null : yield* look;
  });

  const remove = Effect.fn("WorkspaceSaves.remove")(function* (of: Whose) {
    const operation = "delete the saves of";
    // The name is not enough: a newer workspace can have it.
    const forget = ["forget", "--quiet", "--tag", of.workspace, "--unsafe-allow-remove-all"];
    // The older ones can still be there.
    for (const repository of [of, "shared"] as const)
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
    all,
    find,
    list: listNames,
    weigh,
    most,
    bring,
    surplus,
    free,
    thin,
    check,
    remove,
    findImage,
    loadImage,
    keepImage,
    prepare,
  });
});

export const layer = (options: Parameters<typeof make>[0]) =>
  Layer.effect(WorkspaceSaves, make(options));
