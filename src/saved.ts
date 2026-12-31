/** What the service answers when an agent asks for a save, for a file or folder from one, or for a restart. See image/saves.mjs. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { type Answer, type Ask, RESTORED } from "./asks.ts";
import type { WorkspaceHost } from "./Host.ts";
import type { Answer as SaveAnswer } from "./saveNow.ts";
import { CANCEL, type Cancelled } from "./restarts.ts";
import { type Save, shortId } from "./Saves.ts";

type Trouble = { readonly message: string };

export interface SavedPorts {
  readonly workspaces: Pick<WorkspaceHost["Service"], "status" | "history" | "names" | "bring" | "erase" | "busy" | "canRestartT3">;
  /** Makes a save that has all work until now, and waits for it. */
  readonly save: (name: string, note?: string) => Effect.Effect<SaveAnswer, Trouble>;
  /**
   * Restarts it, or only T3 Code in it, as soon as no agent in it is busy, if it still runs since its start number `epoch`. Says whether
   * it is only T3 Code: not if all of it waits for a restart already.
   */
  readonly restart: (name: string, epoch: number, onlyT3: boolean) => Effect.Effect<boolean, Trouble>;
  /** Takes back the one that waits. */
  readonly cancel: (name: string, epoch: number) => Effect.Effect<Cancelled, Trouble>;
  /** A folder that the workspace can only read. So nothing in it decides where the service writes. */
  readonly out: (name: string) => string;
}

/** The file with all names in a save. */
const NAMES = "names.gz";
/** What starts empty, or belongs to the machine. */
const IN_NO_SAVE = /^\/(?:tmp|run|proc|sys|dev)(?:\/|$)/u;
/** A file of the workspace that a save can have. Without a slash at the start, it is seen from `/state`. */
export const placeOf = (text: string): { readonly file: string } | { readonly problem: string } => {
  // It ends up in a line of text, where another line could pass for an answer.
  if (/[\0-\x1f\x7f\ufffd]/u.test(text)) return { problem: "That name has characters that this cannot look for. Name the folder that it is in." };
  const file = NodePath.posix.resolve("/state", text);
  if (file === "/" || file === "/state") return { problem: `Name a file or folder in ${file}.` };
  if (IN_NO_SAVE.test(file)) return { problem: `${file} is in no save.` };
  return { file };
};

/** A few of many saves, the newest first: the last ones, and then fewer the older they are. And the last ones with a note. */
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
  const shown = new Set([...some.slice(0, most), ...saves.filter(({ note }) => note !== undefined).slice(-most)]);
  return saves.filter((save) => shown.has(save)).toReversed();
};

const PULSE = "10 seconds";
/** Shows whoever waits that this goes on. */
export const patient =
  (reply: (answer: Answer) => Effect.Effect<void>) =>
  <A, E>(work: Effect.Effect<A, E>) =>
    Effect.raceFirst(work, reply({ state: "working" }).pipe(Effect.andThen(Effect.sleep(PULSE)), Effect.forever));

export const answerSaved = Effect.fn("saved.answerSaved")(
  function* (
    ports: SavedPorts,
    name: string,
    id: string,
    question: Ask,
    reply: (answer: Answer) => Effect.Effect<void>,
  ) {
    const refuse = (text: string) => reply({ state: "refused", text });
    const patiently = patient(reply);
    const folder = NodePath.join(ports.out(name), RESTORED);

    if (question.ask === "restored") {
      if (question.id !== undefined) yield* ports.workspaces.erase(NodePath.join(folder, question.id));
      return yield* reply({ state: "done" });
    }
    yield* reply({ state: "working" });
    const { record, owned } = yield* ports.workspaces.status(name);
    if (record === undefined) return yield* refuse("The owner's storage does not answer now.");
    if (record?.state !== "active" || !owned) return yield* refuse("This workspace is not active here.");

    if (question.ask === "restart") {
      const onlyT3 = yield* ports.restart(name, record.epoch, question.all !== true && (yield* ports.workspaces.canRestartT3(name)));
      yield* Effect.logInfo(`An agent asks to restart ${onlyT3 ? "T3 Code in " : ""}its workspace, which waits until none is busy`, { name });
      const rest = yield* Effect.orElseSucceed(ports.workspaces.busy(name, { but: question.thread, onlyT3 }), () => null).pipe(patiently);
      return yield* reply({ state: "done", whole: !onlyT3, ...(rest === null ? {} : { text: rest.text }) });
    }
    if (question.ask === "cancel-restart") {
      const how = yield* ports.cancel(name, record.epoch);
      if (how === "cancelled") yield* Effect.logInfo("An agent took the restart of its workspace back", { name });
      return yield* reply({ state: how === "begun" ? "refused" : "done", text: CANCEL[how](name) });
    }
    if (question.ask === "save") {
      const { problem, until, save, note } = yield* patiently(ports.save(name, question.note));
      if (problem !== null) return yield* reply({ state: "failed", text: `Not saved. ${problem}` });
      return yield* reply({
        state: "done",
        saved: { until, ...(save === undefined ? {} : { save: shortId(save) }), ...(note === undefined ? {} : { note }) },
      });
    }

    const part = NodePath.join(folder, `${id}.part`);
    /** The workspace sees it once it is complete, and makes a copy of it. */
    const handOver = <A, E>(fill: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        yield* Effect.sync(() => NodeFS.mkdirSync(part, { recursive: true, mode: 0o700 }));
        const found = yield* fill;
        yield* Effect.sync(() => NodeFS.renameSync(part, NodePath.join(folder, id)));
        return found;
      }).pipe(Effect.ensuring(ports.workspaces.erase(part)), patiently);
    if (question.ask === "missing") {
      const { id: save, at } = yield* handOver(ports.workspaces.names({ name, save: question.save, before: question.before, target: NodePath.join(part, NAMES) }));
      return yield* reply({ state: "done", restored: { id, name: NAMES, kind: "names", save: shortId(save), at } });
    }
    if (question.paths !== undefined) {
      const { id: save, at } = yield* handOver(ports.workspaces.bring({ name, file: question.paths, save: question.save, directory: part, for: "workspace" }));
      yield* Effect.logInfo("An agent restores what is gone", { name, save: shortId(save), count: question.paths.length });
      return yield* reply({ state: "done", restored: { id, name: "", kind: "folder", save: shortId(save), at } });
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

    const found = yield* handOver(ports.workspaces.bring({ name, file, save: question.save, before: question.before, directory: part, for: "workspace" }));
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
    : `No save has ${file}${hasOlder ? ", as far as this looked back" : ""}. Is that where it was? What came and went between two saves is in none.`;
