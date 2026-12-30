/**
 * The clock of a test only moves while the program itself waits. What reads, writes or signs takes real time. If the clock went on
 * meanwhile, minutes would pass by it on a busy machine: limits would end, and a question would be too old before anyone read it.
 */
import { createHook } from "node:async_hooks";

import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

/** What Node reads and writes now. */
const files = new Set<number>();
createHook({
  init: (id, type) => void (type.startsWith("FSREQ") && files.add(id)),
  before: (id) => void files.delete(id),
  destroy: (id) => void files.delete(id),
}).enable();

/** What it signs now. A hook does not tell this apart from a signature that is made at once, which has no end that it hears. */
let signing = 0;
const subtle = Object.getPrototypeOf(crypto.subtle) as Record<string, (...given: unknown[]) => Promise<unknown>>;
for (const name of ["importKey", "digest", "sign"]) {
  const real = subtle[name]!;
  subtle[name] = function (this: unknown, ...given) {
    signing += 1;
    return real.apply(this, given).finally(() => void (signing -= 1));
  };
}

/** Until nothing of that is left, also not of what came after it. */
const done = Effect.promise(async () => {
  for (let quiet = 0; quiet < 3; quiet = files.size + signing === 0 ? quiet + 1 : 0) await new Promise((resolve) => setTimeout(resolve, 1));
});
export const passing = (time: Duration.Input) => Effect.andThen(TestClock.adjust(time), done);
