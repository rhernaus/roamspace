/**
 * The life of one rented machine, from the request to the deletion. The command rents it. Only the
 * service ends it, so the two never undo each other's work.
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
import { READY, RUNNING } from "./rented.ts";

export const Rental = Schema.Struct({
  name: Schema.NonEmptyString,
  /** The workspace as it left. What the rented machine says about it later does not count. */
  workspace: Schema.NonEmptyString,
  image: Schema.NonEmptyString,
  docker: Schema.Boolean,
  machine: Schema.NonEmptyString,
  cloud: Schema.NonEmptyString,
  /** Null until the provider has answered. */
  id: Schema.NullOr(Schema.NonEmptyString),
  /** When the provider ends it, in milliseconds since 1970. */
  until: Schema.Finite,
  /** The command waits until then. If the machine does not have the workspace by then, it never will. */
  startBy: Schema.Finite,
  /** It had the workspace, so when it has not, it is done. */
  claimed: Schema.Boolean,
  /** The command that rented it gave up. */
  failed: Schema.Boolean,
  /** The workspace is back, so only the machine is left to delete. */
  returned: Schema.Boolean,
  /** The workspace ran here before, and comes back here. */
  home: Schema.Boolean,
  /** Why it is not deleted yet. */
  problem: Schema.NullOr(Schema.String),
});
export type Rental = typeof Rental.Type;

export const PREPARED_WITHIN_MS = 30 * 60_000;
export const RELEASED_WITHIN_MS = 120 * 60_000;
export const STARTED_WITHIN_MS = 40 * 60_000;
/** The service gives the command time to notice first. */
const GRACE_MS = 2 * 60_000;
/** It saves every five minutes. When it does not, it may have died before its time. */
const SILENT_MS = 8 * 60_000;

export class RentalFileError extends Schema.TaggedError<RentalFileError>()("RentalFileError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Could not use the file of a rented machine. ${this.detail}`;
  }
}

/**
 * One file per workspace, so there is never a second machine for it. The command and the service both
 * use it. A file of another machine belongs to a newer rental, which an older one must not touch.
 */
