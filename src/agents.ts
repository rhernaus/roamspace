/** What the service answers when an agent asks, through `away`, what it can use or to rent a machine. */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { Answer, Ask } from "./asks.ts";
import { type Bill, type Budgets, BudgetError, costOf, spentIn, whyNot } from "./budget.ts";
import type { CloudError, Offer, Offers } from "./clouds.ts";
import type { WorkspaceHost } from "./Host.ts";
import { OWN } from "./pool.ts";
import { billOf, isOver, labelOf, type Rental, type RentalPorts } from "./Rentals.ts";

type Trouble = { readonly message: string };

/** How a rental uses the owner's budget. `host` is this machine. */
export const makeBudgetPort = (budgets: Budgets, host: string): RentalPorts["budget"] => ({
  reserve: ({ cloud, machine, name, workspace, until, agent }) => {
    const { size, price, from } = agent!;
    const hours = (until - from) / HOUR_MS;
    return budgets.reserve(cloud, { machine, name, workspace, host, size, price, from, hours });
  },
  raise: (rental) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      budgets.raise(rental.cloud, now, rental.machine, billOf(rental, rental.until)),
    ),
  settle: (rental: Rental, bill: Bill) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      budgets.settle(rental.cloud, now, rental.machine, bill),
    ),
  allows: ({ cloud, workspace }) =>
    Effect.map(
      budgets.read(cloud),
      ({ policies }) => policies.some((one) => one.workspace === workspace),
    ),
});

/** For the owner's own machines. */
export const FREE: RentalPorts["budget"] = {
  reserve: () => Effect.void,
  raise: () => Effect.void,
  settle: () => Effect.void,
  allows: () => Effect.succeed(true),
};

type Files = Pick<RentalPorts["files"], "change"> & {
  readonly all: Effect.Effect<ReadonlyArray<Rental>>;
};
const endThose = Effect.fn("agents.endThose")(function* (
  files: Files,
  which: (rental: Rental) => boolean,
) {
  for (const rental of yield* files.all)
    if (rental.agent !== undefined && which(rental)) yield* files.change(rental, { ending: true });
});
/** What the service does first. The SSH key of an unready machine was only in its memory. */
export const endUnready = (files: Files) => endThose(files, ({ access }) => access === null);
/**
 * Agents may not rent anymore, in the workspaces with these names or in all. What they rented on this
 * machine ends, whatever runs there and also if the bucket does not answer. Other machines read it there.
 */
export const forbid = Effect.fn("agents.forbid")(function* (
  budgets: Pick<Budgets, "forbid">,
  files: Files,
  cloud: string,
  names: ReadonlyArray<string> | null,
) {
  const written = yield* Effect.exit(
    Effect.mapError(
      budgets.forbid(cloud, yield* Clock.currentTimeMillis, names),
      (error) =>
        new BudgetError({
          ...error,
          detail: `Agents may still rent, so try this again. What they rented on this machine is being deleted. ${error.detail}`,
        }),
    ),
  );
  yield* endThose(
    files,
    (rental) => rental.cloud === cloud && (names === null || names.includes(rental.name)),
  );
  yield* written;
});

export interface AgentPorts {
  readonly machine: string;
  readonly workspaces: Pick<WorkspaceHost["Service"], "status">;
  readonly rentals: Effect.Effect<ReadonlyArray<Rental>>;
  /** The providers that this machine has a key for. */
  readonly clouds: Effect.Effect<ReadonlyArray<string>>;
  readonly offers: (cloud: string) => Effect.Effect<Offers, Trouble | CloudError>;
  /** The owner's other machines that lend. */
  readonly own: Effect.Effect<ReadonlyArray<Offer>, Trouble>;
  readonly budgets: Pick<Budgets, "read">;
  readonly burst: (input: {
    readonly name: string;
    /** What agents will call it. */
    readonly label: string;
    readonly cloud: string;
    readonly size: string;
    readonly hours: number;
    readonly idleMinutes: number;
    readonly agent: { readonly size: string; readonly price: number };
    readonly tell: (text: string) => Effect.Effect<void>;
  }) => Effect.Effect<Rental, Trouble>;
  /** False if new commands can still go there. */
  readonly stop: (rental: Rental) => Effect.Effect<boolean, Trouble>;
  /** Whether commands with `away` can go there. */
  readonly isOpen: (rental: Rental) => Effect.Effect<boolean, Trouble>;
  /** What this service gets right now, also before there is a file: the workspace, a slash and the label. */
  readonly renting: Set<string>;
}

