/**
 * The life of one rented machine, from the request to the deletion. The command rents it. Only the
 * service ends it. The workspace stays at home: `away` in its container runs single commands there.
 */
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { type Cloud, CloudError } from "./clouds.ts";
import type { WorkspaceHost } from "./Host.ts";
import { acquireLock } from "./lock.ts";
import type { WorkspaceRecords } from "./Records.ts";
import { Access, READY, sshFiles } from "./rented.ts";

export const Rental = Schema.Struct({
  name: Schema.NonEmptyString,
  workspace: Schema.NonEmptyString,
  machine: Schema.NonEmptyString,
  cloud: Schema.NonEmptyString,
  /** Null until the provider has answered. */
  id: Schema.NullOr(Schema.NonEmptyString),
  /** When the provider ends it, in milliseconds since 1970. */
  until: Schema.Finite,
  /** The command waits until then for the machine to get ready. */
  startBy: Schema.Finite,
  /** It ends after this long without a command. */
  idleMs: Schema.Finite,
  /** Null until it is ready. */
  access: Schema.NullOr(Access),
  /** Decided for good: it is deleted, however long that takes. */
  ending: Schema.Boolean,
  /** The owner does not need it anymore. */
  stop: Schema.Boolean,
  /** When the provider last said that it exists. */
  seenAt: Schema.Finite,
  /** Why it is not deleted yet. */
  problem: Schema.NullOr(Schema.String),
});
export type Rental = typeof Rental.Type;

export const PREPARED_WITHIN_MS = 30 * 60_000;
/** The service gives the command time to notice first. */
const GRACE_MS = 2 * 60_000;
/** New commands run at home again this long before the machine's end. */
const LAST_CALL_MS = 2 * 60_000;
/** `away` shows every 5 seconds that a command still runs. */
const QUIET_MS = 60_000;
const LOOK_EVERY_MS = 60_000;

export class RentalFileError extends Schema.TaggedError<RentalFileError>()("RentalFileError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Could not use the files of a rented machine. ${this.detail}`;
  }
}
const trouble = (cause: unknown) =>
  new RentalFileError({ detail: (cause as { message?: string }).message ?? "", cause });

/**
 * One file per workspace, so there is never a second machine for it. The command and the service both
 * use it. A file of another machine belongs to a newer rental, which an older one must not touch.
 */
export const makeFiles = (fs: FileSystem.FileSystem, directory: string) => {
  const fileOf = (name: string) => NodePath.join(directory, `${name}.json`);
  const read = (file: string) =>
    Effect.gen(function* () {
      if (!(yield* fs.exists(file))) return undefined;
      return yield* Effect.flatMap(
        fs.readFileString(file),
        Schema.decodeEffect(Schema.fromJsonString(Rental)),
      );
    }).pipe(
      Effect.mapError(
        (cause) =>
          new RentalFileError({
            detail: `${file} is unreadable. If roamspace 0.3.0 made it, end that rental with 0.3.0 first.`,
            cause,
          }),
      ),
    );
  const store = (rental: Rental) =>
    Effect.gen(function* () {
      const next = `${fileOf(rental.name)}.next`;
      const text = yield* Schema.encodeEffect(Schema.fromJsonString(Rental))(rental);
      yield* fs.writeFileString(next, text, { mode: 0o600 });
      yield* fs.rename(next, fileOf(rental.name));
    }).pipe(Effect.mapError(trouble));
  /** `mine` is undefined without a file, and null if the file belongs to another machine. */
  const locked = <A>(
    { name, machine }: Pick<Rental, "name" | "machine">,
    use: (mine: Rental | null | undefined) => Effect.Effect<A, RentalFileError>,
  ) =>
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => acquireLock(NodePath.join(directory, name)),
        catch: trouble,
      }),
      () =>
        Effect.flatMap(read(fileOf(name)), (found) =>
          use(found === undefined || found.machine === machine ? found : null),
        ),
      (release) => Effect.sync(release),
    );
  return {
    /** Changes its file, and returns it. Undefined if there is none. */
    change: (rental: Rental, change: Partial<Rental>) =>
      locked(rental, (mine) =>
        mine
          ? Effect.as(store({ ...mine, ...change }), { ...mine, ...change })
          : Effect.succeed(undefined),
      ),
    /** Does this only while nobody has ended it, nor can in the meantime. */
    unlessEnded: (rental: Rental, use: Effect.Effect<void, RentalFileError>) =>
      locked(rental, (mine) => (mine && !mine.stop && !mine.ending ? use : Effect.void)),
    /** Its file as it is now. */
    current: (rental: Rental) => locked(rental, (mine) => Effect.succeed(mine ?? undefined)),
    /** False if another machine is rented for this workspace. */
    write: (rental: Rental) =>
      locked(rental, (mine) =>
        mine === null ? Effect.succeed(false) : Effect.as(store(rental), true),
      ),
    forget: (rental: Rental) =>
      locked(rental, (mine) =>
        mine
          ? Effect.mapError(fs.remove(fileOf(rental.name), { force: true }), trouble)
          : Effect.void,
      ),
    all: Effect.gen(function* () {
      const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
      const found: Rental[] = [];
      for (const entry of entries.filter((file) => file.endsWith(".json"))) {
        const rental = yield* read(NodePath.join(directory, entry)).pipe(
          Effect.catch((error) => Effect.as(Effect.logWarning(error.message), undefined)),
        );
        if (rental !== undefined) found.push(rental);
      }
      return found;
    }),
  };
};

