/** What waits until no agent in a workspace is busy: `--wait`, and the restarts that the service does by itself. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { type Busy, type WorkspaceHost, type WorkspaceHostError, WorkspaceRefusedError } from "./Host.ts";
import { kindOf } from "./machines.ts";
import { StorageUnavailableError } from "./Records.ts";

type Host = WorkspaceHost["Service"];

const LOOK_EVERY = "2 seconds";

/** Does `act` as soon as no agent is busy. `tell` hears what it waits for, each time that this is something else. */
export const whenQuiet = Effect.fn("restarts.whenQuiet")(function* <A, E, R>(
  host: Pick<Host, "busy">,
  name: string,
  act: Effect.Effect<A, E, R>,
  tell: (what: Busy) => Effect.Effect<void>,
): Effect.fn.Return<A, E | WorkspaceHostError, R> {
  let told: string | undefined;
  for (;;) {
    // This can go on for hours, and the engine does not always answer.
    const busy = yield* Effect.retry(host.busy(name), { times: 150, schedule: Schedule.spaced(LOOK_EVERY) });
    if (busy === null) {
      const done = yield* Effect.result(act);
      if (done._tag === "Success") return done.success;
      // An agent can start just before the stop.
      if (!(done.failure instanceof WorkspaceRefusedError) || done.failure.reason !== "busy") return yield* Effect.fail(done.failure);
      told = undefined;
    } else if (busy.text !== told) {
      told = busy.text;
      yield* tell(busy);
    }
    yield* Effect.sleep(LOOK_EVERY);
  }
});

/** For who looks in a terminal: only if it begins to wait for something else. */
export const tellNews = (tell: (text: string, isFirst: boolean) => Effect.Effect<void>) => {
  let told: string | undefined;
  return ({ text }: Busy) =>
    Effect.suspend(() => {
      const [kind, before] = [kindOf(text), told];
      told = kind;
      return kind === before ? Effect.void : tell(text, before === undefined);
    });
};

const Restart = Schema.Struct({
  /** The number of its start when someone asked. With another one, it has restarted. */
  epoch: Schema.Int,
  by: Schema.Literals(["agent", "update"]),
  /** Only T3 Code, and all else in the workspace goes on. */
  onlyT3: Schema.optionalKey(Schema.Boolean),
  /** The update of all machines that asked for it. */
  at: Schema.optionalKey(Schema.Finite),
  /** What it waits for, and the same without the titles of threads. */
  waits: Schema.optionalKey(Schema.String),
  brief: Schema.optionalKey(Schema.String),
  /** The workspace stops and starts now, so nobody can take it back. */
  begun: Schema.optionalKey(Schema.Boolean),
  /** Someone took it back. This stays, or the service would ask again for the same update. */
  cancelled: Schema.optionalKey(Schema.Boolean),
  /** Why it did not restart. Nothing tries again until someone asks. */
  problem: Schema.optionalKey(Schema.String),
});
export type Restart = typeof Restart.Type;
/** JSON leaves out what is undefined. */
type Change = { readonly [K in keyof Restart]?: Restart[K] | undefined };
/** Whether it still has to be carried out. */
export const isOpen = (restart: Restart | undefined) => restart !== undefined && restart.problem === undefined && restart.cancelled !== true;

/** What someone hears who takes one back. */
export const CANCEL = {
  cancelled: (name: string) => `✓ ${name} does not restart by itself anymore.`,
  begun: (name: string) => `The restart of ${name} has begun, so nobody can take it back.`,
  none: (name: string) => `No restart of ${name} waits.`,
} as const;
export type Cancelled = keyof typeof CANCEL;
/** Only after an update. Without one, the workspace is as it was. */
export const TAKEN_BACK = "Its restart was taken back, so it still runs what an older roamspace started.";
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Restart));

/**
 * The restarts that the service of this machine does by itself, for an agent and after an update. Each is a file beside the workspace,
 * so it goes on after a restart of the service, and whoever asked can leave.
 */
