import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Asked = Schema.fromJsonString(Schema.Struct({ at: Schema.Number }));
/** `startedAt` says which work it has. A save that began before the question can miss some. */
const Tried = Schema.fromJsonString(
  Schema.Struct({ startedAt: Schema.Number, problem: Schema.NullOr(Schema.String) }),
);
export type Tried = typeof Tried.Type;

/**
 * How `roamspace save --now` asks the service for a save, in the folder of a workspace. Only the service saves, so
 * that no two saves of a workspace meet. Each side writes one file, so neither can remove what the other just wrote.
 */
export const makeSaveNow = (root: string) => {
  const files = (name: string) => ({
    asked: NodePath.join(root, name, "save-asked.json"),
    tried: NodePath.join(root, name, "save-tried.json"),
  });
  const read = <A>(file: string, schema: Schema.Codec<A, string>): A | undefined => {
    try {
      return Schema.decodeUnknownSync(schema)(NodeFS.readFileSync(file, "utf8"));
    } catch {
      return undefined;
    }
  };
  const write = (file: string, text: string) => {
    const next = `${file}.${process.pid}.next`;
    NodeFS.writeFileSync(next, text, { mode: 0o600 });
    NodeFS.renameSync(next, file);
  };
  const open = (name: string): number | undefined => {
    const asked = read(files(name).asked, Asked)?.at;
    const tried = read(files(name).tried, Tried)?.startedAt ?? 0;
    return asked !== undefined && asked > tried ? asked : undefined;
  };
  return {
    ask: (name: string, at: number) =>
      Effect.try({
        try: () => write(files(name).asked, JSON.stringify({ at })),
        catch: (cause) => new Error(`Could not ask for a save. ${String(cause)}`),
      }),
    /** Whether someone waits for a save that is still to begin. */
    isAsked: (name: string) => Effect.sync(() => open(name) !== undefined),
    /** Tells how a save went that began at `startedAt`. Nothing happens if nobody waits for it. */
    tell: (name: string, tried: Tried) =>
      Effect.sync(() => {
        const asked = open(name);
        if (asked === undefined || asked > tried.startedAt) return;
        try {
          write(files(name).tried, JSON.stringify(tried));
        } catch {}
      }),
    /** The answer to a question of `at`, once there is one. */
    answer: (name: string, at: number) =>
      Effect.sync(() => {
        const tried = read(files(name).tried, Tried);
        return tried !== undefined && tried.startedAt >= at ? tried : undefined;
      }),
  };
};
