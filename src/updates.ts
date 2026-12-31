/**
 * One update of all machines. Someone asks for it on one of them, or approves it in the chat of a workspace. That machine updates itself
 * first. Only if its new version runs, it writes in the storage which version the others have to get. Each of them looks there once a
 * minute, and gets it from the official release by itself. So they do not have to reach each other.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import packageJson from "../package.json" with { type: "json" };
import { type Approvals, howToAsk, isApproved } from "./approvals.ts";
import type { Answer, Ask } from "./asks.ts";
import { type AllSaid, FAILS, type Fails, kindOf, SAYS, SILENT_MS } from "./machines.ts";
import { StorageUnavailableError } from "./Records.ts";
import type { Asked } from "./restarts.ts";
import { makeShared, type SharedRecords } from "./shared.ts";
import { type Said, THREAD } from "./t3.ts";
import { isNewer, notesOf } from "./update.ts";

const What = Schema.Literals(Object.keys(FAILS) as [Fails, ...Array<Fails>]);
/** `what` is for all machines, and the message only for this one. */
export class UpdateError extends Schema.TaggedError<UpdateError>()("UpdateError", { what: What, detail: Schema.String }) {
  override get message(): string {
    return this.detail;
  }
}

/** Every later version has to be able to read what is here, and the other way around. So only add to it. */
const Wanted = Schema.Struct({
  /** From an official release, whoever writes this. */
  version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/u)),
  /** Then also restart the workspaces that need it for this version. */
  restart: Schema.Boolean,
  /** When someone asked, which tells one from the next. */
  at: Schema.Finite,
  /** When someone asked for that restart, if the last question was only for the version. Who took a restart back does not get it again by that. */
  restartAt: Schema.optionalKey(Schema.Finite),
});
export type Wanted = typeof Wanted.Type;

/** Apart from what the machines say of themselves: an older version drops what it does not know from an object that it changes. */
export const makeWanted = (records: SharedRecords) => {
  const shared = makeShared({
    records,
    key: "update",
    what: "version that all your machines have to get",
    schema: Schema.NullOr(Wanted),
    empty: null,
    failed: (detail, rejected, cause) => new StorageUnavailableError({ detail, rejected, cause }),
  });
  return {
    read: shared.read,
    /** Never an older one than someone asked for already. A machine that was off can still have to restart its workspaces for an earlier question. */
    ask: (wanted: Wanted) =>
      shared.change((before) =>
        Effect.succeed(
          before !== null && isNewer(before.version, wanted.version)
            ? before
            : before?.version === wanted.version && before.restart && !wanted.restart
              ? { ...wanted, restart: true, restartAt: before.restartAt ?? before.at }
              : wanted,
        ),
      ),
  };
};

/** Each machine looks once a minute. One that did not see it after this is off, or does not reach the storage. */
const SEEN_WITHIN_MS = 5 * 60_000;
const LOOK_EVERY = "5 seconds";

export interface UpdateInput {
  readonly here: string;
  /** What this machine has now, and the others have to get. */
  readonly version: string;
  readonly restart: boolean;
  /** From just before this machine's service restarted. */
  readonly since: number;
  /** Nobody looks at what this tells. */
  readonly isAlone: boolean;
  readonly said: Effect.Effect<AllSaid, { readonly message: string }>;
  readonly ask: (wanted: Wanted) => Effect.Effect<void, Error>;
  /** Of the workspaces here. Only this machine knows what they wait for, and why one failed. */
  readonly restarts: Effect.Effect<ReadonlyArray<Asked>, { readonly message: string }>;
  readonly tell: (text: string) => Effect.Effect<void>;
}

/**
 * After this machine got the new version: lets the others follow, and tells how that goes. They do it by themselves, so it goes on
 * without this. Gives what failed, the machines that will do it later, and without `restart` the workspaces that still need one.
 */
