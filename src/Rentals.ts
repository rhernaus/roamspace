/**
 * The life of one rented machine, from the request to the deletion. The command rents it. Only the
 * service ends it. The workspace stays at home: `away` in its container runs single commands there.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { type Cloud, CloudError } from "./clouds.ts";
import { ASKS, type Asks, USED } from "./asks.ts";
import { Bill, type BudgetError, costOf, LATE_MS } from "./budget.ts";
import type { WorkspaceHost } from "./Host.ts";
import { acquireLock } from "./lock.ts";
import { OWN, RENTED } from "./pool.ts";
import type { WorkspaceRecords } from "./Records.ts";
import { Access, READY, sshFiles } from "./rented.ts";

export const Rental = Schema.Struct({
  name: Schema.NonEmptyString,
  workspace: Schema.NonEmptyString,
  machine: Schema.NonEmptyString,
  /** What agents call it. Rentals from before 0.8.0 have none. */
  label: Schema.optionalKey(Schema.NonEmptyString),
  /** The provider's name for its size, if whoever rented it named one. */
  size: Schema.optionalKey(Schema.NonEmptyString),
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
  /** An agent asked for it, within the owner's budget. */
  agent: Schema.optionalKey(
    Schema.Struct({
      size: Schema.NonEmptyString,
      /** Per hour. See src/budget.ts. */
      price: Schema.Int,
      from: Schema.Finite,
      /** The user agreed to go over the budget for it. */
      approved: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** For an agent's: the longest that it was seen to exist. A clock can be set back. */
  ranMs: Schema.optionalKey(Schema.Finite),
  /** For an agent's: it is gone, and only the owner's budget may not know yet. */
  bill: Schema.optionalKey(Bill),
});
export type Rental = typeof Rental.Type;

export const PREPARED_WITHIN_MS = 30 * 60_000;
/** The service gives the command time to notice first. */
const GRACE_MS = 2 * 60_000;
/** New commands run at home again this long before the machine's end. */
const LAST_CALL_MS = 2 * 60_000;
/** `away` shows every 5 seconds that a command still runs. */
const QUIET_MS = 60_000;
/** A file cannot be newer than now. This is for the time between two looks at the clock. */
const AHEAD_MS = 60_000;
const LOOK_EVERY_MS = 60_000;
/** A machine without an end. */
const FOREVER_MS = 365 * 24 * 3_600_000;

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

export const labelOf = ({ label, cloud, agent, access }: Rental) =>
  label ?? (cloud === OWN ? (access?.own ?? "machine") : `${RENTED}${agent?.size ?? "machine"}`);
/**
 * Whether it is what someone asks for. The owner's machine is known by its name, and a rented one by its size.
 * If nobody knows the size, it counts too: the owner pays for it already.
 */
export const isSame = (rental: Rental, size: string, isOwn: boolean) =>
  (rental.cloud === OWN) === isOwn && (isOwn ? labelOf(rental) : (rental.size ?? rental.agent?.size ?? size)) === size;
/** The first name that is not taken: `rented-small`, `rented-small-2` and so on. */
const freeLabel = (label: string, taken: ReadonlyArray<string>) => {
  for (let i = 1; ; i += 1) {
    const one = i === 1 ? label : `${label}-${i}`;
    if (!taken.includes(one)) return one;
  }
};

/** One file per rented machine. The command and the service both use it. */
export const makeFiles = (fs: FileSystem.FileSystem, directory: string) => {
  const fileOf = (machine: string) => NodePath.join(directory, `${machine}.json`);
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
      const next = `${fileOf(rental.machine)}.next`;
      const text = yield* Schema.encodeEffect(Schema.fromJsonString(Rental))(rental);
      yield* fs.writeFileString(next, text, { mode: 0o600 });
      yield* fs.rename(next, fileOf(rental.machine));
    }).pipe(Effect.mapError(trouble));
  const withLock = <A>(name: string, use: () => Effect.Effect<A, RentalFileError>) =>
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => acquireLock(NodePath.join(directory, name)),
        catch: trouble,
      }),
      use,
      (release) => Effect.sync(release),
    );
  /** `mine` is undefined without a file. */
  const locked = <A>(
    { machine }: Pick<Rental, "machine">,
    use: (mine: Rental | undefined) => Effect.Effect<A, RentalFileError>,
  ) => withLock(machine, () => Effect.flatMap(read(fileOf(machine)), use));
  const all = Effect.gen(function* () {
    const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
    const found: Rental[] = [];
    for (const entry of entries.filter((file) => file.endsWith(".json"))) {
      const rental = yield* read(NodePath.join(directory, entry)).pipe(
        Effect.catch((error) => Effect.as(Effect.logWarning(error.message), undefined)),
      );
      if (rental === undefined) continue;
      // Until 0.7.1, the file had the name of the workspace.
      if (entry !== `${rental.machine}.json`)
        yield* Effect.ignore(fs.rename(NodePath.join(directory, entry), fileOf(rental.machine)));
      found.push(rental);
    }
    return found;
  });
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
    current: (rental: Rental) => locked(rental, Effect.succeed),
    write: (rental: Rental) => locked(rental, () => store(rental)),
    /**
     * Writes a new one, and gives it a name that no other machine of its workspace has. Undefined if there is
     * the same one, and it may not be `another`. A command and the service can do this at the same time.
     */
    add: (rental: Rental, another: boolean) =>
      withLock(`${rental.name}.new`, () =>
        Effect.gen(function* () {
          const { size = "machine", cloud, name } = rental;
          const others = (yield* all).filter((one) => one.name === name);
          const isOwn = cloud === OWN;
          const now = yield* Clock.currentTimeMillis;
          const taken = others.map(labelOf);
          // The owner has only one with that name, also while it ends.
          const isThere = isOwn
            ? taken.includes(size)
            : !another && others.some((one) => isSame(one, size, false) && !isOver(one, now));
          if (isThere) return undefined;
          const named = { ...rental, label: isOwn ? size : freeLabel(`${RENTED}${size}`, taken) };
          yield* store(named);
          return named;
        }),
      ),
    forget: (rental: Rental) =>
      locked(rental, () => Effect.mapError(fs.remove(fileOf(rental.machine), { force: true }), trouble)),
    all,
  };
};

