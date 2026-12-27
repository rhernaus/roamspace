/** Once a week, a machine checks that the saves of its workspaces can still be read. */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { CHECK_PARTS } from "./Saves.ts";

/** What this machine last checked of a workspace. */
export const Checked = Schema.Struct({
  /** Counted from 1970. It decides which part of the data is read, so the next machine goes on where this one was. */
  week: Schema.Int,
  /** What is damaged, for the owner. */
  problem: Schema.NullOr(Schema.String),
});
export type Checked = typeof Checked.Type;

type Trouble = { readonly message: string };

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

const describe = (damage: string) =>
  `Its saves in the storage are damaged, so it may not start on another machine. The workspace itself works. Leave it on this machine, and make new saves: https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#damaged-saves. The damage is in ${damage}`;

/** One look at all workspaces of this machine, to repeat every few minutes. */
export const makeChecking = (ports: {
  readonly names: Effect.Effect<ReadonlyArray<string>>;
  readonly last: (name: string) => Effect.Effect<Checked | undefined>;
  /** Undefined forgets it. */
  readonly keep: (name: string, checked: Checked | undefined) => Effect.Effect<void>;
  readonly check: (name: string, part: number) => Effect.Effect<"elsewhere" | "later" | { readonly damage: string | null }, Trouble>;
  /** For `roamspace list`, and for the agents. Null when all is well. */
  readonly report: (name: string, problem: string | null) => Effect.Effect<void>;
}) => {
  /** After a failure or damage, not at each look. */
  const next = new Map<string, number>();
  return Effect.gen(function* () {
    for (const name of yield* ports.names) {
      const now = yield* Clock.currentTimeMillis;
      if (now < (next.get(name) ?? 0)) continue;
      const last = yield* ports.last(name);
      const isDamaged = last !== undefined && last.problem !== null;
      const thisWeek = Math.floor(now / WEEK_MS);
      if (last?.week === thisWeek && !isDamaged) continue;
      // Another part can be fine, and says nothing about the damaged one.
      const week = isDamaged ? last.week : thisWeek;
      const result = yield* Effect.result(ports.check(name, week % CHECK_PARTS));
      if (result._tag === "Failure") {
        next.set(name, now + HOUR_MS);
        yield* ports.report(name, last?.problem ?? `Checking its saves did not finish, and this tries again every hour. ${result.failure.message}`);
      } else if (result.success === "elsewhere") {
        if (last !== undefined) yield* ports.keep(name, undefined);
        yield* ports.report(name, null);
      } else if (result.success !== "later") {
        const { damage } = result.success;
        const problem = damage === null ? null : describe(damage);
        if (problem !== null) next.set(name, now + DAY_MS);
        yield* ports.keep(name, { week, problem });
        yield* ports.report(name, problem);
        yield* Effect.logInfo(problem === null ? "Saves checked" : "Saves are damaged", { name });
      }
    }
  });
};
