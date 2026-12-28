/** What waits until no agent in a workspace is busy: `--wait`. */
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { type WorkspaceHost, type WorkspaceHostError, WorkspaceRefusedError } from "./Host.ts";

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
