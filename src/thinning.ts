/** Which old saves the owner wants to keep, in all workspaces, and how a machine carries that out. */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeShared, type SharedRecords } from "./shared.ts";

/** All saves of the last `days`, then the last one of each day, and then of each month. */
export const Keep = Schema.Struct({
  days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 })),
  /** Counted from now, like `days`. 0 for none. */
  daily: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3650 })),
  /** In months. 0 for none. */
  monthly: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1200 })),
});
export type Keep = typeof Keep.Type;
/** What a new setup begins with. */
export const KEEP: Keep = { days: 2, daily: 30, monthly: 12 };

const Policy = Schema.Struct({
  version: Schema.Literal(1),
  /** Null to keep all. */
  keep: Schema.NullOr(Keep),
});

export class PolicyError extends Schema.TaggedError<PolicyError>()("PolicyError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

/** The owner's choice. It is in the storage, so every machine has the same one. */
export const makePolicy = (records: SharedRecords) => {
  const empty: typeof Policy.Type = { version: 1, keep: null };
  const shared = makeShared({
    records,
    key: "keep",
    what: "choice of old saves to keep",
    schema: Policy,
    empty,
    failed: (detail, _refused, cause) => new PolicyError({ detail, ...(cause === undefined ? {} : { cause }) }),
  });
  return {
    read: Effect.map(shared.read, ({ keep }) => keep),
    /** For a new setup. A choice that is there stays. */
    begin: shared.change((now) => Effect.succeed(now === empty ? { version: 1, keep: KEEP } : now)),
    write: (keep: Keep | null) => shared.change(() => Effect.succeed({ version: 1, keep })),
  };
};

type Trouble = { readonly message: string };

const EVERY_MS = 24 * 3_600_000;
const RETRY_MS = 3_600_000;

/** One look at all workspaces of this machine, to repeat every few minutes. */
export const makeThinning = (ports: {
  readonly policy: Effect.Effect<Keep | null, Trouble>;
  readonly names: Effect.Effect<ReadonlyArray<string>>;
  /** How many it deleted. Null if that is not up to this machine now. */
  readonly thin: (name: string, keep: Keep) => Effect.Effect<number | null, Trouble>;
  /** While no save is made. False if there was no such moment. */
  readonly alone: (name: string, work: Effect.Effect<void>) => Effect.Effect<boolean>;
  /** For `roamspace list`. Null when all is well. */
  readonly report: (name: string, problem: string | null) => Effect.Effect<void>;
}) => {
  /** When each is due again, unless the owner chooses something else. */
  const next = new Map<string, { readonly policy: string; readonly at: number }>();
  return Effect.gen(function* () {
    for (const name of yield* ports.names) {
      // Each time again: one workspace can take long, and the owner can change their mind.
      const keep = yield* ports.policy;
      const policy = JSON.stringify(keep);
      if (keep === null) {
        yield* ports.report(name, null);
        continue;
      }
      const due = next.get(name);
      if (due?.policy === policy && (yield* Clock.currentTimeMillis) < due.at) continue;
      const work = ports.thin(name, keep).pipe(
        Effect.flatMap((count) =>
          Effect.gen(function* () {
            yield* ports.report(name, null);
            if (count === null) return;
            next.set(name, { policy, at: (yield* Clock.currentTimeMillis) + EVERY_MS });
            yield* Effect.logInfo("Old saves deleted", { name, count });
          }),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            next.set(name, { policy, at: (yield* Clock.currentTimeMillis) + RETRY_MS });
            yield* ports.report(name, `Deleting old saves did not finish, and this tries again every hour. ${error.message}`);
          }),
        ),
      );
      yield* ports.alone(name, work);
    }
  });
};