/** Relative to a workspace's folder, and what its container calls it. No save holds it. */
const DOOR = ["cache", "away"] as const;
const INSIDE = "/state/cache/away";

/** What `away` in a workspace finds. With an SSH configuration, commands go to the rented machine. */
export const makeDoor = (fs: FileSystem.FileSystem) => {
  const at = (directory: string, file = "") => NodePath.join(directory, ...DOOR, file);
  const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.mapError(effect, trouble);
  return {
    /** Safe to repeat. The workspace can have got another folder, after a restore. */
    open: (directory: string, access: Access) =>
      run(
        Effect.gen(function* () {
          const { ssh_config, ...rest } = sshFiles(access, INSIDE);
          const now = yield* Effect.orElseSucceed(
            fs.readFileString(at(directory, "ssh_config")),
            () => "",
          );
          if (now === ssh_config) return;
          // What an earlier machine knew says nothing about this one.
          yield* fs.remove(at(directory), { recursive: true, force: true });
          yield* fs.makeDirectory(at(directory), { recursive: true, mode: 0o700 });
          yield* fs.writeFileString(at(directory, "used"), "");
          for (const [name, text] of Object.entries(rest))
            yield* fs.writeFileString(at(directory, name), text, { mode: 0o600 });
          // Last: from here on it is used.
          yield* fs.writeFileString(at(directory, "next"), ssh_config, { mode: 0o600 });
          yield* fs.rename(at(directory, "next"), at(directory, "ssh_config"));
        }),
      ),
    /** New commands run at home. Those under way go on. */
    close: (directory: string) => run(fs.remove(at(directory, "ssh_config"), { force: true })),
    isOpen: (directory: string) => run(fs.exists(at(directory, "ssh_config"))),
    clear: (directory: string) =>
      run(
        Effect.andThen(
          fs.remove(at(directory, "ssh_config"), { force: true }),
          fs.remove(at(directory), { recursive: true, force: true }),
        ),
      ),
    /** When a command last ran there, in milliseconds since 1970. Undefined if none could. */
    usedAt: (directory: string) =>
      fs.stat(at(directory, "used")).pipe(
        Effect.map(({ mtime }) => (mtime._tag === "Some" ? mtime.value.getTime() : undefined)),
        Effect.orElseSucceed(() => undefined),
      ),
  };
};