export const makeRestarts = (root: string) => {
  const file = (name: string) => NodePath.join(root, name, "restart.json");
  const read = (name: string): Restart | undefined => {
    try {
      return decode(NodeFS.readFileSync(file(name), "utf8"));
    } catch {
      return undefined;
    }
  };
  const write = (name: string, restart: Change) => {
    NodeFS.writeFileSync(`${file(name)}.next`, JSON.stringify(restart), { mode: 0o600 });
    NodeFS.renameSync(`${file(name)}.next`, file(name));
  };
  return {
    /** If someone also asked for all of the workspace, that counts. */
    ask: (name: string, epoch: number, by: Restart["by"], { at, onlyT3 = false }: { readonly at?: number | undefined; readonly onlyT3?: boolean } = {}) =>
      Effect.try({
        try: () => {
          const before = read(name);
          const same = before?.epoch === epoch ? before : undefined;
          const isOnly = onlyT3 && (!isOpen(same) || same?.onlyT3 === true);
          write(name, { ...same, epoch, by, onlyT3: isOnly || undefined, at: at ?? same?.at, problem: undefined, cancelled: undefined });
          return isOnly;
        },
        catch: (cause) => new Error(`Could not ask for a restart. ${(cause as Error).message}`),
      }),
    read: (name: string) => Effect.sync(() => read(name)),
    /** Takes back the one that waits, whoever asked for it. */
    cancel: (name: string, epoch: number | undefined) =>
      Effect.try({
        try: (): Cancelled => {
          const restart = read(name);
          if (restart === undefined || !isOpen(restart)) return "none";
          if (restart.begun === true) return "begun";
          if (epoch !== undefined && restart.epoch !== epoch) return "none";
          write(name, { ...restart, waits: undefined, brief: undefined, cancelled: true });
          return "cancelled";
        },
        catch: (cause) => new Error(`Could not take the restart back. ${(cause as Error).message}`),
      }),
    /** Carries it out. `alone` lets one at a time make an image and start, however many wait. */
    carryOut: Effect.fn("restarts.carryOut")(function* (host: Pick<Host, "busy" | "status" | "prepareFor" | "start">, name: string, alone: <A, E>(act: Effect.Effect<A, E>) => Effect.Effect<A, E>) {
      const asked = read(name);
      if (asked === undefined) return;
      const { epoch, by, onlyT3 = false } = asked;
      /** Not after a newer question, such as for all of the workspace, or once someone took it back. */
      const now = () => {
        const restart = read(name);
        return restart?.epoch === epoch && (restart.onlyT3 ?? false) === onlyT3 && restart.cancelled !== true ? restart : undefined;
      };
      /** Whether it still had to be carried out. */
      const change = (to: Change | null) =>
        Effect.sync(() => {
          const restart = now();
          if (restart === undefined) return false;
          if (to === null) NodeFS.rmSync(file(name));
          else write(name, { ...restart, ...to });
          return true;
        });
      /** Its record, as long as it still has to restart. */
      const mine = Effect.gen(function* () {
        const { record, owned } = yield* host.status(name);
        if (record === undefined) return yield* new StorageUnavailableError({ detail: "no answer", rejected: false });
        return owned && record?.state === "active" && record.epoch === epoch ? record : undefined;
      });
      const restart = Effect.gen(function* () {
        if ((yield* mine) === undefined || !(yield* change({ begun: true }))) return;
        yield* host.start(onlyT3 ? { name, onlyT3 } : { name, restart: true });
        yield* Effect.logInfo(`${onlyT3 ? "T3 Code" : "Workspace"} restarted${by === "agent" ? ", because an agent in it asked for that" : " after an update"}`, { name });
      });
      yield* Effect.gen(function* () {
        const first = yield* mine;
        // It can take minutes. Then nobody waits for that once it is quiet.
        if (first !== undefined) {
          if (!onlyT3) yield* alone(host.prepareFor(name, first));
          // One that someone took back has nothing to wait for.
          const busy = (one: string) => Effect.suspend(() => (now() === undefined ? Effect.succeed(null) : host.busy(one, { onlyT3 })));
          yield* whenQuiet({ busy }, name, alone(restart), ({ text, brief }) => change({ waits: text, brief, begun: undefined }));
        }
        yield* change(null);
      }).pipe(
        Effect.catch((error) => {
          const { message } = error;
          // The service soon tries again.
          if (error instanceof StorageUnavailableError && !error.rejected) return change({ waits: message, brief: undefined, begun: undefined });
          return Effect.andThen(Effect.logWarning("Workspace did not restart", { name, detail: message }), change({ problem: message, waits: undefined, brief: undefined, begun: undefined }));
        }),
      );
    }),
  };
};

/** How the restart of a workspace on this machine goes. */
export interface Asked {
  readonly name: string;
  readonly isDone: boolean;
  readonly waits?: string;
  readonly problem?: string;
}