export const updateOthers = Effect.fn("updates.updateOthers")(function* ({ here, version, restart, since, isAlone, said, ask, restarts, tell }: UpdateInput) {
  // systemd does not say if a service ends right after its start. What the new one writes itself does.
  const began = yield* Clock.currentTimeMillis;
  let before: AllSaid | undefined;
  while (before === undefined) {
    // The storage can be on this machine, and then it just restarted too.
    const all = yield* Effect.orElseSucceed(said, (): AllSaid => ({}));
    const mine = all[here];
    if (mine !== undefined && mine.version === version && mine.at >= since) before = all;
    else if ((yield* Clock.currentTimeMillis) - began >= SEEN_WITHIN_MS)
      return yield* new UpdateError({
        what: "start",
        detail: `This machine has ${version}, but its service does not say that it runs. So nothing was asked of your other machines. See \`journalctl --user -u roamspace\`.`,
      });
    else yield* Effect.sleep(LOOK_EVERY);
  }
  const at = yield* Clock.currentTimeMillis;
  yield* ask({ version, restart, at });
  const [failed, off]: [Array<string>, Array<string>] = [[], []];
  const outdated = restart ? [] : [...(before[here]!.outdated ?? [])];
  if (isAlone) return { failed, off, outdated };

  interface Known {
    /** What it wrote last, by its own clock, and since when this knows that. */
    wrote: number;
    heard: number;
    /** How long it can take until it has seen this. */
    readonly patience: number;
    hasIt: boolean;
    /** Its workspaces that still have to restart, with the kind of wait that this told of each. */
    readonly left: Map<string, string>;
  }
  const names = Object.keys(before).filter((name) => name !== here);
  const open = new Map(
    [...(restart ? [here] : []), ...names].map((name): [string, Known] => {
      const wrote = before[name]!.at;
      // One that is off already does it later.
      return [name, { wrote, heard: at, patience: at - wrote > SILENT_MS ? 0 : SEEN_WITHIN_MS, hasIt: name === here, left: new Map() }];
    }),
  );
  if (open.size > 0)
    yield* tell(
      `\n${[
        ...(names.length > 0 ? ["Your other machines get it by themselves within some minutes."] : []),
        ...(restart ? ["A workspace that has to restart for this version does that as soon as no agent in it is busy. If there is a new image too, the first one on a machine can take minutes."] : []),
      ].join(" ")}\nCtrl-C ends only this output.`,
    );
  const done: Array<string> = [];
  yield* Effect.gen(function* () {
    for (;;) {
      const all = yield* Effect.orElseSucceed(said, () => undefined);
      const now = yield* Clock.currentTimeMillis;
      const details = open.has(here) ? yield* Effect.orElseSucceed(restarts, () => []) : [];
      for (const [name, known] of all === undefined ? [] : open) {
        const mine = all![name];
        if (mine !== undefined && mine.at !== known.wrote) Object.assign(known, { wrote: mine.at, heard: now });
        const update = mine?.update;
        const hasSeen = update !== undefined && update.at >= at;
        if (hasSeen ? now - known.heard >= SILENT_MS : now - at >= known.patience) {
          off.push(name);
          open.delete(name);
          continue;
        }
        if (!hasSeen) continue;
        if (isNewer(version, mine!.version)) {
          if (update.problem === undefined) continue;
          failed.push(`${name}: ${update.problem}. It says more: \`roamspace status\` there.`);
          open.delete(name);
          continue;
        }
        if (!known.hasIt) yield* tell(`✓ ${name} too.`);
        known.hasIt = true;
        const [on, there] = name === here ? ["", ""] : [` on ${name}`, ` on ${name}`];
        const of = (workspace: string) => (name === here ? details.find((one) => one.name === workspace) : undefined);
        for (const workspace of restart ? update.left : []) {
          const waits = name === here ? of(workspace)?.waits : `${mine!.waits.find(({ about }) => about === workspace)?.what ?? SAYS.waits}.`;
          const kind = waits === undefined ? undefined : kindOf(waits);
          if (kind !== undefined && known.left.get(workspace) !== kind) yield* tell(`  ${workspace} waits. ${waits}`);
          known.left.set(workspace, kind ?? known.left.get(workspace) ?? "");
        }
        for (const workspace of [...known.left.keys()].filter((one) => !update.left.includes(one))) {
          known.left.delete(workspace);
          if (update.failed.includes(workspace))
            failed.push(`${workspace}${on}: ${of(workspace)?.problem ?? "it did not restart. `roamspace status` there says why."}\n    Solve that. Then run${there}: roamspace restart ${workspace} --wait`);
          else {
            done.push(workspace);
            yield* tell(`✓ ${workspace} restarted.`);
          }
        }
        if (known.left.size > 0) continue;
        if (!restart) outdated.push(...(mine!.outdated ?? []).map((workspace) => `${workspace}${on}`));
        open.delete(name);
      }
      if (open.size === 0) return;
      yield* Effect.sleep(LOOK_EVERY);
    }
  }).pipe(Effect.onInterrupt(() => tell("\nYour machines go on with this by themselves. `roamspace status` shows how far they are.")));
  if (done.length > 0) yield* tell(`\nRestarted: ${done.join(", ")}.`);
  else if (failed.length + off.length + outdated.length === 0) yield* tell("\nNo workspace has to restart: those that run have this version already.");
  return { failed, off, outdated };
});

