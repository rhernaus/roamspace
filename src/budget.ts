/**
 * What agents may rent, and what they rented. One object in the bucket per provider, so all machines
 * of an owner share one budget. Every change replaces the version that it was based on.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeShared, type SharedRecords } from "./shared.ts";

/** Money is in millionths of the provider's currency, so that sums are exact. */
const Money = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Limits = Schema.Struct({
  /** For each calendar month, in UTC. */
  month: Money,
  /** In the provider's own words. */
  sizes: Schema.Array(Schema.NonEmptyString),
  /** One rental at most. */
  hours: Schema.Int,
});
export type Limits = typeof Limits.Type;
/** A new workspace with an old name is another one. */
const Whose = Schema.Struct({ name: Schema.NonEmptyString, workspace: Schema.NonEmptyString });
const Policy = Schema.Struct({ ...Whose.fields, ...Limits.fields });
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
  /** One for each workspace whose agents may rent. */
  policies: Schema.Array(Policy),
  rentals: Schema.Array(Entry),
});
export type Budget = typeof Budget.Type;
/** Until 0.6.1, the workspaces shared one amount. */
const Shared = Schema.Struct({
  policy: Schema.NullOr(Schema.Struct({ ...Limits.fields, for: Schema.Array(Whose) })),
  rentals: Schema.Array(Entry),
});
/** If others share it or spent some of it, the owner has to say again how much each may spend. */
const renewed = (stored: Budget | typeof Shared.Type): Budget => {
  if ("policies" in stored) return stored;
  const { policy, rentals } = stored;
  if (policy === null) return { policies: [], rentals };
  const { for: whose, ...limits } = policy;
  const [only] = whose;
  const alone =
    only !== undefined &&
    whose.length === 1 &&
    rentals.every(({ workspace }) => workspace === only.workspace);
  return { policies: alone ? [{ ...only, ...limits }] : [], rentals };
};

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

/** What a workspace's rentals of one month cost. One that crosses into the next counts in full in both. */
export const spentIn = ({ rentals }: Pick<Budget, "rentals">, workspace: string, at: number) =>
  rentals
    .filter((one) => one.workspace === workspace)
    .filter(({ from, until }) => monthOf(from) <= monthOf(at) && monthOf(at) <= monthOf(until))
    .reduce((sum, { cost }) => sum + cost, 0);

/** Why this may not be rented, or undefined. */
export const whyNot = (
  { policies, rentals }: Budget,
  { workspace, size, price, from, hours }: Wish,
): string | undefined => {
  const policy = policies.find((one) => one.workspace === workspace);
  if (policy === undefined) return "The owner has not set a budget for this workspace.";
  if (!policy.sizes.includes(size))
    return `The owner allows only these sizes: ${policy.sizes.join(", ")}.`;
  if (!(Number.isInteger(hours) && hours >= 1 && hours <= policy.hours))
    return `The owner allows 1 to ${policy.hours} whole hours at a time.`;
  const recent = rentals.filter((one) => one.workspace === workspace && one.from > from - DAY_MS);
  if (recent.length >= PER_DAY)
    return `Agents in this workspace rented ${PER_DAY} machines in the last 24 hours, and that is the limit.`;
  const cost = costOf(price, hours * HOUR_MS);
  for (const at of [from, from + hours * HOUR_MS + LATE_MS])
    if (spentIn({ rentals }, workspace, at) + cost > policy.month)
      return `It could cost more than what is left of the budget for ${monthOf(at)}.`;
  return undefined;
};

export const makeBudgets = (records: SharedRecords) => {
  const budgetOf = (cloud: string) =>
    makeShared({
      records,
      key: `budgets/${cloud}`,
      what: "budget",
      schema: Schema.Union([Budget, Shared]),
      empty: { policies: [], rentals: [] },
      failed: (detail, refused, cause) => new BudgetError({ detail, refused, cause }),
    });
  const change = (cloud: string, now: number, next: (budget: Budget) => Budget | BudgetError) =>
    budgetOf(cloud).change((stored) => {
      const budget = renewed(stored);
      const changed = next(budget);
      if (changed instanceof BudgetError) return Effect.fail(changed);
      // The old one would still count for a machine with an older version.
      if (changed === budget && "policies" in stored) return Effect.succeed(stored);
      const rentals = changed.rentals.filter(({ until }) => until > now - KEEP_MS);
      return Effect.succeed({ ...changed, rentals });
    });

  return {
    read: (cloud: string) => Effect.map(budgetOf(cloud).read, renewed),
    /** Replaces what these workspaces had. */
    allow: (cloud: string, now: number, policies: ReadonlyArray<Policy>) =>
      change(cloud, now, (budget) => {
        const others = budget.policies.filter(({ name }) => !policies.some((one) => one.name === name));
        return { ...budget, policies: [...others, ...policies] };
      }),
    /** For the workspaces with these names, or for all. */
    forbid: (cloud: string, now: number, names: ReadonlyArray<string> | null) =>
      change(cloud, now, (budget) => {
        const policies = budget.policies.filter(({ name }) => names !== null && !names.includes(name));
        return policies.length === budget.policies.length ? budget : { ...budget, policies };
      }),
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
