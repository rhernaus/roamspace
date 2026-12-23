/**
 * The owner's machines that run commands for workspaces on their others. One object in the bucket. A
 * machine that lends writes there how busy it is, and one that borrows writes what it wants.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import packageJson from "../package.json" with { type: "json" };
import { Address, CloudError, type Offer } from "./clouds.ts";
import { Access } from "./rented.ts";
import { makeShared, type SharedRecords } from "./shared.ts";

/** What a rental from the owner's own machines has as its provider. */
export const OWN = "own";

const PublicKey = Schema.String.check(Schema.isPattern(/^ssh-ed25519 [A-Za-z0-9+/=]+$/u));

/** One empty container, for one workspace. */
export const Loan = Schema.Struct({
  /** The rental's name. The lender names files after it. */
  machine: Schema.String.check(Schema.isPattern(/^roamspace-[0-9a-f]{8}$/u)),
  /** The machine and the workspace that use it. */
  from: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  image: Schema.String.check(Schema.isPattern(/^\w[\w.:/@+-]*$/u)),
  /** The only key that may enter. */
  publicKey: PublicKey,
  /** It ends by itself then, in milliseconds since 1970. */
  until: Schema.Finite,
  /** Or after this long without anyone in it, if the machine that asked is gone. */
  idleMinutes: Schema.Int,
  /** The lender writes this once it runs. */
  ready: Schema.NullOr(Schema.Struct({ address: Address, hostKey: Access.fields.hostKey })),
  /** Or why it does not. */
  problem: Schema.NullOr(Schema.String),
});
export type Loan = typeof Loan.Type;

const Lender = Schema.Struct({
  /** When it wrote this. */
  at: Schema.Finite,
  version: Schema.NonEmptyString,
  cpus: Schema.Int,
  /** For the container. The rest stays free for the owner. */
  memoryGb: Schema.Finite,
  /** How many CPUs have work. Can be more than there are. */
  busy: Schema.Finite,
  overloaded: Schema.Boolean,
  loan: Schema.NullOr(Loan),
});
export type Lender = typeof Lender.Type;

const Pool = Schema.Struct({ lenders: Schema.Record(Schema.String, Lender) });
export type Pool = typeof Pool.Type;

/** A lender writes every minute. After this, it is off, or cannot reach the bucket. */
export const SILENT_MS = 4 * 60_000;
/** After this, a machine that does not lend anymore is not worth mentioning. */
const FORGET_MS = 24 * 60 * 60_000;
/** Without an answer to the question for a container, it can still have got through. Not after this. */
export const ASKED_WITHIN_MS = 2 * 60_000;

const refuse = (detail: string) => new CloudError({ detail, refused: true });

export const makePool = (records: SharedRecords) => {
  const shared = makeShared({
    records,
    key: "pool",
    what: "list of machines that lend",
    schema: Pool,
    empty: { lenders: {} },
    failed: (detail, refused, cause) => new CloudError({ detail, refused, cause }),
  });
  return {
    read: shared.read,
    /** Changes what is known of one machine. Undefined removes it, and the same value writes nothing. */
    change: (
      name: string,
      next: (lender: Lender | undefined) => Lender | undefined | CloudError,
    ) =>
      shared.change((pool) => {
        const { [name]: _, ...others } = pool.lenders;
        const lender = Object.hasOwn(pool.lenders, name) ? pool.lenders[name] : undefined;
        const changed = next(lender);
        if (changed instanceof CloudError) return Effect.fail(changed);
        if (changed === lender) return Effect.succeed(pool);
        return Effect.succeed({
          lenders: changed === undefined ? others : { ...others, [name]: changed },
        });
      }),
  };
};
export type PoolPorts = ReturnType<typeof makePool>;

export const BUSY = "it is overloaded itself";
/** For the workspace `name` on `host`, which asks only if it has no machine. */
const whyNot = (
  lender: Lender,
  now: number,
  { host, name }: { readonly host: string; readonly name: string },
): string | undefined => {
  const minutes = Math.floor((now - lender.at) / 60_000);
  if (now - lender.at > SILENT_MS) return `nothing was heard of it for ${minutes} minutes`;
  if (lender.version !== packageJson.version)
    return `it has roamspace ${lender.version}, and this machine ${packageJson.version}`;
  const { loan } = lender;
  // One of its own that it does not know anymore keeps nobody out.
  if (loan !== null && !(loan.from === host && loan.name === name))
    return `${loan.name} on ${loan.from} uses it`;
  if (lender.overloaded) return BUSY;
  return undefined;
};

