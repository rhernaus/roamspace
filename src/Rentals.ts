/** The life of one rented machine, from the request to the deletion. */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Cloud, CloudError } from "./clouds.ts";
import type { WorkspaceHost } from "./Host.ts";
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
  /** If it does not have the workspace by then, it never will. */
  startBy: Schema.Finite,
  /** It had the workspace, so when it has not, it is done. */
  claimed: Schema.Boolean,
  /** The command that rented it gave up. */
  failed: Schema.Boolean,
  /** The workspace ran here before, and comes back here. */
  home: Schema.Boolean,
  /** Why it is not deleted yet. */
  problem: Schema.NullOr(Schema.String),
});
export type Rental = typeof Rental.Type;

export const PREPARED_WITHIN_MS = 30 * 60_000;
export const STARTED_WITHIN_MS = 40 * 60_000;
/** It saves every five minutes. When it does not, it may have died before its time. */
const SILENT_MS = 8 * 60_000;

/** What a rental needs from this machine. `keep` and `forget` are about its file. */
export interface RentalPorts<E> {
  readonly cloud: Cloud;
  readonly workspaces: Pick<WorkspaceHost["Service"], "status" | "release" | "takeBack">;
  readonly records: Pick<WorkspaceRecords["Service"], "report" | "forgetReport">;
  readonly keep: (rental: Rental) => Effect.Effect<void, E>;
  readonly forget: (rental: Rental) => Effect.Effect<void, E>;
}

const isThere = (
  rental: Rental,
  record: { readonly state: string; readonly machine: string } | null | undefined,
) => record?.state === "active" && record.machine === rental.machine;

/** Deletes a rented machine and brings the workspace back. Safe to repeat until it succeeds. */
export const end = Effect.fn("Rentals.end")(function* <E>(ports: RentalPorts<E>, rental: Rental) {
  const { cloud, workspaces } = ports;
  const { name, workspace, image, docker, machine } = rental;
  const takeBack = workspaces.takeBack({
    name,
    workspace,
    image,
    docker,
    from: machine,
    run: rental.home,
  });
  // Given back already. The work need not wait for a provider that is slow or down.
  if ((yield* workspaces.status(name)).record?.state === "saved") yield* Effect.ignore(takeBack);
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
  yield* takeBack;
  yield* Effect.ignore(ports.records.forgetReport(machine));
  yield* ports.forget(rental);
});

/** One look at a rented machine. The service repeats it. */
export const tend = Effect.fn("Rentals.tend")(function* <E>(ports: RentalPorts<E>, rental: Rental) {
  const { record } = yield* ports.workspaces.status(rental.name);
  const now = yield* Clock.currentTimeMillis;
  if (rental.failed || now > rental.until) return yield* end(ports, rental);
  if (record === undefined) return;
  if (!isThere(rental, record)) {
    if (rental.claimed || now > rental.startBy) yield* end(ports, rental);
    return;
  }
  if (!rental.claimed) yield* ports.keep({ ...rental, claimed: true });
  if (
    now - Date.parse(record?.savedAt ?? "") > SILENT_MS &&
    (yield* ports.cloud.find(rental.machine)) === undefined
  )
    yield* end(ports, { ...rental, claimed: true });
});

/** Rents a machine and moves the workspace there. `asked` is kept already, so the service knows it. */
export const rent = <E>(
  ports: RentalPorts<E>,
  asked: Rental,
  request: { readonly size: string | undefined; readonly seconds: number; readonly boot: string },
  tell: (text: string) => Effect.Effect<void>,
) => {
  const { cloud, workspaces, records } = ports;
  const { name, machine } = asked;
  let rental = asked;
  /** The provider said no, so there is nothing to delete. */
  let refused = false;
  /** The machine said that it could not start the workspace. */
  let broken = false;
  const update = (change: Partial<Rental>) =>
    Effect.suspend(() => {
      rental = { ...rental, ...change };
      return ports.keep(rental);
    });

  const reported = Effect.fn("Rentals.reported")(function* (wanted: string, withinMs: number) {
    const limit = (yield* Clock.currentTimeMillis) + withinMs;
    while ((yield* Clock.currentTimeMillis) < limit) {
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
    if (made.seconds < request.seconds)
      return yield* new CloudError({
        detail: `${rental.cloud} would end this machine after ${Math.floor(made.seconds / 60)} minutes. Ask for less with --hours.`,
      });
    yield* tell("It gets the workspace image. This takes a minute or more.");
    yield* reported(READY, PREPARED_WITHIN_MS);
    // The upload before the move takes part of this too.
    yield* update({ startBy: (yield* Clock.currentTimeMillis) + 2 * STARTED_WITHIN_MS });
    if (rental.home) {
      yield* tell(`Moving ${name}…`);
      yield* workspaces.release(name);
    }
    yield* reported(RUNNING, STARTED_WITHIN_MS);
    yield* update({ claimed: true });
    return rental;
  }).pipe(
    Effect.onError(() =>
      Effect.gen(function* () {
        if (refused) return yield* ports.forget(rental);
        const { record } = yield* workspaces.status(name);
        // Only the news was lost. Someone may be working there.
        if (!broken && isThere(rental, record)) {
          yield* update({ claimed: true });
          return yield* tell(
            `${name} did move to ${machine} and stays there. Get it back with \`roamspace recall ${name}\`.`,
          );
        }
        yield* tell("That did not work. Deleting the rented machine…");
        yield* update({ failed: true });
        yield* end(ports, rental);
      }).pipe(
        Effect.catch((error) =>
          tell(`This is not finished yet. The service keeps trying. ${(error as Error).message}`),
        ),
      ),
    ),
  );
};