export const makeFiles = (fs: FileSystem.FileSystem, directory: string) => {
  const fileOf = (name: string) => NodePath.join(directory, `${name}.json`);
  const trouble = (cause: unknown) =>
    new RentalFileError({ detail: (cause as { message?: string }).message ?? "", cause });
  const read = (file: string) =>
    Effect.gen(function* () {
      if (!(yield* fs.exists(file))) return undefined;
      return yield* Effect.flatMap(
        fs.readFileString(file),
        Schema.decodeEffect(Schema.fromJsonString(Rental)),
      );
    }).pipe(Effect.mapError(trouble));
  const store = (rental: Rental) =>
    Effect.gen(function* () {
      const next = `${fileOf(rental.name)}.next`;
      const text = yield* Schema.encodeEffect(Schema.fromJsonString(Rental))(rental);
      yield* fs.writeFileString(next, text, { mode: 0o600 });
      yield* fs.rename(next, fileOf(rental.name));
    }).pipe(Effect.mapError(trouble));
  /** `mine` is undefined without a file, and null if the file belongs to another machine. */
  const locked = <A>(
    { name, machine }: Rental,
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
        mine ? Effect.as(store({ ...mine, ...change }), { ...mine, ...change }) : Effect.succeed(undefined),
      ),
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

/** What a rental needs from this machine. */
export interface RentalPorts {
  readonly cloud: Cloud;
  readonly workspaces: Pick<WorkspaceHost["Service"], "status" | "release" | "takeBack">;
  readonly records: Pick<WorkspaceRecords["Service"], "report" | "forgetReport">;
  readonly files: Pick<
    ReturnType<typeof makeFiles>,
    "change" | "current" | "write" | "forget"
  >;
}

const isThere = (
  rental: Rental,
  record: { readonly state: string; readonly machine: string } | null | undefined,
) => record?.state === "active" && record.machine === rental.machine;

/** Deletes a rented machine and brings the workspace back. Safe to repeat until it succeeds. */
export const end = Effect.fn("Rentals.end")(function* (ports: RentalPorts, rental: Rental) {
  const { cloud, workspaces } = ports;
  const { name, workspace, image, docker, machine, home } = rental;
  const back = { name, workspace, image, docker, from: machine, run: home };
  let { returned } = rental;
  // It need not wait for a provider that is slow or down.
  if (home && !returned) {
    const early = yield* Effect.result(workspaces.takeBack({ ...back, gone: false }));
    returned = early._tag === "Success" && early.success;
    if (returned) yield* ports.files.change(rental, { returned });
  }
  const id = rental.id ?? (yield* cloud.find(machine));
  if (id !== undefined) yield* cloud.remove(id);
  else if (!rental.claimed && (yield* Clock.currentTimeMillis) < rental.startBy)
    return yield* new CloudError({
      detail: `${rental.cloud} has not said whether it made ${machine}.`,
    });
  // Only a machine that is really gone may lose the workspace without having given it back.
  for (let attempt = 0; (yield* cloud.find(machine)) !== undefined; attempt += 1) {
    if (attempt === 30)
      return yield* new CloudError({ detail: `${rental.cloud} still has ${machine}.` });
    yield* Effect.sleep("2 seconds");
  }
  const { record } = yield* workspaces.status(name);
  if (record === undefined) return yield* new CloudError({ detail: "The bucket does not answer." });
  if (!returned || isThere(rental, record)) yield* workspaces.takeBack({ ...back, gone: true });
  yield* Effect.ignore(ports.records.forgetReport(machine));
  yield* ports.files.forget(rental);
});

/** One look at a rented machine. The service repeats it. */
export const tend = Effect.fn("Rentals.tend")(function* (ports: RentalPorts, rental: Rental) {
  const { record } = yield* ports.workspaces.status(rental.name);
  const now = yield* Clock.currentTimeMillis;
  if (rental.failed || rental.returned || now > rental.until) return yield* end(ports, rental);
  if (record === undefined) return;
  if (!isThere(rental, record)) {
    if (rental.claimed || now > rental.startBy + GRACE_MS) yield* end(ports, rental);
    return;
  }
  if (!rental.claimed) yield* ports.files.change(rental, { claimed: true });
  if (
    now - Date.parse(record?.savedAt ?? "") > SILENT_MS &&
    (yield* ports.cloud.find(rental.machine)) === undefined
  )
    yield* end(ports, { ...rental, claimed: true });
});

/** Rents a machine and moves the workspace there. `asked` has its file already. */
export const rent = (
  ports: RentalPorts,
  asked: Rental,
  request: { readonly size: string | undefined; readonly seconds: number; readonly boot: string },
  tell: (text: string) => Effect.Effect<void>,
) => {
  const { cloud, workspaces, records } = ports;
  const { name, machine, workspace } = asked;
  let rental = asked;
  /** The provider said no, so there is nothing to delete. */
  let refused = false;
  /** It is known that this machine will not do. */
  let broken = false;
  const update = Effect.fn("Rentals.update")(function* (change: Partial<Rental>) {
    rental = { ...rental, ...change };
    if ((yield* ports.files.change(rental, change)) === undefined)
      return yield* new CloudError({ detail: `The service gave up on ${machine}.` });
  });
  const within = (ms: number) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => update({ startBy: now + ms }));

  /** Until `startBy`. */
  const reported = Effect.fn("Rentals.reported")(function* (wanted: string) {
    while ((yield* Clock.currentTimeMillis) < rental.startBy) {
      const report = yield* Effect.orElseSucceed(records.report(machine), () => undefined);
      // It can be past `wanted` by the time it is asked.
      if (report === wanted || report === RUNNING) return;
      if (report !== undefined && report !== READY) {
        broken = true;
        return yield* new CloudError({ detail: `${machine} could not start ${name}: ${report}` });
      }
      yield* Effect.sleep("2 seconds");
    }
    return yield* new CloudError({ detail: `${machine} did not get ${wanted} in time.` });
  });

  /** Waits for the service. */
  const ended = Effect.gen(function* () {
    let problem: string | null = null;
    for (let attempt = 0; attempt < 90; attempt += 1) {
      const current = yield* ports.files.current(rental);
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
    yield* update({ id: made.id });
    if (made.seconds < request.seconds) {
      broken = true;
      return yield* new CloudError({
        detail: `${rental.cloud} does not keep to the time that was asked for. It says ${Math.floor(made.seconds / 60)} minutes. Try less with --hours.`,
      });
    }
    yield* tell("It gets the workspace image. This takes a minute or more.");
    yield* within(PREPARED_WITHIN_MS);
    yield* reported(READY);
    if (rental.home) {
      yield* tell(`Moving ${name}…`);
      yield* within(RELEASED_WITHIN_MS);
      // They can have changed while it was getting ready.
      const { record } = yield* workspaces.status(name);
      if (record) yield* update({ image: record.image, docker: record.docker === true });
      yield* workspaces.release(name, { workspace });
    }
    yield* within(STARTED_WITHIN_MS);
    yield* reported(RUNNING);
    yield* update({ claimed: true });
    return rental;
  }).pipe(
    Effect.onError(() =>
      Effect.gen(function* () {
        if (refused) return yield* ports.files.forget(rental);
        const { record } = yield* workspaces.status(name);
        // Someone may be working there already.
        if (!broken && record === undefined)
          return yield* tell(
            `The bucket does not answer, so it is not known whether ${name} moved. The service finds out. See \`roamspace list\`.`,
          );
        if (!broken && isThere(rental, record)) {
          yield* ports.files.change(rental, { claimed: true });
          return yield* tell(
            `${name} did move to ${machine} and stays there. Get it back with \`roamspace recall ${name}\`.`,
          );
        }
        yield* tell("That did not work. Deleting the rented machine…");
        yield* ports.files.write({ ...rental, failed: true });
        yield* ended;
      }).pipe(Effect.catch((error) => tell(error.message))),
    ),
  );
};