/** Where a door is. */
type Place = Pick<Rental, "name" | "machine" | "cloud">;
/** Until 0.18.1, `away` went to a rented machine without its name. That one looks only in the first folder. */
const sideOf = ({ cloud }: Place) => (cloud === OWN ? "doors" : "rented");
/**
 * What `away` in a workspace finds: a folder for each machine. With an SSH configuration in it, commands
 * can go there. A workspace can only read this: what it could change, could also lead the service elsewhere.
 */
export const makeDoor = (fs: FileSystem.FileSystem, folders: Asks["folders"]) => {
  const at = (place: Place, file = "") => NodePath.join(folders(place.name).out, sideOf(place), place.machine, file);
  const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.mapError(effect, trouble);
  /**
   * What a workspace that was not restarted yet would still try to use: the only door until 0.7.1, and that of a rented
   * machine from before an update of the service. Commands under way still need its other files, until `clear`.
   */
  const oldAt = ({ name, machine }: Place, file: string) => NodePath.join(folders(name).out, "doors", machine, file);
  const removeOld = (place: Place, file = "ssh_config") => {
    const all = [NodePath.join(folders(place.name).out, "door"), ...(place.cloud === OWN ? [] : [oldAt(place, file)])];
    return Effect.forEach(all, (one) => fs.remove(one, { recursive: true, force: true }), { discard: true });
  };
  const timeOf = (file: string) =>
    Effect.sync(() => {
      try {
        return NodeFS.lstatSync(file).mtimeMs;
      } catch {
        return undefined;
      }
    });
  return {
    /** Safe to repeat. */
    open: (place: Place, label: string, access: Access) =>
      run(
        Effect.gen(function* () {
          const { ssh_config, ...files } = sshFiles(access, `${ASKS}/out/${sideOf(place)}/${place.machine}`);
          const now = yield* Effect.orElseSucceed(fs.readFileString(at(place, "ssh_config")), () => "");
          if (now === ssh_config) return;
          yield* fs.remove(at(place), { recursive: true, force: true });
          yield* fs.makeDirectory(at(place), { recursive: true, mode: 0o700 });
          for (const [file, text] of Object.entries({ ...files, label }))
            yield* fs.writeFileString(at(place, file), text, { mode: 0o600 });
          // Last: from here on it is used.
          yield* fs.writeFileString(at(place, "next"), ssh_config, { mode: 0o600 });
          yield* fs.rename(at(place, "next"), at(place, "ssh_config"));
        }),
      ),
    /** Only for a workspace that was not restarted yet. */
    closeOld: (place: Place) => run(removeOld(place)),
    /** New commands go elsewhere. Those under way go on. */
    close: (place: Place) => run(Effect.andThen(removeOld(place), fs.remove(at(place, "ssh_config"), { force: true }))),
    isOpen: (place: Place) =>
      run(
        Effect.gen(function* () {
          return (yield* fs.exists(at(place, "ssh_config"))) || (yield* fs.exists(oldAt(place, "ssh_config")));
        }),
      ),
    clear: (place: Place) =>
      run(
        Effect.all([
          fs.remove(at(place, "ssh_config"), { force: true }),
          fs.remove(at(place), { recursive: true, force: true }),
          removeOld(place, ""),
        ], { discard: true }),
      ),
    /**
     * When a command last ran there, or it was opened, in milliseconds since 1970. Undefined if none
     * could. `away` in the workspace sets the first one, so it can be anything. A time that is still
     * to come would keep the machine until then.
     */
    usedAt: (place: Place) =>
      Effect.gen(function* () {
        const latest = (yield* Clock.currentTimeMillis) + AHEAD_MS;
        const [used, opened] = [
          yield* timeOf(NodePath.join(folders(place.name).in, USED, place.machine)),
          (yield* timeOf(at(place, "known_hosts"))) ?? (yield* timeOf(oldAt(place, "known_hosts"))),
        ];
        if (opened === undefined) return undefined;
        return used === undefined || used > latest ? opened : Math.max(used, opened);
      }),
  };
};

