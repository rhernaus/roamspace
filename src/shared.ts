/** An object in the bucket that all machines of the owner change, such as the budget for agents. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { StorageUnavailableError, WorkspaceRecords } from "./Records.ts";

export type SharedRecords = Pick<WorkspaceRecords["Service"], "readShared" | "writeShared">;

export const makeShared = <A, I, E>({
  records,
  key,
  what,
  schema,
  empty,
  failed,
}: {
  readonly records: SharedRecords;
  readonly key: string;
  /** For the owner, such as "budget". */
  readonly what: string;
  readonly schema: Schema.Codec<A, I>;
  /** What there is before the first change. */
  readonly empty: A;
  /** Without `refused`, it is not known whether the change was made. */
  readonly failed: (detail: string, refused: boolean, cause?: unknown) => E;
}) => {
  const decode = Schema.decodeEffect(Schema.fromJsonString(schema));
  const encode = Schema.encodeEffect(Schema.fromJsonString(schema));
  const unknown = (cause: StorageUnavailableError) =>
    failed(`The ${what} cannot be reached. ${cause.message}`, false, cause);
  const load = Effect.gen(function* () {
    const stored = yield* Effect.mapError(records.readShared(key), unknown);
    if (stored === undefined) return { value: empty, etag: null };
    // Never start over: what others wrote would be forgotten.
    const value = yield* Effect.mapError(decode(stored.text), (cause) =>
      failed(`The ${what} is unreadable.`, true, cause),
    );
    return { value, etag: stored.etag };
  });
  return {
    read: Effect.map(load, ({ value }) => value),
    /**
     * Replaces exactly the version that `next` got, or tries again with a newer one. So `next` must
     * give the same result when an earlier try got through. The same value writes nothing.
     */
    change: Effect.fn("shared.change")(function* (next: (value: A) => Effect.Effect<A, E>) {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const { value, etag } = yield* load;
        const changed = yield* next(value);
        if (changed === value) return;
        const text = yield* Effect.orDie(encode(changed));
        if (yield* Effect.mapError(records.writeShared(key, text, etag), unknown)) return;
        yield* Effect.sleep(`${50 * (attempt + 1)} millis`);
      }
      return yield* Effect.fail(failed(`The ${what} keeps changing. Try again.`, true));
    }),
  };
};