/** Since when this machine keeps seeing the same sign of life of a lender, by its own clock. */
export type Heard = Map<string, { readonly at: number; readonly since: number; readonly last: number }>;

/** What a workspace on this machine can do with the others. Like a provider, but for free. */
export const makeOwn = (
  pool: PoolPorts,
  host: string,
  heard: Heard,
  /** Whether a container that this machine uses can still be entered. */
  answers: (machine: string) => Effect.Effect<boolean>,
) => {
  /** After a time without the bucket, a lender first gets the chance to write again. */
  const isSilent = (name: string, at: number, now: number) => {
    const known = heard.get(name);
    const since =
      known?.at === at && Math.abs(now - known.last) < SILENT_MS / 2 ? known.since : now;
    heard.set(name, { at, since, last: now });
    return now - since > SILENT_MS;
  };
  const loanOf = (machine: string) =>
    Effect.map(pool.read, ({ lenders }) => {
      for (const [name, lender] of Object.entries(lenders))
        if (lender.loan?.machine === machine) return { name, lender, loan: lender.loan };
      return undefined;
    });
  return {
    /** What the workspace `name` can use. */
    offers: (name: string) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const { lenders } = yield* pool.read;
        return Object.entries(lenders)
          .filter(([one, { at }]) => one !== host && now - at < FORGET_MS)
          .map(
            ([size, lender]): Offer => ({
              size,
              cpus: lender.cpus,
              memoryGb: lender.memoryGb,
              price: 0,
              busy: lender.busy,
              unavailable: whyNot(lender, now, { host, name }) ?? null,
            }),
          );
      }),
    /** Asks for a container there. Safe to repeat. */
    create: (lender: string, asked: Omit<Loan, "from" | "ready" | "problem">) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* pool.change(lender, (known) => {
          if (known?.loan?.machine === asked.machine) return known;
          if (known === undefined || lender === host)
            return refuse(`${lender} does not lend. Run \`roamspace machine lend\` on it.`);
          const reason = whyNot(known, now, { host, name: asked.name });
          if (reason !== undefined) return refuse(`${lender} cannot be used now: ${reason}.`);
          // Without the comment at its end.
          const publicKey = asked.publicKey.split(" ").slice(0, 2).join(" ");
          return { ...known, loan: { ...asked, publicKey, from: host, ready: null, problem: null } };
        });
      }),
    /** How to reach it. Undefined until it runs. */
    ready: (machine: string) =>
      Effect.gen(function* () {
        const found = yield* Effect.orElseSucceed(loanOf(machine), () => "unknown" as const);
        if (found === "unknown") return undefined;
        if (found === undefined) return yield* refuse("The machine that lends ended it.");
        if (isSilent(found.name, found.lender.at, yield* Clock.currentTimeMillis))
          return yield* refuse(`Nothing was heard of ${found.name} for a while.`);
        if (found.loan.problem !== null)
          return yield* refuse(`${found.name} could not start it: ${found.loan.problem}`);
        return found.loan.ready === null ? undefined : { ...found.loan.ready, own: found.name };
      }),
    /**
     * A lender that is silent only counts while its container answers: it can have lost the bucket, and
     * commands run on. If not, it cleans up later.
     */
    find: (machine: string) =>
      Effect.gen(function* () {
        const found = yield* loanOf(machine);
        const now = yield* Clock.currentTimeMillis;
        if (found === undefined) return undefined;
        const isThere = !isSilent(found.name, found.lender.at, now) || (yield* answers(machine));
        return isThere ? machine : undefined;
      }),
    /** The lender deletes what has no loan. */
    remove: (machine: string) =>
      Effect.gen(function* () {
        const found = yield* loanOf(machine);
        if (found !== undefined)
          yield* pool.change(found.name, (known) =>
            known?.loan?.machine === machine ? { ...known, loan: null } : known,
          );
      }),
  };
};
export type Own = ReturnType<typeof makeOwn>;