/** What a rental needs from this machine. */
export interface RentalPorts {
  readonly cloud: Pick<Cloud, "find" | "remove">;
  /** How to reach it. Undefined until it can take commands. */
  readonly ready: (
    machine: string,
    id: string,
  ) => Effect.Effect<Omit<Access, "key"> | undefined, CloudError>;
  readonly workspaces: Pick<WorkspaceHost["Service"], "status">;
  /** Tidies up what the machine itself wrote. */
  readonly forgetReport: (machine: string) => Effect.Effect<void, unknown>;
  readonly files: Pick<ReturnType<typeof makeFiles>, "change" | "current" | "unlessEnded" | "write" | "forget">;
  readonly door: ReturnType<typeof makeDoor>;
  /** Whether the machine answers, and is the one that reported. */
  readonly answers: (access: Access) => Effect.Effect<boolean>;
  /** The owner's budget, for machines that agents asked for. */
  readonly budget: {
    /** Sets the full price aside. */
    readonly reserve: (rental: Rental) => Effect.Effect<void, BudgetError>;
    /** Sets more aside, because it lasts longer than was asked. */
    readonly raise: (rental: Rental) => Effect.Effect<void, BudgetError>;
    readonly settle: (rental: Rental, bill: Bill) => Effect.Effect<void, BudgetError>;
    readonly allows: (rental: Rental) => Effect.Effect<boolean, BudgetError>;
  };
}

/** New commands do not go there anymore. */
export const isOver = ({ ending, stop, until }: Rental, now: number) =>
  ending || stop || now > until - LAST_CALL_MS;

/** A machine of a provider writes to the bucket that it is ready, or what went wrong. */
export const reported =
  (records: Pick<WorkspaceRecords["Service"], "report">, cloud: Pick<Cloud, "address">): RentalPorts["ready"] =>
  (machine, id) =>
    Effect.gen(function* () {
      const report = yield* Effect.orElseSucceed(records.report(machine), () => undefined);
      if (report === undefined) return undefined;
      const hostKey = READY.exec(report.trim())?.[1];
      if (hostKey === undefined)
        return yield* new CloudError({ detail: `${machine} could not get ready: ${report}` });
      return { address: yield* cloud.address(id), hostKey };
    });