/** The owner's own rentals wait longer. */
const IDLE_MINUTES = 15;
const HOURS = 1;
/** On a machine of the owner, waiting costs nothing, and starting again costs time. */
const OWN_IDLE_MINUTES = 60;
const OWN_HOURS = 12;
const HOUR_MS = 3_600_000;
/** `away` waits a little longer than this. Later, nobody would know about the machine. */
const DECIDED_WITHIN_MS = 60_000;
const READY_WITHIN_MS = 100_000;

const stateOf = (rental: Rental, now: number, currency?: string) => {
  if (isOver(rental, now)) return "is being deleted.";
  if (rental.access === null) return "is getting ready.";
  const until = `can be used until ${new Date(rental.until).toISOString().slice(11, 16)} UTC at the latest.`;
  if (rental.agent === undefined) return `${until} The owner got it.`;
  if (rental.cloud === OWN) return until;
  return `${until} It ${currency === undefined ? "costs money" : `cost ${money(billOf(rental, now).cost, currency)} so far`}.`;
};
/** The first name that is not taken: `small`, `small-2` and so on. */
export const freeLabel = (label: string, taken: ReadonlyArray<string>) => {
  for (let i = 1; ; i += 1) {
    const one = i === 1 ? label : `${label}-${i}`;
    if (!taken.includes(one)) return one;
  }
};
export const money = (millionths: number, currency: string) =>
  `${currency}${(Math.ceil(millionths / 1000) / 1000).toFixed(3).replace(/0$/u, "")}`;

