/**
 * What agents may rent, and what they rented. One object in the bucket per provider, so all machines
 * of an owner share one budget. Every change replaces the version that it was based on.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { StorageUnavailableError, WorkspaceRecords } from "./Records.ts";

/** Money is in millionths of the provider's currency, so that sums are exact. */
const Money = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Policy = Schema.Struct({
  /** For each calendar month, in UTC. */
  month: Money,
  /** In the provider's own words. */
  sizes: Schema.Array(Schema.NonEmptyString),
  /** One rental at most. */
  hours: Schema.Int,
  /** The workspaces whose agents may rent. A new one with an old name does not count. */
  for: Schema.Array(
    Schema.Struct({ name: Schema.NonEmptyString, workspace: Schema.NonEmptyString }),
  ),
});
export type Policy = typeof Policy.Type;

const Entry = Schema.Struct({
  machine: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  workspace: Schema.NonEmptyString,
  /** The owner's machine that rented it. */
  host: Schema.NonEmptyString,
  size: Schema.NonEmptyString,
  /** Per hour. */
  price: Money,
  /** In milliseconds since 1970. */
  from: Schema.Finite,
  /** It is gone by then. */
  until: Schema.Finite,
  /** The most it can cost, until it is known what it did cost. */
  cost: Money,
  settled: Schema.Boolean,
});
export type Entry = typeof Entry.Type;

const Budget = Schema.Struct({
  /** Null if agents may not rent. */
  policy: Schema.NullOr(Policy),
  rentals: Schema.Array(Entry),
});
export type Budget = typeof Budget.Type;
const decode = Schema.decodeEffect(Schema.fromJsonString(Budget));
const encode = Schema.encodeEffect(Schema.fromJsonString(Budget));

/** What agents ask for. */
export interface Wish extends Pick<Entry, "workspace" | "size" | "price" | "from"> {
  readonly hours: number;
}
/** What is known when a machine is gone. `free` if it was never made. */
export const Bill = Schema.Union([
  Schema.Literals(["free", "unknown"]),
  Schema.Struct({ cost: Money, until: Schema.Finite }),
]);
export type Bill = typeof Bill.Type;

/** The provider's clock starts when it has made the machine, which can take several tries. */
export const LATE_MS = 15 * 60_000;
/** A machine can cost money for each start, and a confused agent starts many. */
const PER_DAY = 10;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Longer ago than any month that still counts. */
const KEEP_MS = 100 * DAY_MS;

