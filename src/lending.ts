/**
 * The side that lends: makes the containers here match what src/pool.ts says. Every look starts from
 * what there is, so it does not matter where an earlier one stopped.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import packageJson from "../package.json" with { type: "json" };
import { type Lender, type Loan, type PoolPorts, whyBusy } from "./pool.ts";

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
    options: Lending & { readonly seconds: number; readonly memoryGb: number },
  ) => Effect.Effect<{ readonly port: number; readonly hostKey: string }, Trouble>;
  /** Deletes it with its disk. Safe to repeat. */
  readonly end: (machine: string) => Effect.Effect<void, Trouble>;
  /** `promised` is the memory that containers here may take already, in gigabytes. */
  readonly load: (
    promised: number,
  ) => Effect.Effect<Pick<Lender, "cpus" | "memoryGb" | "memory" | "busy" | "overloaded">>;
}

const REFRESH_MS = 60_000;
/** The one that asked reads why it did not work, and takes it back. If not, the next one can. */
const PROBLEM_MS = 5 * 60_000;

export const makeLender = (ports: LendingPorts) => {
  const { host, pool } = ports;
  const preparing = Semaphore.makeUnsafe(1);
  /** The loans that are being started. */
  const starting = new Set<string>();
  const problems = new Map<string, number>();
  /** What each container may take, from before it starts until it is gone. */
  const given = new Map<string, number>();
  const promised = (except?: string) =>
    [...given].reduce((sum, [machine, memoryGb]) => sum + (machine === except ? 0 : memoryGb), 0);
  /** It does not lend, and nothing is left. Then a look costs nothing. */
  let done = false;
  /** This service told the others that it lends. */
  let isListed = false;

  /** Only when it is gone, its memory is free again. */
  const end = (machine: string) => Effect.tap(ports.end(machine), () => Effect.sync(() => given.delete(machine)));

  /** Changes one loan, if it is still there. Null removes it, and undefined leaves it. */
  const change = ({ machine }: Loan, next: (loan: Loan) => Partial<Loan> | null | undefined) =>
    pool.change(host, (mine) => {
      const loan = mine?.loans.find((one) => one.machine === machine);
      const changed = loan && next(loan);
      if (mine === undefined || changed === undefined) return mine;
      return {
        ...mine,
        loans: mine.loans.flatMap((one) =>
          one.machine !== machine ? [one] : changed === null ? [] : [{ ...one, ...changed }],
        ),
      };
    });
  /** Not for one that runs: its key can have been told without this machine knowing that it was. */
  const fail = (loan: Loan, problem: string) =>
    change(loan, ({ ready }) => (ready === null ? { problem } : undefined));

  const start = Effect.fn("lending.start")(function* (loan: Loan) {
    yield* Effect.logInfo("Lending a container", { to: `${loan.name} on ${loan.from}` });
    // Not twice at the same time: two of them would do all the work twice, in the same folder.
    yield* Semaphore.withPermit(preparing, ports.prepare(loan));
    // Much can have changed meanwhile. What the owner decides here comes last, because the bucket can be slow.
    const wanted = (yield* pool.read).lenders[host]?.loans.some((one) => one.machine === loan.machine);
    const lending = yield* ports.lending;
    const seconds = Math.floor((loan.until - (yield* Clock.currentTimeMillis)) / 1000);
    if (lending === undefined || !wanted || seconds <= 0) return;
    const { memoryGb, ...load } = yield* Effect.suspend(() => ports.load(promised(loan.machine)));
    const busy = whyBusy({ ...load, memoryGb });
    if (busy !== undefined) return yield* fail(loan, busy);
    given.set(loan.machine, memoryGb);
    const { port, hostKey } = yield* ports.start(loan, { ...lending, seconds, memoryGb });
    // If it is not wanted anymore, the next look deletes it.
    const ready = { address: { host: lending.address, port, user: "t3" }, hostKey };
    yield* Effect.retry(change(loan, () => ({ ready, memoryGb })), { times: 5, schedule: Schedule.spaced("3 seconds") });
  });

  /** The service repeats this. */
  const look = Effect.gen(function* () {
    // What is read below can be from before those were ready.
    const early = new Set(starting);
    const lending = yield* ports.lending;
    if (lending === undefined && done && early.size === 0 && !isListed) return;
    const kept = yield* ports.kept;
    done = lending === undefined && kept.length === 0 && early.size === 0;
    // One that stopped never comes back: its disk would be empty, and the other side counts on what is
    // there. This does not wait for the bucket.
    for (const { machine, running } of kept)
      if (lending === undefined || (!running && !early.has(machine))) yield* end(machine);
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
    // This service can have started after them.
    for (const { machine, memoryGb = 0 } of mine?.loans ?? [])
      if (!given.has(machine) && kept.some((one) => one.machine === machine)) given.set(machine, memoryGb);
    for (const machine of given.keys())
      if (!early.has(machine) && !starting.has(machine) && !kept.some((one) => one.machine === machine)) given.delete(machine);
    // Another version of this program told what it can do. This one first does that itself.
    const isMine = mine?.version === packageJson.version;
    if (isMine) yield* match(mine, kept.filter(({ machine }) => !early.has(machine)), early, now);
    if (isMine && Math.abs(now - mine.at) < REFRESH_MS) return;
    const load = yield* ports.load(promised());
    if ((yield* ports.lending) === undefined) return;
    isListed = true;
    yield* pool.change(host, (known) => ({
      ...load,
      at: now,
      version: packageJson.version,
      loans: (known?.loans ?? []).map((loan) =>
        loan.ready === null && known?.version !== packageJson.version
          ? { ...loan, problem: "it was just updated. Try again in a minute" }
          : loan,
      ),
    }));
  });

  /** Makes the containers match the loans. Those that are being started come later. */
  const match = Effect.fnUntraced(function* (
    { loans }: Lender,
    kept: Effect.Success<LendingPorts["kept"]>,
    early: ReadonlySet<string>,
    now: number,
  ) {
    const running = new Set(kept.flatMap((one) => (one.running ? [one.machine] : [])));
    const isGood = ({ machine, problem, until, ready }: Loan) =>
      problem === null && now <= until && (ready === null || running.has(machine));
    for (const machine of running)
      if (!loans.some((loan) => loan.machine === machine && isGood(loan))) yield* end(machine);
    for (const loan of loans.filter(({ machine }) => !early.has(machine))) {
      const { machine } = loan;
      if (loan.problem !== null) {
        const since = problems.get(machine) ?? now;
        problems.set(machine, since);
        if (now - since > PROBLEM_MS) yield* change(loan, () => null);
      } else if (!isGood(loan)) yield* change(loan, () => null);
      else if (loan.ready === null) {
        starting.add(machine);
        yield* start(loan).pipe(
          Effect.catch((error) =>
            Effect.andThen(
              Effect.logWarning(error.message, { lent: machine }),
              fail(loan, error.message.slice(-500)),
            ),
          ),
          // Repeated by a later look, from the start.
          Effect.ignore,
          Effect.ensuring(Effect.sync(() => starting.delete(machine))),
          Effect.forkDetach,
        );
      }
    }
  });
  return { look };
};