/** What a rental needs from this machine. */
export interface RentalPorts {
  readonly cloud: Cloud;
  readonly workspaces: Pick<WorkspaceHost["Service"], "status">;
  readonly records: Pick<WorkspaceRecords["Service"], "report" | "forgetReport">;
  readonly files: Pick<ReturnType<typeof makeFiles>, "change" | "current" | "unlessEnded" | "write" | "forget">;
  readonly door: ReturnType<typeof makeDoor>;
  /** Whether the machine answers, and is the one that reported. */
  readonly answers: (access: Access) => Effect.Effect<boolean>;
}

/** Deletes a rented machine. Safe to repeat until it succeeds. */
export const end = Effect.fn("Rentals.end")(function* (ports: RentalPorts, rental: Rental) {
  const { cloud, files, workspaces, records, door } = ports;
  // First, so that a try that fails halfway does not open the door again.
  if (!rental.ending) yield* files.change(rental, { ending: true });
  const { directory } = yield* workspaces.status(rental.name);
  if (directory !== null) yield* door.clear(directory);
  const id = rental.id ?? (yield* cloud.find(rental.machine));
  if (id !== undefined) yield* cloud.remove(id);
  else if ((yield* Clock.currentTimeMillis) < rental.startBy)
    return yield* new CloudError({
      detail: `${rental.cloud} has not said whether it made ${rental.machine}.`,
    });
  // It costs money until it is really gone.
  for (let attempt = 0; (yield* cloud.find(rental.machine)) !== undefined; attempt += 1) {
    if (attempt === 30)
      return yield* new CloudError({ detail: `${rental.cloud} still has ${rental.machine}.` });
    yield* Effect.sleep("2 seconds");
  }
  yield* Effect.ignore(records.forgetReport(rental.machine));
  yield* files.forget(rental);
});

/** One look at a rented machine. The service repeats it. */
export const tend = Effect.fn("Rentals.tend")(function* (ports: RentalPorts, rental: Rental) {
  const { cloud, files, workspaces, door } = ports;
  const now = yield* Clock.currentTimeMillis;
  if (rental.ending || now > rental.until) return yield* end(ports, rental);
  if (rental.access === null) {
    if (rental.stop || now > rental.startBy + GRACE_MS) yield* end(ports, rental);
    return;
  }
  const { record, owned, directory } = yield* workspaces.status(rental.name);
  // Without an answer from the bucket, it runs on here, and so do its commands there.
  const moved =
    record !== undefined &&
    !(record?.state === "active" && owned && record.workspace === rental.workspace);
  if (moved || directory === null) return yield* end(ports, rental);
  const used = yield* door.usedAt(directory);
  if (rental.stop || now > rental.until - LAST_CALL_MS) {
    yield* door.close(directory);
    // Commands under way may finish.
    if (used === undefined || now - used > QUIET_MS) yield* end(ports, rental);
    return;
  }
  if (used !== undefined && now - used > rental.idleMs) return yield* end(ports, rental);
  // Without an answer from the bucket, this can be the folder of another workspace.
  if (record !== undefined) yield* files.unlessEnded(rental, door.open(directory, rental.access));
  if (now - rental.seenAt < LOOK_EVERY_MS) return;
  if ((yield* cloud.find(rental.machine)) === undefined) return yield* end(ports, rental);
  yield* files.change(rental, { seenAt: now, problem: null });
});

/** Asks the service to end it. True once new commands run at home again. */
export const stop = Effect.fn("Rentals.stop")(function* (
  { files, door, workspaces }: Pick<RentalPorts, "files" | "door" | "workspaces">,
  rental: Rental,
) {
  yield* files.change(rental, { stop: true });
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const { directory } = yield* workspaces.status(rental.name);
    if (directory === null || !(yield* door.isOpen(directory))) return true;
    yield* Effect.sleep("2 seconds");
  }
  return false;
});

