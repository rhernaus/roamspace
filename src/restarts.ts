/** What waits until no agent in a workspace is busy: `--wait`, and the restarts that the service does by itself. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { type WorkspaceHost, type WorkspaceHostError, WorkspaceRefusedError } from "./Host.ts";
import { StorageUnavailableError } from "./Records.ts";

type Host = WorkspaceHost["Service"];

const LOOK_EVERY = "2 seconds";

/** Does `act` as soon as no agent is busy. `tell` hears what it waits for, each time that this is something else. */
export const whenQuiet = Effect.fn("restarts.whenQuiet")(function* <A, E, R>(
  host: Pick<Host, "busy">,
  name: string,
  act: Effect.Effect<A, E, R>,
  tell: (what: string) => Effect.Effect<void>,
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
    } else if (busy !== told) yield* tell((told = busy));
    yield* Effect.sleep(LOOK_EVERY);
  }
});

const Restart = Schema.Struct({
  /** The number of its start when someone asked. With another one, it has restarted. */
  epoch: Schema.Int,
  by: Schema.Literals(["agent", "update"]),
  /** The update of all machines that asked for it. */
  at: Schema.optionalKey(Schema.Finite),
  /** What it waits for. */
  waits: Schema.optionalKey(Schema.String),
  /** Why it did not restart. Nothing tries again until someone asks. */
  problem: Schema.optionalKey(Schema.String),
});
type Restart = typeof Restart.Type;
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
  const write = (name: string, restart: Restart) => {
    NodeFS.writeFileSync(`${file(name)}.next`, JSON.stringify(restart), { mode: 0o600 });
    NodeFS.renameSync(`${file(name)}.next`, file(name));
  };
  return {
    ask: (name: string, epoch: number, by: Restart["by"], at?: number) =>
      Effect.try({ try: () => write(name, { epoch, by, ...(at === undefined ? {} : { at }) }), catch: (cause) => new Error(`Could not ask for a restart. ${(cause as Error).message}`) }),
    read: (name: string) => Effect.sync(() => read(name)),
    /** Why it did not restart. Not after another restart. */
    problem: (name: string, epoch: number) =>
      Effect.sync(() => {
        const restart = read(name);
        return restart?.epoch === epoch ? restart.problem : undefined;
      }),
    /** Whether it still has to be carried out. */
    waits: (name: string) =>
      Effect.sync(() => {
        const restart = read(name);
        return restart !== undefined && restart.problem === undefined;
      }),
    /** Carries it out. `alone` lets one at a time make an image and start, however many wait. */
    carryOut: Effect.fn("restarts.carryOut")(function* (host: Pick<Host, "busy" | "status" | "prepare" | "start">, name: string, alone: <A, E>(act: Effect.Effect<A, E>) => Effect.Effect<A, E>) {
      const asked = read(name);
      if (asked === undefined) return;
      const { waits: _waits, problem: _problem, ...same } = asked;
      const { epoch, by } = same;
      /** Not over a newer question. */
      const change = (to: Pick<Restart, "waits" | "problem"> | null) =>
        Effect.sync(() => {
          if (read(name)?.epoch !== epoch) return;
          if (to === null) NodeFS.rmSync(file(name));
          else write(name, { ...same, ...to });
        });
      /** Its image, as long as it still has to restart. */
      const image = Effect.gen(function* () {
        const { record, owned } = yield* host.status(name);
        if (record === undefined) return yield* new StorageUnavailableError({ detail: "no answer", rejected: false });
        return owned && record?.state === "active" && record.epoch === epoch ? record.image : undefined;
      });
      const restart = Effect.gen(function* () {
        if ((yield* image) === undefined) return;
        yield* host.start({ name, restart: true });
        yield* Effect.logInfo(by === "agent" ? "Workspace restarted, because an agent in it asked for that" : "Workspace restarted after an update", { name });
      });
      yield* Effect.gen(function* () {
        const first = yield* image;
        // It can take minutes. Then nobody waits for that once it is quiet.
        if (first !== undefined) {
          yield* alone(host.prepare(first));
          yield* whenQuiet(host, name, alone(restart), (waits) => change({ waits }));
        }
        yield* change(null);
      }).pipe(
        Effect.catch((error) => {
          const { message } = error;
          // The service soon tries again.
          if (error instanceof StorageUnavailableError && !error.rejected) return change({ waits: message });
          return Effect.andThen(Effect.logWarning("Workspace did not restart", { name, detail: message }), change({ problem: message }));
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