/** What a machine that an agent asked for costs, if it is gone now. A minute at least. */
export const billOf = ({ agent, until, ranMs = 0 }: Rental, now: number) => {
  if (agent === undefined) return { cost: 0, until };
  const { from, price } = agent;
  // If the clock was set back, nobody knows how long it was there. So it was there until its end,
  // which is a little later than planned, because the provider counts from when it was made.
  const gone = now - from < ranMs ? until + LATE_MS : Math.min(now, until + LATE_MS);
  return { cost: costOf(price, Math.max(Math.min(gone, until) - from, 1)), until: gone };
};

/** Deletes a rented machine. Safe to repeat until it succeeds. */
export const end = Effect.fn("Rentals.end")(function* (ports: RentalPorts, rental: Rental) {
  const { cloud, files, door } = ports;
  // First, so that a try that fails halfway does not open the door again.
  if (!rental.ending) yield* files.change(rental, { ending: true });
  const finish = Effect.fnUntraced(function* (bill?: Bill) {
    if (bill !== undefined) yield* ports.budget.settle(rental, bill);
    yield* door.clear(rental);
    yield* files.forget(rental);
  });
  if (rental.bill !== undefined) return yield* finish(rental.bill);
  // Trouble with files here must not keep a machine that costs money.
  yield* Effect.ignore(door.clear(rental));
  // With its ID it can be deleted, also while the provider cannot say what there is.
  const found = yield* rental.id === null
    ? cloud.find(rental.machine)
    : Effect.orElseSucceed(cloud.find(rental.machine), () => undefined);
  const id = rental.id ?? found;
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
  yield* Effect.ignore(ports.forgetReport(rental.machine));
  if (rental.agent === undefined) return yield* finish();
  const now = yield* Clock.currentTimeMillis;
  // One that was still there after its end did not keep to it.
  const until = found === undefined ? rental.until : Math.max(rental.until, now);
  // One that never showed up can still do so.
  const bill = id === undefined ? "unknown" : billOf({ ...rental, until }, now);
  // Kept first, so that it stays the same however long the bucket does not answer.
  yield* files.change(rental, { bill });
  yield* finish(bill);
});

/** One look at a rented machine. The service repeats it. */
export const tend = Effect.fn("Rentals.tend")(function* (ports: RentalPorts, before: Rental) {
  const { cloud, files, workspaces, door } = ports;
  const now = yield* Clock.currentTimeMillis;
  let rental = before;
  if (rental.agent !== undefined) {
    const { ranMs = 0 } = rental;
    const { from } = rental.agent;
    const all = rental.until + LATE_MS - from;
    // If the clock was set back, it stays unknown how long this machine exists.
    const ran = now - from < ranMs ? Math.max(ranMs, all) : now - from;
    if (ran - ranMs >= LOOK_EVERY_MS)
      rental = (yield* files.change(rental, { ranMs: ran })) ?? rental;
  }
  if (rental.ending || now > rental.until) return yield* end(ports, rental);
  // Before the bucket is asked anything, which can take a while: an old `away` would go there without being asked.
  yield* door.closeOld(rental);
  // The owner can take the permission away on any machine. Without an answer, the time limit holds.
  if (
    rental.agent !== undefined &&
    !(yield* Effect.catch(ports.budget.allows(rental), ({ refused }) => Effect.succeed(!refused)))
  )
    return yield* end(ports, rental);
  if (rental.access === null) {
    if (rental.stop || now > rental.startBy + GRACE_MS) yield* end(ports, rental);
    return;
  }
  const { record, owned } = yield* workspaces.status(rental.name);
  // Without an answer from the bucket, it runs on here, and so do its commands there.
  const moved =
    record !== undefined &&
    !(record?.state === "active" && owned && record.workspace === rental.workspace);
  if (moved) return yield* end(ports, rental);
  const used = yield* door.usedAt(rental);
  if (isOver(rental, now)) {
    yield* door.close(rental);
    // Commands under way may finish.
    if (used === undefined || now - used > QUIET_MS) yield* end(ports, rental);
    return;
  }
  if (used !== undefined && now - used > rental.idleMs) return yield* end(ports, rental);
  // Without an answer from the bucket, this can be another workspace with the same name.
  if (record !== undefined)
    yield* files.unlessEnded(rental, door.open(rental, labelOf(rental), rental.access));
  // Also after the clock was set back.
  if (Math.abs(now - rental.seenAt) < LOOK_EVERY_MS) return;
  if ((yield* cloud.find(rental.machine)) === undefined) return yield* end(ports, rental);
  yield* files.change(rental, { seenAt: now, problem: null });
});

