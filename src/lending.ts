/**
 * The side that lends: makes the containers here match what src/pool.ts says. Every look starts from
 * what there is, so it does not matter where an earlier one stopped.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import packageJson from "../package.json" with { type: "json" };
import { BUSY, type Lender, type Loan, type PoolPorts } from "./pool.ts";

type Trouble = { readonly message: string };

/** What the owner decided on this machine. */
export interface Lending {
  /** One of its addresses, which the others can reach. */
  readonly address: string;
}

export interface LendingPorts {
  /** This machine's name. */
  readonly host: string;
  /** Undefined if it does not lend. */
  readonly lending: Effect.Effect<Lending | undefined, Trouble>;
  readonly pool: PoolPorts;
  /** Loans that have a container here. */
  readonly kept: Effect.Effect<
    ReadonlyArray<{ readonly machine: string; readonly running: boolean }>,
    Trouble
  >;
  /** Gets the image. This can take minutes. */
  readonly prepare: (loan: Loan) => Effect.Effect<void, Trouble>;
  /** Starts it with a new disk, and says how to reach it once it runs. */
  readonly start: (
    loan: Loan,
    options: Lending & { readonly seconds: number },
  ) => Effect.Effect<{ readonly port: number; readonly hostKey: string }, Trouble>;
  /** Deletes it with its disk. Safe to repeat. */
  readonly end: (machine: string) => Effect.Effect<void, Trouble>;
  readonly load: Effect.Effect<Pick<Lender, "cpus" | "memoryGb" | "busy" | "overloaded">>;
}

const REFRESH_MS = 60_000;
/** The one that asked reads why it did not work, and takes it back. If not, the next one can. */
const PROBLEM_MS = 5 * 60_000;

export const makeLender = (ports: LendingPorts) => {
  const { host, pool } = ports;
  /** The loan that is being started. */
  let starting: string | undefined;
  const problems = new Map<string, number>();
  /** It does not lend, and nothing is left. Then a look costs nothing. */
  let done = false;
  /** This service told the others that it lends. */
  let isListed = false;

  const change = (loan: Loan, next: Partial<Loan> | null) =>
    pool.change(host, (mine) =>
      mine?.loan?.machine === loan.machine
        ? { ...mine, loan: next === null ? null : { ...mine.loan, ...next } }
        : mine,
    );
  /** Not for one that runs: its key can have been told without this machine knowing that it was. */
  const fail = (loan: Loan, problem: string) =>
    pool.change(host, (mine) =>
      mine?.loan?.machine === loan.machine && mine.loan.ready === null
        ? { ...mine, loan: { ...mine.loan, problem } }
        : mine,
    );

  const start = Effect.fn("lending.start")(function* (loan: Loan) {
    yield* Effect.logInfo("Lending a container", { to: `${loan.name} on ${loan.from}` });
    yield* ports.prepare(loan);
    // Much can have changed meanwhile. What the owner decides here comes last, because the bucket can be slow.
    const wanted = (yield* pool.read).lenders[host]?.loan?.machine === loan.machine;
    const lending = yield* ports.lending;
    const seconds = Math.floor((loan.until - (yield* Clock.currentTimeMillis)) / 1000);
    if (lending === undefined || !wanted || seconds <= 0) return;
    if ((yield* ports.load).overloaded) return yield* fail(loan, BUSY);
    const { port, hostKey } = yield* ports.start(loan, { ...lending, seconds });
    // If it is not wanted anymore, the next look deletes it.
    const ready = { address: { host: lending.address, port, user: "t3" }, hostKey };
    yield* Effect.retry(change(loan, { ready }), { times: 5, schedule: Schedule.spaced("3 seconds") });
  });

  /** The service repeats this. */
  const look = Effect.gen(function* () {
    // What is read below can be from before it was ready.
    const isStarting = starting !== undefined;
    const lending = yield* ports.lending;
    if (lending === undefined && done && !isStarting && !isListed) return;
    const kept = yield* ports.kept;
    done = lending === undefined && kept.length === 0 && !isStarting;
    // One that stopped never comes back: its disk would be empty, and the other side counts on what is
    // there. This does not wait for the bucket.
    for (const { machine, running } of kept)
      if (lending === undefined || (!running && !isStarting)) yield* ports.end(machine);
    if (lending === undefined) {
      // The command does this too. An earlier look can have been too late for that.
      if (isListed) yield* pool.change(host, () => undefined);
      isListed = false;
      return;
    }

    // Without the bucket, what runs goes on. It ends by itself.
    const mine = (yield* pool.read).lenders[host];
    if (mine !== undefined) isListed = true;
    const now = yield* Clock.currentTimeMillis;
    // Another version of this program told what it can do. This one first does that itself.
    const isMine = mine?.version === packageJson.version;
    if (!isStarting && isMine) yield* match(mine, kept, now);
    if (isMine && Math.abs(now - mine.at) < REFRESH_MS) return;
    const load = yield* ports.load;
    if ((yield* ports.lending) === undefined) return;
    isListed = true;
    yield* pool.change(host, (known) => {
      const loan = known?.loan ?? null;
      const isOld = loan !== null && loan.ready === null && known?.version !== packageJson.version;
      return {
        ...load,
        at: now,
        version: packageJson.version,
        loan: isOld ? { ...loan, problem: "it was just updated. Try again in a minute" } : loan,
      };
    });
  });

  /** Makes the containers match the loan. */
  const match = Effect.fnUntraced(function* (
    { loan }: Lender,
    kept: Effect.Success<LendingPorts["kept"]>,
    now: number,
  ) {
    const runs = kept.some((one) => one.machine === loan?.machine && one.running);
    const isGood = loan !== null && loan.problem === null && now <= loan.until && (loan.ready === null || runs);
    for (const { machine, running } of kept)
      if (running && !(isGood && machine === loan.machine)) yield* ports.end(machine);
    if (loan === null) return;
    if (loan.problem !== null) {
      const since = problems.get(loan.machine) ?? now;
      problems.set(loan.machine, since);
      if (now - since > PROBLEM_MS) yield* change(loan, null);
    } else if (!isGood) yield* change(loan, null);
    else if (loan.ready === null) {
      starting = loan.machine;
      yield* start(loan).pipe(
        Effect.catch((error) =>
          Effect.andThen(
            Effect.logWarning(error.message, { lent: loan.machine }),
            fail(loan, error.message.slice(-500)),
          ),
        ),
        // Repeated by a later look, from the start.
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            starting = undefined;
          }),
        ),
        Effect.forkDetach,
      );
    }
  });
  return { look };
};
