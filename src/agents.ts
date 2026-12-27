/** What the service answers when an agent asks, through `away`, what it can use or to rent a machine. */
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type { Answer, Ask } from "./asks.ts";
import { type Approvals, isApproved, labelFor, typedFor, type Wanted } from "./approvals.ts";
import { type Bill, type Budgets, BudgetError, CAP_CURRENCY, costOf, spentIn, whyNever, whyNot, whyNotTotal } from "./budget.ts";
import type { CloudError, Offer, Offers } from "./clouds.ts";
import type { WorkspaceHost } from "./Host.ts";
import { OWN, RENTED } from "./pool.ts";
import { type Said, THREAD } from "./t3.ts";
import { billOf, isOver, isSame, labelOf, type Rental, type RentalPorts } from "./Rentals.ts";

type Trouble = { readonly message: string };

/** How a rental uses the owner's budget. `host` is this machine. */
export const makeBudgetPort = (budgets: Budgets, host: string): RentalPorts["budget"] => ({
  reserve: ({ cloud, machine, name, workspace, until, agent }) => {
    const { from, ...wish } = agent!;
    const hours = (until - from) / HOUR_MS;
    return budgets.reserve(cloud, { machine, name, workspace, host, ...wish, from, hours });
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

/** A machine that this service gets, for as long as it has no file. Look here before you look at the files. */
interface Getting {
  readonly name: string;
  readonly size: string;
  readonly isOwn: boolean;
  /** There is one already, so nobody knows yet what this one will be called. */
  readonly another: boolean;
  /** An agent ended it already. */
  isOver: boolean;
}

export interface AgentPorts {
  readonly machine: string;
  readonly workspaces: Pick<WorkspaceHost["Service"], "status">;
  readonly rentals: Effect.Effect<ReadonlyArray<Rental>>;
  /** The providers that this machine has a key for, and where agents can rent. */
  readonly clouds: Effect.Effect<ReadonlyArray<string>>;
  readonly offers: (cloud: string) => Effect.Effect<Offers, Trouble | CloudError>;
  /** The owner's other machines that lend. */
  readonly own: Effect.Effect<ReadonlyArray<Offer>, Trouble>;
  readonly budgets: Pick<Budgets, "read" | "total">;
  readonly approvals: Approvals;
  /** The last messages of a thread. */
  readonly chat: (name: string, thread: string) => Effect.Effect<ReadonlyArray<Said>, Trouble>;
  /** Where commands with `away --relay` go, for an agent. Undefined without a session. */
  readonly relay: (name: string) => Effect.Effect<string | undefined>;
  readonly burst: (input: {
    readonly name: string;
    readonly cloud: string;
    readonly size: string;
    readonly hours: number;
    readonly idleMinutes: number;
    readonly agent: { readonly size: string; readonly price: number; readonly approved?: boolean };
    readonly another: boolean;
    /** Called when it has a file. False if an agent ended it before that. */
    readonly onFile: () => boolean;
    readonly tell: (text: string) => Effect.Effect<void>;
  }) => Effect.Effect<Rental, Trouble>;
  /** False if new commands can still go there. */
  readonly stop: (rental: Rental) => Effect.Effect<boolean, Trouble>;
  /** Whether commands with `away` can go there. */
  readonly isOpen: (rental: Rental) => Effect.Effect<boolean, Trouble>;
  readonly getting: Set<Getting>;
  /** How often agents ended everything in a workspace. */
  readonly stops: Map<string, number>;
}

/** The owner's own rentals wait longer. */
const IDLE_MINUTES = 15;
const HOURS = 1;
/** On a machine of the owner, waiting costs nothing, and starting again costs time. */
const OWN_IDLE_MINUTES = 60;
const OWN_HOURS = 12;
const HOUR_MS = 3_600_000;
/** `away` waits for 20 seconds, and some providers have long price lists. The next time, those are known. */
const STATUS_WITHIN = "12 seconds";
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
export const money = (millionths: number, currency: string) =>
  `${currency}${(Math.ceil(millionths / 1000) / 1000).toFixed(3).replace(/0$/u, "")}`;

/** The user can do something about it, so this says what. */
const mayNot = ([cloud]: ReadonlyArray<string>) =>
  cloud === undefined
    ? "Agents cannot rent, because the owner has not added a cloud provider that agents can use. They can, with `roamspace cloud add`."
    : `The owner has not allowed agents in this workspace to rent. They can, with \`roamspace cloud budget ${cloud}\`.`;

export const answerAsk = Effect.fn("agents.answerAsk")(function* (
  ports: AgentPorts,
  name: string,
  question: Ask | null,
  reply: (answer: Answer) => Effect.Effect<void>,
) {
  if (question === null)
    return yield* reply({ state: "refused", text: "The service does not understand that. If roamspace was just updated, the user first has to restart this workspace. Otherwise, use 1 to 72 hours and a size that `away --rent` shows." });
  const { ask } = question;
  const now = yield* Clock.currentTimeMillis;
  const refuse = (text: string) => reply({ state: "refused", text });
  // Whoever asks does not wait long for a first answer.
  if (ask !== "status") yield* reply({ state: "working" });
  const all = Effect.map(ports.rentals, (found) => found.filter((one) => one.name === name));
  const nameOf = ({ size, isOwn }: Getting) => (isOwn ? size : `${RENTED}${size}`);
  const getting = () => [...ports.getting].filter((one) => one.name === name && !one.isOver);
  const stops = () => ports.stops.get(name) ?? 0;
  const stopsBefore = stops();
  /** For whoever asks for one that is there already, or almost. Nobody gets a second one by accident. */
  const share = Effect.fnUntraced(function* (
    what: string,
    isIt: (rental: Rental) => boolean,
    isComing: (one: Getting) => boolean,
  ) {
    let told = false;
    while ((yield* Clock.currentTimeMillis) - now < READY_WITHIN_MS) {
      const at = yield* Clock.currentTimeMillis;
      const comes = getting().some(isComing);
      const other = (yield* all).find((one) => isIt(one) && !isOver(one, at));
      if (other === undefined && !comes)
        return yield* reply({ state: "failed", text: "That did not work. See `away --status`." });
      if (other?.access && (yield* ports.isOpen(other)))
        return yield* reply({
          state: "ready",
          text: `This workspace has ${labelOf(other)} already. It ${stateOf(other, now)}${other.cloud === OWN ? "" : " For one more of that size, add --another."}`,
        });
      if (!told) yield* reply({ state: "working", text: `${what} is getting ready already.` });
      told = true;
      yield* Effect.sleep("2 seconds");
    }
  });

  if (ask === "stop") {
    const { size } = question;
    // Also for whoever is still asking the provider. Those without a file stop when they would get one.
    if (size === undefined) ports.stops.set(name, stops() + 1);
    const early = getting().filter((one) => size === undefined || (!one.another && nameOf(one) === size));
    for (const one of early) one.isOver = true;
    const meant = (yield* all).filter((one) => size === undefined || labelOf(one) === size);
    const theirs = meant.filter((one) => one.agent !== undefined);
    if (theirs.length + early.length === 0)
      return yield* refuse(
        meant.length > 0
          ? "The owner got this machine, so only the owner ends it."
          : `This workspace has no ${size === undefined ? "extra machine" : `machine ${size}`}.`,
      );
    const names = [...theirs.map(labelOf), ...early.map(nameOf)].join(", ");
    const stopped = yield* Effect.forEach(theirs, ports.stop, { concurrency: "unbounded" });
    return yield* reply({
      state: "done",
      text: stopped.every((one) => one)
        ? `No new commands go to ${names} anymore. What this workspace has there is deleted when the commands under way are done.`
        : `${names}: this ends, but that takes longer than usual. New commands can still go there. See \`away --status\`.`,
    });
  }

  const { record, owned } = yield* ports.workspaces.status(name);
  if (record === undefined) return yield* refuse("The owner's storage does not answer now.");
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
    const used = (yield* all).filter((one) => one.cloud === OWN).map(labelOf);
    mine = free
      .filter((one) => !used.includes(one.size) && restOf(one) > (question.above ?? 0))
      .sort((a, b) => restOf(b) - restOf(a))[0];
  }
  // An older `away` would send every project there without a word.
  if (question.byName !== true && ((ask === "rent" && mine === undefined) || (ask === "borrow" && question.size?.startsWith(RENTED) === true)))
    return yield* refuse(
      `This workspace still has an older \`away\`, which would go to a rented machine without being asked. So the user first has to restart it once: \`roamspace restart ${name}\`.`,
    );
  // Someone rented it already, and it is not there yet. This waits for it, and rents nothing.
  if (ask === "borrow" && question.size?.startsWith(RENTED) === true) {
    const wanted = question.size;
    const isIt = (one: Rental) => labelOf(one) === wanted;
    const isComing = (one: Getting) => !one.another && nameOf(one) === wanted;
    if (getting().some(isComing) || (yield* all).some(isIt)) return yield* share(wanted, isIt, isComing);
  }
  if (ask === "borrow" && mine === undefined)
    return yield* refuse(
      question.size === undefined
        ? "No other machine of the owner has more to offer now."
        : `This workspace has no machine ${question.size}, and the owner has none with that name that lends.${freeInWords}`,
    );
  const size = mine?.size ?? question.size;

  /** The providers with a budget for this workspace. */
  const clouds = yield* ports.clouds;
  const together = { concurrency: "unbounded" } as const;
  const known = yield* Effect.forEach(
    mine === undefined ? clouds : [],
    (cloud) => Effect.map(ports.budgets.read(cloud), (budget) => ({ cloud, budget })),
    together,
  );
  const allowed = known.flatMap(({ cloud, budget }) => {
    const policy = budget.policies.find((entry) => entry.workspace === workspace);
    return policy === undefined ? [] : [{ cloud, budget, policy }];
  });
  if (ask === "rent" && allowed.length === 0 && mine === undefined)
    return yield* refuse(`${mayNot(clouds)}${freeInWords}`);
  const total = allowed.length === 0 ? undefined : yield* ports.budgets.total(workspace);
  /** Why a provider gave no answer, for whoever asks. */
  const problems = new Map<string, string>();
  // Without an answer, what is rented can still be told.
  const marketOf = (cloud: string, within: Duration.Input = "Infinity") =>
    Effect.timeoutOrElse(ports.offers(cloud), {
      duration: within,
      orElse: () => Effect.fail<Trouble>({ message: `it took longer than ${String(within)}. Try again in a minute` }),
    }).pipe(
      Effect.catch(({ message }) => {
        problems.set(cloud, message.replace(/\s+/gu, " ").replace(/\.$/u, "").slice(0, 300));
        return Effect.as(Effect.logWarning(message), undefined);
      }),
    );
  const silent = (cloud: string) => `${cloud} cannot be used now: ${problems.get(cloud)}.`;

  if (ask === "status") {
    const coming = getting().filter((one) => !one.another);
    const rentals = yield* all;
    const relay = yield* ports.relay(name);
    const markets = yield* Effect.forEach(
      known,
      ({ cloud, budget }) =>
        Effect.map(marketOf(cloud, STATUS_WITHIN), (market) => {
          const policy = budget.policies.find((entry) => entry.workspace === workspace);
          const offers = market?.offers ?? [];
          const about: { cloud: string; currency?: string; note?: string | null; problem?: string } =
            market === undefined ? { cloud, problem: problems.get(cloud)! } : { cloud, currency: market.currency, note: market.left };
          // Without permission, agents can still tell the user what there is.
          if (policy === undefined) return { ...about, offers };
          return {
            ...about,
            left: Math.max(policy.month - spentIn(budget, workspace, now), 0),
            month: policy.month,
            hours: policy.hours,
            others: offers.map(({ size }) => size).filter((one) => !policy.sizes.includes(one)),
            offers: offers
              .filter((one) => policy.sizes.includes(one.size))
              .map((one) => {
                const wish = { ...one, workspace, price: one.price ?? 0, from: now, hours: 1 };
                // Why it does not fit now.
                const no = one.price === null ? "nobody knows what it costs" : (whyNever(budget, wish) ?? one.unavailable);
                if (no !== null) return { ...one, unavailable: no };
                return (whyNot(budget, wish) ?? whyNotTotal(total, wish)) === undefined
                  ? one
                  : { ...one, unavailable: "over the budget, so the user has to approve it", asks: true };
              }),
          };
        }),
      together,
    );
    const used = rentals.map((one) => ({
      label: labelOf(one),
      isOwn: one.cloud === OWN,
      text: stateOf(one, now, markets.find(({ cloud }) => cloud === one.cloud)?.currency),
    }));
    /** For an older `away`, which knows one provider. */
    const mayRent = allowed.length === 0 ? markets : markets.filter((one) => "month" in one);
    const first = mayRent.find(({ currency }) => currency !== undefined) ?? mayRent[0];
    return yield* reply({
      state: "done",
      status: {
        machine: ports.machine,
        rented: null,
        ...(relay === undefined ? {} : { relay }),
        own,
        used: [
          ...used,
          ...coming
            .filter((one) => !used.some(({ label }) => label === nameOf(one)))
            .map((one) => ({ label: nameOf(one), isOwn: one.isOwn, text: "is getting ready." })),
        ],
        closed:
          mayRent.length > 0 && mayRent.every(({ currency }) => currency === undefined)
            ? mayRent.map(({ cloud }) => silent(cloud)).join(" ")
            : allowed.length > 0
              ? null
              : mayNot(clouds),
        providers: markets,
        ...(total === undefined ? {} : { total: { left: Math.max(total.month - total.at(now), 0), month: total.month, currency: CAP_CURRENCY } }),
        ...(first === undefined ? {} : { ...first, provider: first.note ?? null }),
      },
    });
  }

  if (size === undefined) return yield* refuse("Name a size.");
  // The sizes of the providers have different names, so a size says which one it is.
  const chosen = allowed.find(({ policy }) => policy.sizes.includes(size)) ?? (allowed.length === 1 ? allowed[0] : undefined);
  if (mine === undefined && chosen === undefined)
    return yield* refuse(`The owner allows only these sizes: ${allowed.flatMap(({ cloud, policy }) => policy.sizes.map((one) => `${one} (${cloud})`)).join(", ")}.`);
  const market = chosen === undefined ? undefined : yield* marketOf(chosen.cloud);
  const { thread } = question;
  const chat =
    thread !== undefined && ports.approvals.waits(workspace, thread)
      ? yield* Effect.catch(ports.chat(name, thread), (error) => Effect.as(Effect.logWarning(error.message), []))
      : [];
  // Another agent can have got it while the provider was asked.
  const isOwn = mine !== undefined;
  const another = !isOwn && question.another === true;
  const isIt = (one: Rental) => isSame(one, size, isOwn);
  const isComing = (one: Getting) => one.size === size && one.isOwn === isOwn;
  const wasComing = getting().some(isComing);
  const same = (yield* all).filter(isIt);
  const decidedAt = yield* Clock.currentTimeMillis;
  // From here until it is in `getting` without a pause, so that nobody else gets here meanwhile.
  if (stops() !== stopsBefore)
    return yield* refuse("An agent ended all extra machines of this workspace meanwhile. Ask again if you still need one.");
  const isThere = wasComing || getting().some(isComing) || same.some((one) => !isOver(one, decidedAt));
  if (isThere && !another) return yield* share(size, isIt, isComing);
  if (isOwn && same.length > 0)
    return yield* refuse(`${size} is deleted when its last commands are done. Try again later.`);
  const hours = mine === undefined ? (question.hours ?? HOURS) : Math.min(question.hours ?? OWN_HOURS, OWN_HOURS);
  let price = 0;
  let approved = false;
  let wanted: Wanted | undefined;
  let most = "It is a machine of the owner, so it is free.";
  if (mine !== undefined) {
    if (mine.unavailable !== null)
      return yield* refuse(`${size} cannot be used now: ${mine.unavailable}.`);
  } else {
    const { cloud, budget } = chosen!;
    if (market === undefined) return yield* refuse(silent(cloud));
    const offer = market.offers.find((one) => one.size === size);
    if (!offer || offer.price === null) return yield* refuse(`There is no size ${size} with a known price.`);
    const wish = { workspace, size, price: offer.price, from: now, hours };
    const never = whyNever(budget, wish);
    if (never !== undefined) return yield* refuse(never);
    if (offer.unavailable !== null) return yield* refuse(`${size} is not available: ${offer.unavailable}`);
    if (total !== undefined && market.currency !== CAP_CURRENCY)
      return yield* refuse(`This workspace has a maximum in ${CAP_CURRENCY}, and ${cloud} has other prices.`);
    const cost = money(costOf(offer.price, hours * HOUR_MS), market.currency);
    if (thread !== undefined) wanted = { workspace, thread, cloud, size, hours, another, cost };
    const over = whyNot(budget, wish) ?? whyNotTotal(total, wish);
    if (over !== undefined) {
      if (thread === undefined)
        return yield* refuse(`${over} The user can approve more, but only for an agent in a thread of T3 Code, and this did not come from one: ${THREAD} is not set. Is it set? Then this workspace has an older \`away\`, and the user has to restart it once.`);
      const approval = ports.approvals.ask(wanted!, decidedAt);
      if (!isApproved(chat, approval))
        return yield* refuse(
          `${over} So ask the user, in this thread. Use your tool for questions, with only this question. Say why you need it, and give two options: "No", and exactly this one:\n\n  ${labelFor(approval)}\n\nIf they choose that, run the same command once more. If they do not, do not ask again. Without such a tool, they can type: ${typedFor(approval)}\n\nDid another thread delegate this to you? Then they can also answer there. Only their own answer counts, and not that of an agent.`,
        );
      approved = true;
    }
    price = offer.price;
    most = `It is from ${chosen!.cloud}, and costs ${money(costOf(price, hours * HOUR_MS), market.currency)} at most${market.withoutTraffic === true ? ", and data that it sends out can cost extra" : ""}.${approved ? " The user approved that." : ""}`;
  }
  if (decidedAt - now > DECIDED_WITHIN_MS)
    return yield* refuse("The provider took too long to answer. Try again.");
  // An approval is for one rental, also if that fails.
  if (wanted !== undefined) ports.approvals.use(wanted);
  const mineNow = { name, size, isOwn, another, isOver: false };
  ports.getting.add(mineNow);
  yield* reply({ state: "working", text: most });
  yield* Effect.logInfo("An agent gets a machine", { name, size, hours, most });
  yield* ports
    .burst({
      ...{ name, size, hours, another, onFile: () => ports.getting.delete(mineNow) && !mineNow.isOver },
      ...(mine === undefined
        ? { cloud: chosen!.cloud, idleMinutes: IDLE_MINUTES }
        : { cloud: OWN, idleMinutes: OWN_IDLE_MINUTES }),
      agent: { size, price, ...(approved ? { approved } : {}) },
      tell: (text) => Effect.logInfo(text, { name }),
    })
    .pipe(
      Effect.flatMap((rental) => reply({ state: "ready", text: `${labelOf(rental)} is ready. ${most}` })),
      Effect.catch((error) =>
        // The rest can hold what the machine printed at its start.
        error instanceof BudgetError || mine !== undefined
          ? Effect.andThen(
              Effect.logInfo(error.message, { name }),
              // Another rental was faster. The next time, it says what the user can do.
              refuse(error instanceof BudgetError ? `${error.message} If you still need it, run the same command once more.` : error.message),
            )
          : Effect.andThen(
              Effect.logWarning(error.message, { name }),
              reply({ state: "failed", text: "That did not work. If there is a machine, it is being deleted. The owner's log says why." }),
            ),
      ),
      Effect.ensuring(Effect.sync(() => ports.getting.delete(mineNow))),
    );
}, (effect, _ports, name, _ask, reply) =>
  // Whoever asked waits for an answer, also after a mistake in here.
  Effect.catchCause(effect, (cause) =>
    Effect.andThen(
      Effect.logWarning(cause, { name }),
      reply({ state: "failed", text: "The service could not answer. The owner's log says why." }),
    ),
  ));