/** Asks the service to end it. True once no new commands go there. */
export const stop = Effect.fn("Rentals.stop")(function* (
  { files, door }: Pick<RentalPorts, "files" | "door">,
  rental: Rental,
) {
  yield* files.change(rental, { stop: true });
  for (let attempt = 0; attempt < 15; attempt += 1) {
    if (!(yield* door.isOpen(rental))) return true;
    yield* Effect.sleep("2 seconds");
  }
  return false;
});

/** Rents a machine and lets the workspace use it. `asked` has its file already. */
export const rent = (
  ports: RentalPorts,
  asked: Rental,
  request: {
    readonly seconds: number;
    readonly create: ReturnType<Cloud["create"]>;
  },
  key: string,
  tell: (text: string) => Effect.Effect<void>,
) => {
  const { files, door } = ports;
  const { machine } = asked;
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
    refused = true;
    if (rental.agent !== undefined) yield* ports.budget.reserve(rental);
    // Until here, ending it costs nothing.
    const current = yield* files.current(rental);
    if (current === undefined || current.ending || current.stop)
      return yield* new CloudError({ detail: "It was ended before it was there." });
    refused = false;
    yield* tell(
      rental.cloud === OWN ? "Asking for a container there…" : `Renting a machine from ${rental.cloud}…`,
    );
    const made = yield* request.create.pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          refused = error.refused === true;
        }),
      ),
    );
    const asAsked = made.seconds === request.seconds;
    const madeAt = yield* Clock.currentTimeMillis;
    const lasts = made.seconds > 0 ? made.seconds * 1000 : FOREVER_MS;
    yield* update({
      id: made.id,
      startBy: madeAt + PREPARED_WITHIN_MS,
      ...(asAsked ? {} : { until: madeAt + lasts }),
    });
    // A longer one could cost more, if nobody is there to end it.
    if (!asAsked) {
      if (rental.agent !== undefined) yield* Effect.ignore(ports.budget.raise(rental));
      return yield* new CloudError({
        detail: `${rental.cloud} does not keep to the time that was asked for. It says ${Math.floor(made.seconds / 60)} minutes. Try another number of hours.`,
      });
    }
    yield* tell("It gets the workspace image. This takes a minute or more.");
    const access = { ...(yield* waitFor("get ready", ports.ready(machine, made.id))), key };
    yield* waitFor(
      "answer over SSH",
      Effect.map(ports.answers(access), (yes) => (yes ? true : undefined)),
    );
    yield* update({ access, seenAt: yield* Clock.currentTimeMillis });
    // The service opens the door, if the workspace is still here and nobody ended it meanwhile.
    yield* waitFor(
      "take commands",
      Effect.map(door.isOpen(asked), (open) => (open ? true : undefined)),
    );
    return rental;
  }).pipe(
    Effect.onError(() =>
      Effect.gen(function* () {
        if (refused) {
          if (rental.agent !== undefined) {
            // If the bucket does not answer now, the service repeats it.
            yield* files.write({ ...rental, ending: true, bill: "free" });
            yield* ports.budget.settle(rental, "free");
          }
          return yield* files.forget(rental);
        }
        yield* tell("That did not work. Deleting what there is…");
        // Also if the service gave up on it: the provider can have answered after that.
        yield* files.write({ ...rental, ...(yield* files.current(rental)), ending: true });
        yield* ended;
      }).pipe(Effect.catch((error) => tell(error.message))),
    ),
  );
};
