/**
 * Vitest runs files at the same time, but the tests in one file after each other. Two files take minutes, mostly
 * with waiting. So vitest.config.ts runs each of them several times at once, and `it` from here gives every run
 * its own part of the tests. Without a part, it gives all of them.
 */
import { it as every } from "@effect/vitest";

const [part, parts] = (process.env.TEST_PART ?? "1/1").split("/").map(Number) as [number, number];
let count = 0;
const pick =
  <A extends ReadonlyArray<never>>(add: (...test: A) => unknown) =>
  (...test: A) => {
    count += 1;
    if (count % parts === part % parts) add(...test);
  };

export const it = Object.assign(pick(every as never), {
  skipIf: (condition: boolean) => pick(every.skipIf(condition) as never),
}) as unknown as Pick<typeof every, "skipIf"> & ((name: string, test: () => unknown, timeout?: number) => void);
