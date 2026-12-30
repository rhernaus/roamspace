/**
 * The clock of a test only moves while the program itself waits. What reads, writes or signs takes real time. If the clock went on
 * meanwhile, minutes would pass by it on a busy machine: limits would end, and a question would be too old before anyone read it.
 */
import { createHook } from "node:async_hooks";

import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

/** What Node does now outside of this program. All of those have a name such as FSREQCALLBACK or SIGNREQUEST. */
const busy = new Set<number>();
createHook({
  init: (id, type) => void (type.includes("REQ") && busy.add(id)),
  before: (id) => void busy.delete(id),
  destroy: (id) => void busy.delete(id),
}).enable();

/** Until nothing of that is left, also not of what came after it. */
const done = Effect.promise(async () => {
  for (let quiet = 0; quiet < 3; quiet = busy.size === 0 ? quiet + 1 : 0) await new Promise((resolve) => setTimeout(resolve, 1));
});
export const passing = (time: Duration.Input) => Effect.andThen(TestClock.adjust(time), done);
