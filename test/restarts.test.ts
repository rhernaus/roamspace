/** What waits until no agent is busy. */
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { WorkspaceContentsError } from "../src/Contents.ts";
import { WorkspaceRefusedError } from "../src/Host.ts";
import { whenQuiet } from "../src/restarts.ts";

it.effect("waits again if an agent starts just before the stop, tells each thing once, and stops at any other trouble", () =>
  Effect.gen(function* () {
    const busy = ["A turn.", "A turn.", null, "The job a.", null] as Array<string | null>;
    const told: string[] = [];
    let tries = 0;
    const refused = (reason: "busy" | "image") => new WorkspaceRefusedError({ reason, detail: reason });
    const wait = (act: Effect.Effect<string, Error>) =>
      whenQuiet({ busy: () => Effect.sync(() => busy.shift() ?? null) }, "demo", act, (what) => Effect.sync(() => void told.push(what)));
    const first = yield* Effect.forkChild(wait(Effect.suspend(() => ((tries += 1) === 1 ? Effect.fail(refused("busy")) : Effect.succeed("done")))));
    yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* Fiber.join(first), "done");
    assert.deepStrictEqual([told, tries], [["A turn.", "The job a."], 2]);
    assert.strictEqual((yield* Effect.flip(wait(Effect.fail(refused("image"))))).message, "image");
    // An engine that does not answer once is no reason to stop after hours.
    let looks = 0;
    const down = new WorkspaceContentsError({ detail: "No answer." });
    const second = yield* Effect.forkChild(
      whenQuiet({ busy: () => Effect.suspend(() => ((looks += 1) === 1 ? Effect.fail(down) : Effect.succeed(null))) }, "demo", Effect.succeed("done"), () => Effect.void),
    );
    yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* Fiber.join(second), "done");
  }),
);
