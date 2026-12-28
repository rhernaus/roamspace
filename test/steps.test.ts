import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { isStep, makeShow, step, Steps } from "../src/steps.ts";

it.effect("each step is one line, and only a terminal replaces it", () =>
  Effect.gen(function* () {
    for (const isTerminal of [true, false]) {
      const shown: string[] = [];
      const show = makeShow(isTerminal, (line) => void shown.push(line));
      const far = yield* Effect.provideService(step("Saving demo"), Steps, show);
      // Often the same, and never back.
      for (const done of [0, 0.01, 0.32, 0.35, 0.1, 1]) far!(done);
      show("  Getting the save…");
      show("  Getting the save… 50%");
      const again = isTerminal ? "\u001b[1A\u001b[2K" : "";
      assert.deepStrictEqual(shown, ["Saving demo…", `${again}Saving demo… 30%`, `${again}Saving demo… 90%`, "  Getting the save…", `${again}  Getting the save… 50%`]);
      assert.isTrue(shown.every((line) => isStep(line.replace(again, ""))));
    }
    // What else a machine says is not one.
    for (const line of ["✓ demo is running here, with T3 Code 9.0.0.", '{"lacks":[]}', ""]) assert.isFalse(isStep(line), line);
    assert.isUndefined(yield* step("Saving demo"), "nobody waits");
  }),
);