export interface UpdatePorts {
  readonly newest: Effect.Effect<string, { readonly message: string }>;
  readonly said: Effect.Effect<AllSaid, { readonly message: string }>;
  readonly wanted: Effect.Effect<Wanted | null, { readonly message: string }>;
  readonly approvals: Approvals;
  /** The last messages of a thread. */
  readonly chat: (name: string, thread: string) => Effect.Effect<ReadonlyArray<Said>, { readonly message: string }>;
  /** Runs `roamspace update --all` for this version, apart from the service, which it restarts. */
  readonly start: (version: string, restart: boolean) => Effect.Effect<void, { readonly message: string }>;
}

/** `roamspace update --all` in a workspace. It needs the yes of the user, because it also restarts other workspaces. */
export const answerUpdate = Effect.fn("updates.answerUpdate")(
  function* (ports: UpdatePorts, name: string, question: Ask, reply: (answer: Answer) => Effect.Effect<void>) {
    const refuse = (text: string) => reply({ state: "refused", text });
    const restart = question.restart === true;
    const [version, said, wanted] = yield* Effect.all([ports.newest, ports.said, ports.wanted], { concurrency: "unbounded" });
    const all = Object.values(said);
    const haveIt = all.every((one) => !isNewer(version, one.version));
    const isAsked = wanted !== null && !isNewer(version, wanted.version) && (wanted.restart || !restart);
    if (isAsked ? all.every(({ update }) => update?.problem === undefined && !update?.failed.length) : haveIt && !restart)
      return yield* reply({
        state: "done",
        text:
          haveIt && all.every(({ update }) => !update?.left.length)
            ? `There is nothing to do. All machines of the user have ${version}, the newest.`
            : `This was asked for already, and the machines do it by themselves. \`roamspace status\` shows how far they are.`,
      });
    const { thread } = question;
    if (thread === undefined)
      return yield* refuse(`Only the user can approve this, for an agent in a thread of T3 Code, and this did not come from one: ${THREAD} is not set. They can also run it on a machine themselves.`);
    const now = yield* Clock.currentTimeMillis;
    const chat = ports.approvals.waits(name, thread) ? yield* ports.chat(name, thread) : [];
    const approval = ports.approvals.ask(
      {
        ...{ workspace: name, thread },
        what: `the update of all machines to ${version}${restart ? ", with a restart of the workspaces that need it" : ""}`,
        short: `${version}${restart ? " with restart" : ""}`,
      },
      now,
    );
    if (!isApproved(chat, approval))
      return yield* refuse(
        `This machine has roamspace ${packageJson.version}, and ${version} is the newest. This gives it to all machines of the user, and to the workspaces that run on them${restart ? ". One that has to restart for this version does that once no agent in it is busy" : ""}. First read what changes, because some versions need a step before the update: ${notesOf(version)}\n\n${howToAsk(approval, "Say what changes for them")}`,
      );
    yield* ports.start(version, restart);
    ports.approvals.use(approval);
    yield* Effect.logInfo("An agent began an update of all machines, which the user approved", { name, version, restart });
    yield* reply({
      state: "done",
      text: `The update of all machines to ${version} began. ${restart ? "If this workspace has to restart for it, that is only once no agent in it is busy, and your turn counts too. So finish your work and end your turn." : "The workspaces go on. If one has to restart for this version, it gets it then."} \`roamspace status\` shows how far it is.`,
    });
  },
  (effect, _ports, name, _question, reply) =>
    Effect.catch(effect, (error) =>
      // It can name the storage.
      Effect.andThen(Effect.logWarning(error.message, { name }), reply({ state: "refused", text: "That did not work, so nothing changed. The log of the service on the user's machine says why. Try again later." })),
    ),
);

/** What this machine keeps of an update that failed while nobody looked, for `roamspace status`. */
export const Failed = Schema.Struct({ at: Schema.Finite, to: Schema.NonEmptyString, what: What, detail: Schema.String });
export type Failed = typeof Failed.Type;
