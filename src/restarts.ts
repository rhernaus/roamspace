/** What waits until no agent in a workspace is busy: `--wait`, and the restarts that the service does by itself. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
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
    ask: (name: string, epoch: number, by: Restart["by"]) =>
      Effect.try({ try: () => write(name, { epoch, by }), catch: (cause) => new Error(`Could not ask for a restart. ${(cause as Error).message}`) }),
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
      const { epoch, by } = asked;
      /** Not over a newer question. */
      const change = (to: Omit<Restart, "epoch" | "by"> | null) =>
        Effect.sync(() => {
          if (read(name)?.epoch !== epoch) return;
          if (to === null) NodeFS.rmSync(file(name));
          else write(name, { epoch, by, ...to });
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

/** What a machine says of a workspace that has to restart there. */
export const Asked = Schema.Struct({
  name: Schema.String,
  isDone: Schema.Boolean,
  waits: Schema.optionalKey(Schema.String),
  problem: Schema.optionalKey(Schema.String),
});
export type Asked = typeof Asked.Type;

export interface Place {
  /** Undefined for this machine. */
  readonly machine: string | undefined;
  /** All that run there. With `isNew`, it first asks the service there to restart them. */
  readonly look: (isNew: boolean) => Effect.Effect<ReadonlyArray<Asked>, { readonly message: string }>;
}

/**
 * Someone can look from a workspace, over SSH. Its restart then closes their terminal, and that must not end this before all machines
 * are asked. After that, they go on without it.
 */
const withoutHangup = <A, E, R>(use: Effect.Effect<A, E, R>) => {
  const stay = () => {};
  return Effect.acquireUseRelease(
    Effect.sync(() => process.on("SIGHUP", stay)),
    () => use,
    () => Effect.sync(() => process.off("SIGHUP", stay)),
  );
};

const FOLLOW_EVERY = "5 seconds";
/** Then a machine that does not answer is not just busy, or restarting itself. */
const SILENT_MS = 300_000;

/**
 * Lets each machine restart its workspaces, and tells how that goes until all are done. The machines do it by themselves, so it goes on
 * without this. Gives what did not restart, with what to do.
 */
export const restartAll = Effect.fn("restarts.restartAll")(function* (places: ReadonlyArray<Place>, tell: (text: string) => Effect.Effect<void>) {
  const failed: Array<string> = [];
  const done: Array<string> = [];
  const at = (place: Place) => (place.machine === undefined ? "" : ` on ${place.machine}`);
  const command = (place: Place, name: string) => `${place.machine === undefined ? "Then run" : `Then run on ${place.machine}`}: roamspace restart ${name} --wait`;
  const left = new Map<Place, { heard: number; told: Map<string, string>; all: ReadonlyArray<Asked> }>();
  const asked = yield* withoutHangup(
    Effect.forEach(places, (place) => Effect.map(Effect.result(place.look(true)), (answer) => ({ place, answer })), { concurrency: "unbounded" }),
  );
  for (const { place, answer } of asked)
    if (answer._tag === "Failure") failed.push(`The workspaces${at(place) || " on this machine"}: ${answer.failure.message}\n    ${command(place, "<workspace>")}`);
    else if (answer.success.length > 0) left.set(place, { heard: yield* Clock.currentTimeMillis, told: new Map(), all: answer.success });
  const names = () => [...left.values()].flatMap(({ all }) => all.map(({ name }) => name));
  if (names().length > 0)
    yield* tell(`\nRestarting ${names().join(", ")}, each as soon as no agent in it is busy. The first one on a machine can take minutes, for the new image.\nThe machines do that by themselves, so Ctrl-C ends only this output.`);
  yield* Effect.gen(function* () {
    while (left.size > 0) {
      yield* Effect.sleep(FOLLOW_EVERY);
      yield* Effect.forEach(
        [...left],
        ([place, known]) =>
          Effect.gen(function* () {
            const answer = yield* Effect.result(place.look(false));
            const now = yield* Clock.currentTimeMillis;
            if (answer._tag === "Failure") {
              if (now - known.heard < SILENT_MS) return;
              for (const { name } of known.all) failed.push(`${name}${at(place)}: ${answer.failure.message}\n    ${command(place, name)}`);
              return void left.delete(place);
            }
            known.heard = now;
            const stay: Array<Asked> = [];
            for (const one of known.all) {
              const { name } = one;
              const found = answer.success.find((other) => other.name === name);
              if (found === undefined) failed.push(`${name}${at(place)}: it does not run there anymore.`);
              else if (found.problem !== undefined) failed.push(`${name}${at(place)}: ${found.problem}\n    Solve that. ${command(place, name)}`);
              else if (found.isDone) {
                done.push(name);
                yield* tell(`✓ ${name} restarted.`);
              } else {
                stay.push(one);
                if (found.waits === undefined || known.told.get(name) === found.waits) continue;
                known.told.set(name, found.waits);
                yield* tell(`  ${name} waits. ${found.waits}`);
              }
            }
            known.all = stay;
            if (stay.length === 0) left.delete(place);
          }),
        { concurrency: "unbounded", discard: true },
      );
    }
  }).pipe(
    Effect.onInterrupt(() =>
      tell(
        [
          "\nNot restarted yet. Their machines still do that:",
          ...[...left].flatMap(([place, { all }]) => all.map(({ name }) => `  ${name}${at(place)}. To cut off what runs in it: roamspace restart ${name} --interrupt`)),
        ].join("\n"),
      ),
    ),
  );
  if (done.length > 0) yield* tell(`\nRestarted: ${done.join(", ")}.`);
  else if (failed.length === 0) yield* tell("\nNo workspace runs on these machines, so there is nothing to restart.");
  return failed;
});