/** Rents a machine and lets the workspace use it. `asked` has its file already. */
export const rent = (
  ports: RentalPorts,
  asked: Rental,
  request: { readonly size: string | undefined; readonly seconds: number; readonly boot: string },
  key: string,
  tell: (text: string) => Effect.Effect<void>,
) => {
  const { cloud, files, workspaces, records, door } = ports;
  const { name, machine } = asked;
  let rental = asked;
  /** The provider said no, so there is nothing to delete. */
  let refused = false;
  const update = Effect.fn("Rentals.update")(function* (change: Partial<Rental>) {
    rental = { ...rental, ...change };
    if ((yield* files.change(rental, change)) === undefined)
      return yield* new CloudError({ detail: `The service gave up on ${machine}.` });
  });

  /** Repeats `look` until it finds something, or until `startBy`. */
  const waitFor = Effect.fn("Rentals.waitFor")(function* <A, E>(
    what: string,
    look: Effect.Effect<A | undefined, E>,
  ) {
    while ((yield* Clock.currentTimeMillis) < rental.startBy) {
      const found = yield* look;
      if (found !== undefined) return found;
      const current = yield* files.current(rental);
      if (current === undefined || current.ending || current.stop)
        return yield* new CloudError({ detail: `${machine} was ended before it could ${what}.` });
      yield* Effect.sleep("2 seconds");
    }
    return yield* new CloudError({ detail: `${machine} did not ${what} in time.` });
  });
  const hostKey = Effect.gen(function* () {
    const report = yield* Effect.orElseSucceed(records.report(machine), () => undefined);
    if (report === undefined) return undefined;
    const ready = READY.exec(report.trim())?.[1];
    if (ready === undefined)
      return yield* new CloudError({ detail: `${machine} could not get ready: ${report}` });
    return ready;
  });

  /** Waits for the service. */
  const ended = Effect.gen(function* () {
    let problem: string | null = null;
    for (let attempt = 0; attempt < 90; attempt += 1) {
      const current = yield* files.current(rental);
      if (current === undefined) return;
      problem = current.problem;
      yield* Effect.sleep("2 seconds");
    }
    yield* tell(
      `This is not finished yet. The service keeps trying. See \`roamspace list\`. ${problem ?? ""}`,
    );
  });

  return Effect.gen(function* () {
    yield* tell(`Renting a machine from ${rental.cloud}…`);
    const made = yield* cloud.create({ name: machine, ...request }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          refused = error.refused === true;
        }),
      ),
    );
    yield* update({
      id: made.id,
      startBy: (yield* Clock.currentTimeMillis) + PREPARED_WITHIN_MS,
    });
    if (made.seconds < request.seconds)
      return yield* new CloudError({
        detail: `${rental.cloud} does not keep to the time that was asked for. It says ${Math.floor(made.seconds / 60)} minutes. Try less with --hours.`,
      });
    yield* tell("It gets the workspace image. This takes a minute or more.");
    const reported = yield* waitFor("get ready", hostKey);
    const access = { address: yield* cloud.address(made.id), key, hostKey: reported };
    yield* waitFor(
      "answer over SSH",
      Effect.map(ports.answers(access), (yes) => (yes ? true : undefined)),
    );
    yield* update({ access, seenAt: yield* Clock.currentTimeMillis });
    // The service opens the door, if the workspace is still here and nobody ended it meanwhile.
    yield* waitFor(
      "take commands",
      Effect.gen(function* () {
        const { directory } = yield* workspaces.status(name);
        return directory !== null && (yield* door.isOpen(directory)) ? true : undefined;
      }),
    );
    return rental;
  }).pipe(
    Effect.onError(() =>
      Effect.gen(function* () {
        if (refused) return yield* files.forget(rental);
        yield* tell("That did not work. Deleting the rented machine…");
        // Also if the service gave up on it: the provider can have answered after that.
        yield* files.write({ ...rental, ending: true });
        yield* ended;
      }).pipe(Effect.catch((error) => tell(error.message))),
    ),
  );
};