export const answerAsk = Effect.fn("agents.answerAsk")(function* (
  ports: AgentPorts,
  name: string,
  question: Ask | null,
  reply: (answer: Answer) => Effect.Effect<void>,
) {
  if (question === null)
    return yield* reply({ state: "refused", text: "The service does not understand that. Use 1 to 72 hours and a size that `away --status` shows." });
  const { ask } = question;
  const now = yield* Clock.currentTimeMillis;
  const refuse = (text: string) => reply({ state: "refused", text });
  // Whoever asks does not wait long for a first answer.
  if (ask !== "status") yield* reply({ state: "working" });
  const all = Effect.map(ports.rentals, (found) => found.filter((one) => one.name === name));
  /** What this service is getting for this workspace, also before there is a file. */
  const getting = () =>
    [...ports.renting].flatMap((one) => (one.startsWith(`${name}/`) ? [one.slice(name.length + 1)] : []));
  /** For whoever asks for one that is there already, or almost. Nobody gets the same one twice. */
  const share = Effect.fnUntraced(function* (label: string) {
    let told = false;
    while ((yield* Clock.currentTimeMillis) - now < READY_WITHIN_MS) {
      const other = (yield* all).find((one) => labelOf(one) === label);
      const over =
        other === undefined
          ? !getting().includes(label)
          : isOver(other, yield* Clock.currentTimeMillis);
      if (over)
        return yield* reply({ state: "failed", text: "That did not work. See `away --status`." });
      if (other?.access && (yield* ports.isOpen(other)))
        return yield* reply({
          state: "ready",
          text: `This workspace has ${label} already. It ${stateOf(other, now)}${other.cloud === OWN ? "" : " For one more of that size, add --another."}`,
        });
      if (!told) yield* reply({ state: "working", text: `${label} is getting ready already.` });
      told = true;
      yield* Effect.sleep("2 seconds");
    }
  });

  if (ask === "stop") {
    const meant = (yield* all).filter((one) => question.size === undefined || labelOf(one) === question.size);
    const theirs = meant.filter((one) => one.agent !== undefined);
    if (theirs.length === 0)
      return yield* refuse(
        meant.length > 0
          ? "The owner got this machine, so only the owner ends it."
          : getting().some((one) => question.size === undefined || one === question.size)
            ? "It is getting ready. End it when it is there."
            : `This workspace has no ${question.size === undefined ? "extra machine" : `machine ${question.size}`}.`,
      );
    const names = theirs.map(labelOf).join(", ");
    const stopped = yield* Effect.forEach(theirs, ports.stop, { concurrency: "unbounded" });
    return yield* reply({
      state: "done",
      text: stopped.every((one) => one)
        ? `No new commands go to ${names} anymore. What this workspace has there is deleted when the commands under way are done.`
        : `${names}: this ends, but that takes longer than usual. New commands can still go there. See \`away --status\`.`,
    });
  }

  const { record, owned } = yield* ports.workspaces.status(name);
  if (record === undefined) return yield* refuse("The owner's bucket does not answer now.");
  if (record?.state !== "active" || !owned) return yield* refuse("This workspace is not active here.");
  const { workspace } = record;

  const own = yield* Effect.catch(ports.own, (error) =>
    Effect.as(Effect.logWarning(error.message), []),
  );
  const restOf = ({ cpus, busy = 0 }: Offer) => cpus - busy;
  const free = own.filter(({ unavailable }) => unavailable === null);
  const freeInWords = free.length > 0 ? ` These are free: ${free.map((one) => one.size).join(", ")}.` : "";
  let mine = own.find((one) => one.size === question.size);
  if (ask === "borrow" && question.size === undefined) {
    const used = (yield* all).map(labelOf);
    mine = free
      .filter((one) => !used.includes(one.size) && restOf(one) > (question.above ?? 0))
      .sort((a, b) => restOf(b) - restOf(a))[0];
  }
  if (ask === "borrow" && mine === undefined)
    return yield* refuse(
      question.size === undefined
        ? "No other machine of the owner has more to offer now."
        : `This workspace has no machine ${question.size}, and the owner has none with that name that lends.${freeInWords}`,
    );
  const size = mine?.size ?? question.size;

  /** The provider whose budget is for this workspace, or else any. */
  const clouds = yield* ports.clouds;
  let cloud: string | undefined = clouds[0];
  let budget = undefined;
  for (const one of mine === undefined ? clouds : []) {
    const known = yield* ports.budgets.read(one);
    if (!known.policies.some((entry) => entry.workspace === workspace)) continue;
    [cloud, budget] = [one, known];
    break;
  }
  if (ask === "rent" && budget === undefined && mine === undefined)
    return yield* refuse(`The owner has not allowed agents in this workspace to rent.${freeInWords}`);
  // Without one, what is rented can still be told.
  const market =
    cloud === undefined || mine !== undefined
      ? undefined
      : yield* Effect.catch(ports.offers(cloud), (error) =>
          Effect.as(Effect.logWarning(error.message), undefined),
        );

  if (ask === "status") {
    const policy = budget?.policies.find((entry) => entry.workspace === workspace);
    const rentals = yield* all;
    const known = rentals.map((one) => ({
      label: labelOf(one),
      isOwn: one.cloud === OWN,
      text: stateOf(one, now, market?.currency),
    }));
    return yield* reply({
      state: "done",
      status: {
        machine: ports.machine,
        own,
        used: [
          ...known,
          ...getting()
            .filter((label) => !known.some((one) => one.label === label))
            .map((label) => ({ label, isOwn: own.some((one) => one.size === label), text: "is getting ready." })),
        ],
        closed:
          clouds.length === 0
            ? "The owner has not added a cloud provider."
            : market === undefined
              ? `${cloud} does not answer now.`
              : policy
                ? null
                : "The owner has not allowed agents in this workspace to rent.",
        ...(market === undefined
          ? {}
          : { currency: market.currency, offers: market.offers, provider: market.left }),
        ...(policy && budget
          ? {
              left: Math.max(policy.month - spentIn(budget, workspace, now), 0),
              month: policy.month,
              hours: policy.hours,
              // Only what the owner allows, and why it does not fit now.
              ...(market === undefined
                ? {}
                : {
                    offers: market.offers
                      .filter((one) => policy.sizes.includes(one.size))
                      .map((one) => ({
                        ...one,
                        unavailable:
                          one.price === null
                            ? "nobody knows what it costs"
                            : (whyNot(budget, { ...one, workspace, price: one.price, from: now, hours: 1 }) ??
                              one.unavailable),
                      })),
                  }),
            }
          : {}),
      },
    });
  }

  if (size === undefined) return yield* refuse("Name a size.");
  // Another agent can have got it while the provider was asked.
  const latest = yield* all;
  const decidedAt = yield* Clock.currentTimeMillis;
  // From here until it is in `renting` without a pause, so that nobody else gets here meanwhile.
  const label =
    question.another === true && mine === undefined
      ? freeLabel(size, [...latest.map(labelOf), ...getting()])
      : size;
  const same = latest.find((one) => labelOf(one) === label);
  if (same !== undefined && isOver(same, decidedAt))
    return yield* refuse(`${label} is deleted when its last commands are done. Try again later.`);
  if (same !== undefined || getting().includes(label)) return yield* share(label);
  const hours = question.hours ?? (mine === undefined ? HOURS : OWN_HOURS);
  let price = 0;
  let most = "It is a machine of the owner, so it is free.";
  if (mine !== undefined) {
    if (mine.unavailable !== null)
      return yield* refuse(`${size} cannot be used now: ${mine.unavailable}.`);
  } else {
    if (market === undefined) return yield* refuse("The provider does not answer now.");
    const offer = market.offers.find((one) => one.size === size);
    if (!offer || offer.price === null) return yield* refuse(`There is no size ${size} with a known price.`);
    const reason = whyNot(budget!, { workspace, size, price: offer.price, from: now, hours });
    if (reason !== undefined) return yield* refuse(reason);
    if (offer.unavailable !== null) return yield* refuse(`${size} is not available: ${offer.unavailable}`);
    price = offer.price;
    most = `It costs ${money(costOf(price, hours * HOUR_MS), market.currency)} at most.`;
  }
  if (decidedAt - now > DECIDED_WITHIN_MS)
    return yield* refuse("The provider took too long to answer. Try again.");
  ports.renting.add(`${name}/${label}`);
  yield* reply({ state: "working", text: most });
  yield* Effect.logInfo("An agent gets a machine", { name, label, hours, most });
  yield* ports
    .burst({
      ...{ name, label, size, hours },
      ...(mine === undefined
        ? { cloud: cloud!, idleMinutes: IDLE_MINUTES }
        : { cloud: OWN, idleMinutes: OWN_IDLE_MINUTES }),
      agent: { size, price },
      tell: (text) => Effect.logInfo(text, { name }),
    })
    .pipe(
      Effect.andThen(reply({ state: "ready", text: `${label} is ready. ${most}` })),
      Effect.catch((error) =>
        // The rest can hold what the machine printed at its start.
        error instanceof BudgetError || mine !== undefined
          ? Effect.andThen(Effect.logInfo(error.message, { name }), refuse(error.message))
          : Effect.andThen(
              Effect.logWarning(error.message, { name }),
              reply({ state: "failed", text: "That did not work. If there is a machine, it is being deleted. The owner's log says why." }),
            ),
      ),
      Effect.ensuring(Effect.sync(() => ports.renting.delete(`${name}/${label}`))),
    );
}, (effect, _ports, name, _ask, reply) =>
  // Whoever asked waits for an answer, also after a mistake in here.
  Effect.catchCause(effect, (cause) =>
    Effect.andThen(
      Effect.logWarning(cause, { name }),
      reply({ state: "failed", text: "The service could not answer. The owner's log says why." }),
    ),
  ));