export class BudgetError extends Schema.TaggedError<BudgetError>()("BudgetError", {
  detail: Schema.String,
  /** The answer is no. Otherwise it is not known whether the change was made. */
  refused: Schema.Boolean,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}
const refuse = (detail: string) => new BudgetError({ detail, refused: true });

/** Rounded up to whole minutes, and up again to the smallest amount. */
export const costOf = (price: number, ms: number) =>
  Math.ceil((price * Math.ceil(Math.max(ms, 0) / 60_000)) / 60);

const monthOf = (at: number) => new Date(at).toISOString().slice(0, 7);

/** What the rentals of one month cost. One that crosses into the next counts in full in both. */
export const spentIn = (budget: Budget, at: number) =>
  budget.rentals
    .filter(({ from, until }) => monthOf(from) <= monthOf(at) && monthOf(at) <= monthOf(until))
    .reduce((sum, { cost }) => sum + cost, 0);

/** Why this may not be rented, or undefined. */
export const whyNot = (
  { policy, rentals }: Budget,
  { workspace, size, price, from, hours }: Wish,
): string | undefined => {
  if (policy === null) return "The owner has not set a budget for agents.";
  if (!policy.for.some((one) => one.workspace === workspace))
    return "The owner's budget is not for this workspace.";
  if (!policy.sizes.includes(size))
    return `The owner allows only these sizes: ${policy.sizes.join(", ")}.`;
  if (!(Number.isInteger(hours) && hours >= 1 && hours <= policy.hours))
    return `The owner allows 1 to ${policy.hours} whole hours at a time.`;
  if (rentals.filter((one) => one.from > from - DAY_MS).length >= PER_DAY)
    return `Agents rented ${PER_DAY} machines in the last 24 hours, and that is the limit.`;
  const cost = costOf(price, hours * HOUR_MS);
  for (const at of [from, from + hours * HOUR_MS + LATE_MS])
    if (spentIn({ policy, rentals }, at) + cost > policy.month)
      return `It could cost more than what is left of the budget for ${monthOf(at)}.`;
  return undefined;
};

export const makeBudgets = (records: Pick<WorkspaceRecords["Service"], "readBudget" | "writeBudget">) => {
  const unknown = (cause: StorageUnavailableError) =>
    new BudgetError({ detail: `The budget cannot be reached. ${cause.message}`, refused: false, cause });
  const load = Effect.fn("budget.load")(function* (cloud: string) {
    const stored = yield* Effect.mapError(records.readBudget(cloud), unknown);
    if (stored === undefined) return { budget: { policy: null, rentals: [] } as Budget, etag: null };
    // Never start over: what was spent would be forgotten.
    const budget = yield* Effect.mapError(
      decode(stored.text),
      (cause) => new BudgetError({ detail: "The budget is unreadable.", refused: true, cause }),
    );
    return { budget, etag: stored.etag };
  });
  /** `next` gets the newest version, and must give the same result when it is repeated. */
  const change = Effect.fn("budget.change")(function* (
    cloud: string,
    now: number,
    next: (budget: Budget) => Budget | BudgetError,
  ) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const { budget, etag } = yield* load(cloud);
      const changed = next(budget);
      if (changed instanceof BudgetError) return yield* changed;
      if (changed === budget) return;
      const rentals = changed.rentals.filter(({ until }) => until > now - KEEP_MS);
      const text = yield* Effect.orDie(encode({ ...changed, rentals }));
      if (yield* Effect.mapError(records.writeBudget(cloud, text, etag), unknown)) return;
      yield* Effect.sleep(`${50 * (attempt + 1)} millis`);
    }
    return yield* new BudgetError({ detail: "The budget keeps changing. Try again.", refused: true });
  });

  return {
    read: (cloud: string) => Effect.map(load(cloud), ({ budget }) => budget),
    setPolicy: (cloud: string, now: number, policy: Policy | null) =>
      change(cloud, now, (budget) =>
        budget.policy === null && policy === null ? budget : { ...budget, policy },
      ),
    /** Sets the full price aside. Only after this may the machine be made. */
    reserve: (cloud: string, wish: Wish & Pick<Entry, "machine" | "name" | "host">) => {
      const { hours, ...entry } = wish;
      const attempt = change(cloud, entry.from, (budget) => {
        // An earlier try did get through.
        if (budget.rentals.some(({ machine }) => machine === entry.machine)) return budget;
        const reason = whyNot(budget, wish);
        if (reason !== undefined) return refuse(reason);
        const reserved = {
          ...entry,
          until: entry.from + hours * HOUR_MS + LATE_MS,
          cost: costOf(entry.price, hours * HOUR_MS),
          settled: false,
        };
        return { ...budget, rentals: [...budget.rentals, reserved] };
      });
      return Effect.retry(attempt, { times: 2, while: (error) => !error.refused });
    },
    /** The provider made a machine that can cost more than what was set aside. */
    raise: (cloud: string, now: number, machine: string, most: Exclude<Bill, string>) =>
      change(cloud, now, (budget) => {
        const entry = budget.rentals.find((one) => one.machine === machine);
        if (entry === undefined || entry.settled || entry.cost >= most.cost) return budget;
        const rentals = budget.rentals.map((one) => (one === entry ? { ...one, ...most } : one));
        return { ...budget, rentals };
      }),
    /** Replaces the full price by what it was. It stays if nobody knows. */
    settle: (cloud: string, now: number, machine: string, bill: Bill) =>
      change(cloud, now, (budget) => {
        const entry = budget.rentals.find((one) => one.machine === machine);
        if (entry === undefined || entry.settled) return budget;
        const rentals = budget.rentals.flatMap((one) =>
          one !== entry
            ? [one]
            : bill === "free"
              ? []
              : [{ ...one, ...(bill === "unknown" ? {} : bill), settled: true }],
        );
        return { ...budget, rentals };
      }),
  };
};
export type Budgets = ReturnType<typeof makeBudgets>;
