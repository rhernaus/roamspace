/** What the service answers when an agent asks for a save, or for a file or folder from one. See image/saves.mjs. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { type Answer, type Ask, erase, RESTORED } from "./asks.ts";
import type { WorkspaceHost } from "./Host.ts";
import type { Answer as SaveAnswer } from "./saveNow.ts";
import type { Save } from "./Saves.ts";

type Trouble = { readonly message: string };

export interface SavedPorts {
  readonly workspaces: Pick<WorkspaceHost["Service"], "status" | "history" | "bring">;
  /** Makes a save that has all work until now, and waits for it. */
  readonly save: (name: string) => Effect.Effect<SaveAnswer, Trouble>;
  /** A folder that the workspace can only read. So nothing in it decides where the service writes. */
  readonly out: (name: string) => string;
}

/** How a save is named to people. */
export const shortId = (id: string) => id.slice(0, 8);

/** Where a save has a file of `/state`. Without a slash at the start, it is seen from there. */
export const placeOf = (text: string): { readonly file: string } | { readonly problem: string } => {
  // It ends up in a line of text, where another line could pass for an answer.
  if (/[\0-\x1f\x7f\ufffd]/u.test(text)) return { problem: "That name has characters that this cannot look for. Name the folder that it is in." };
  const full = NodePath.posix.resolve("/state", text);
  if (full === "/state") return { problem: "Name a file or folder in /state." };
  if (!full.startsWith("/state/")) return { problem: `Saves only have what is in /state, so not ${full}.` };
  if (/^\/state\/cache(?:\/|$)/u.test(full)) return { problem: "/state/cache is in no save." };
  return { file: full.slice("/state".length) };
};

/** A few of many saves, the newest first: the last ones, and then fewer the older they are. */
export const someOf = (saves: ReadonlyArray<Save>, most = 20): ReadonlyArray<Save> => {
  const newest = saves.at(-1);
  if (newest === undefined) return [];
  const some: Save[] = [];
  let next = 0;
  for (const save of saves.toReversed()) {
    const age = newest.at - save.at;
    if (some.length >= 8 && age < next) continue;
    some.push(save);
    next = age * 1.5;
  }
  return some.slice(0, most);
};

const PULSE = "10 seconds";

export const answerSaved = Effect.fn("saved.answerSaved")(
  function* (
    ports: SavedPorts,
    name: string,
    id: string,
    question: Ask,
    reply: (answer: Answer) => Effect.Effect<void>,
  ) {
    const refuse = (text: string) => reply({ state: "refused", text });
    /** Shows whoever waits that this goes on. */
    const patiently = <A, E>(work: Effect.Effect<A, E>) =>
      Effect.raceFirst(
        work,
        reply({ state: "working" }).pipe(Effect.andThen(Effect.sleep(PULSE)), Effect.forever),
      );
    const folder = NodePath.join(ports.out(name), RESTORED);

    if (question.ask === "restored") {
      if (question.id !== undefined) yield* erase(NodePath.join(folder, question.id));
      return yield* reply({ state: "done" });
    }
    yield* reply({ state: "working" });
    const { record, owned } = yield* ports.workspaces.status(name);
    if (record === undefined) return yield* refuse("The owner's storage does not answer now.");
    if (record?.state !== "active" || !owned) return yield* refuse("This workspace is not active here.");

    if (question.ask === "save") {
      const { problem, until, without, save } = yield* patiently(ports.save(name));
      if (problem !== null) return yield* reply({ state: "failed", text: `Not saved. ${problem}` });
      return yield* reply({
        state: "done",
        saved: { until, ...(save === undefined ? {} : { save: shortId(save) }) },
        ...(without === null ? {} : { text: without }),
      });
    }

    if (question.path === undefined) return yield* refuse("Name a file or folder.");
    const place = placeOf(question.path);
    if ("problem" in place) return yield* refuse(place.problem);
    const { file } = place;
    if (question.ask === "saves") {
      const { saves, newest, versions, hasOlder } = yield* patiently(ports.workspaces.history(name, file));
      if (newest === undefined) return yield* refuse(notThere(file, saves.length, hasOlder));
      // It is in this one, and nobody looked at all the older ones.
      const until = saves.filter(({ at }) => at <= newest.at);
      const short = <A extends Save>(one: A) => ({ ...one, id: shortId(one.id) });
      return yield* reply({
        state: "done",
        history: {
          kind: newest.kind,
          versions: versions.slice(0, 20).map(short),
          saves: versions.length > 0 ? [] : someOf(until).map(short),
          more: versions.length > 20 || hasOlder,
        },
      });
    }

    const part = NodePath.join(folder, `${id}.part`);
    const work = Effect.gen(function* () {
      yield* Effect.sync(() => NodeFS.mkdirSync(part, { recursive: true, mode: 0o700 }));
      // The workspace makes a copy of it.
      const found = yield* ports.workspaces.bring({ name, file, save: question.save, directory: part, copies: 2 });
      yield* Effect.sync(() => NodeFS.renameSync(part, NodePath.join(folder, id)));
      return found;
    }).pipe(Effect.ensuring(erase(part)));
    const found = yield* patiently(work);
    yield* Effect.logInfo("An agent restores something", { name, save: shortId(found.id) });
    return yield* reply({
      state: "done",
      restored: { id, name: NodePath.basename(file), kind: found.kind, save: shortId(found.id), at: found.at },
    });
  },
  (effect, _ports, name, _id, _question, reply) =>
    effect.pipe(
      // A refusal, or storage that does not answer. The agent can tell the user.
      Effect.catch((error) => reply({ state: "failed", text: error.message })),
      Effect.catchCause((cause) =>
        Effect.andThen(
          Effect.logWarning(cause, { name }),
          reply({ state: "failed", text: "The service could not do that. The owner's log says why." }),
        ),
      ),
    ),
);

export const notThere = (file: string, saves: number, hasOlder: boolean) =>
  saves === 0
    ? "There is no save yet."
    : `No save has /state${file}${hasOlder ? ", as far as this looked back" : ""}. Is that where it was? What came and went between two saves is in none.`;
