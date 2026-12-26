/**
 * Vitest runs files at the same time, but the tests in one file after each other. Two files take minutes, mostly
 * with waiting. So vitest.config.ts runs each of them several times at once, and `it` from here gives every run
 * its own part of the tests. Without a part, it gives all of them.
 */
import { it as every } from "@effect/vitest";

const PART = process.env.TEST_PART ?? "1/1";
const [part, parts] = PART.split("/").map(Number) as [number, number];
let count = 0;
const isMine = () => (count += 1) % parts === part % parts;
const pick =
  (skip: boolean, mine = isMine) =>
  (name: string, test: () => unknown, timeout?: number) => {
    if (mine()) every.skipIf(skip)(name, test as () => void, timeout);
  };

export const it = Object.assign(pick(false), { skipIf: (skip: boolean) => pick(skip) });
/** For a test that disturbs the others. It has a run of its own after them, which vitest.config.ts has only for relay. */
export const alone = (skip: boolean) => pick(skip, () => PART === "1/1" || PART === "alone");
