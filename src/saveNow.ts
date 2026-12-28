import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Answer = Schema.fromJsonString(
  Schema.Struct({
    /** The save has the work until then. Only to show: a clock can go back. */
    until: Schema.Number,
    /** Why it was not saved. */
    problem: Schema.NullOr(Schema.String),
    /** Its ID. */
    save: Schema.optionalKey(Schema.String),
    /** What it is called now. */
    note: Schema.optionalKey(Schema.String),
  }),
);
export type Answer = typeof Answer.Type;

const KEEP_ANSWERS_MS = 24 * 3_600_000;

/**
 * How `roamspace save --now` asks the service for a save. Only the service saves, so that no two saves of a workspace
 * meet. Each question is a file of its own, with a note for the save in it, or nothing. The service answers those that were there when a save began.
 */
export const makeSaveNow = (root: string) => {
  const folder = (name: string) => NodePath.join(root, name, "save-now");
  const file = (name: string, id: string, kind: "ask" | "answer") => NodePath.join(folder(name), `${id}.${kind}`);
  const quietly = (use: () => void) => {
    try {
      use();
    } catch {}
  };
  const list = (name: string) => {
    try {
      return NodeFS.readdirSync(folder(name));
    } catch {
      return [];
    }
  };
  return {
    ask: (name: string, note = "") =>
      Effect.try({
        try: () => {
          const id = NodeCrypto.randomUUID();
          NodeFS.mkdirSync(folder(name), { recursive: true, mode: 0o700 });
          // Whoever asked was gone before the answer came.
          for (const old of list(name).filter((one) => !one.endsWith(".ask")))
            quietly(() => {
              const path = NodePath.join(folder(name), old);
              if (Date.now() - NodeFS.statSync(path).mtimeMs > KEEP_ANSWERS_MS) NodeFS.unlinkSync(path);
            });
          NodeFS.writeFileSync(`${file(name, id, "ask")}.next`, note, { mode: 0o600 });
          NodeFS.renameSync(`${file(name, id, "ask")}.next`, file(name, id, "ask"));
          return id;
        },
        catch: (cause) => new Error(String(cause)),
      }),
    /** The questions that nobody answered yet. */
    pending: (name: string) =>
      Effect.sync(() => list(name).flatMap((one) => (one.endsWith(".ask") ? [one.slice(0, -".ask".length)] : []))),
    /** What the save that answers these is called. Two agents can ask at the same time. */
    noteOf: (name: string, ids: ReadonlyArray<string>) =>
      Effect.sync(() => {
        const notes = ids.flatMap((id) => {
          try {
            return [NodeFS.readFileSync(file(name, id, "ask"), "utf8")];
          } catch {
            return [];
          }
        });
        return [...new Set(notes)].filter((note) => note !== "").join("; ") || undefined;
      }),
    answer: (name: string, ids: ReadonlyArray<string>, answer: Answer) =>
      Effect.sync(() => {
        for (const id of ids) {
          quietly(() => {
            const next = `${file(name, id, "answer")}.next`;
            NodeFS.writeFileSync(next, JSON.stringify(answer), { mode: 0o600 });
            NodeFS.renameSync(next, file(name, id, "answer"));
          });
          // Also without an answer, such as on a full disk. Otherwise it would lead to one save after another.
          quietly(() => NodeFS.unlinkSync(file(name, id, "ask")));
        }
      }),
    /** Undefined while there is no answer. */
    hear: (name: string, id: string) =>
      Effect.sync((): Answer | undefined => {
        // In this order: the service writes the answer before it removes the question.
        const waits =
          NodeFS.existsSync(file(name, id, "ask")) && NodeFS.existsSync(NodePath.join(root, name, "lease.json"));
        try {
          return Schema.decodeUnknownSync(Answer)(NodeFS.readFileSync(file(name, id, "answer"), "utf8"));
        } catch {
          return waits
            ? undefined
            : { until: 0, problem: "The workspace is gone, or the service could not answer. See `roamspace list`." };
        }
      }),
    forget: (name: string, id: string) =>
      Effect.sync(() => {
        for (const kind of ["ask", "answer"] as const) quietly(() => NodeFS.unlinkSync(file(name, id, kind)));
      }),
  };
};
