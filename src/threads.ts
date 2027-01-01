/**
 * Reads T3 Code's database in a workspace, in a process of its own. An agent can put anything in that file, also what takes SQLite days to
 * read, and nothing in Node can stop that. The service would stand still, and save no workspace anymore. So this process is ended instead.
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { isSea } from "node:sea";
import { DatabaseSync } from "node:sqlite";

import * as T3 from "./t3.ts";

/** False if a link in the workspace leads out of it. The service would then touch this machine's own files. */
export const staysInside = (directory: string, file: string) => {
  try {
    const [root, folder] = [directory, NodePath.dirname(file)].map((one) => NodeFS.realpathSync(one)) as [string, string];
    return folder === root || folder.startsWith(`${root}${NodePath.sep}`);
  } catch (error) {
    // Then there is nothing to touch.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
};
/** A workspace can put anything there. A pipe would hold up all others here, because this waits for it. */
export const isUsable = (directory: string, file: string) =>
  staysInside(directory, file) &&
  ["", "-wal", "-shm", "-journal"].every((part) => NodeFS.lstatSync(`${file}${part}`, { throwIfNoEntry: false })?.isFile() !== false);

/** What can be asked. All that goes in and comes out has to fit in JSON. */
const QUESTIONS = {
  runs: T3.countRuns,
  asking: T3.countAsking,
  awaited: T3.countAwaited,
  work: (db: DatabaseSync, but?: string) => T3.readWork(db, but),
  chat: T3.readChat,
  isWhole: (db: DatabaseSync) => db.prepare("PRAGMA quick_check").get()?.quick_check === "ok",
  startHistoryAt: T3.startHistoryAt,
  endTurns: T3.endTurns,
};
type Questions = typeof QUESTIONS;
type Name = keyof Questions;
type Rest<Args> = Args extends [DatabaseSync, ...infer More] ? More : never;
const WRITES: ReadonlySet<Name> = new Set(["startHistoryAt", "endTurns"]);
/** These go through all of a database, before a start. The others take milliseconds, and this is for a very busy disk. */
const LONG: ReadonlySet<Name> = new Set(["isWhole", "startHistoryAt", "endTurns"]);
const LIMIT_MS = 60_000;
const LONG_LIMIT_MS = 30 * 60_000;
/** All others wait while it reads, so a file that took too long is left alone for a while. */
const AGAIN_MS = 10 * 60_000;

/** An agent can also make an answer that fills the memory of the service. The last 1,000 messages of a thread are some MB at most. */
const MOST = 64 * 1024 * 1024;

const answer = (line: string) => {
  const { directory, name, args } = JSON.parse(line) as { directory: string; name: Name; args: ReadonlyArray<never> };
  const file = NodePath.join(directory, ...T3.DATABASE);
  if (!isUsable(directory, file)) throw new Error("not a file in the workspace");
  const db = new DatabaseSync(file, { readOnly: !WRITES.has(name), timeout: 5000 });
  try {
    return (QUESTIONS[name] as (db: DatabaseSync, ...args: ReadonlyArray<never>) => unknown)(db, ...args);
  } finally {
    db.close();
  }
};

/** The word after the program that makes it this process. */
const WORD = "read-threads";
export const isReader = process.argv[2] === WORD;
// It ends with the one that started it, because its input ends then.
if (isReader)
  NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
    let said: string;
    try {
      said = JSON.stringify({ value: answer(line) });
      if (said.length > MOST) throw new Error("its answer is too long");
    } catch (error) {
      said = JSON.stringify({ error: String((error as Error).message) });
    }
    process.stdout.write(`${said}\n`);
  });

/** This program, or in a test only this file. */
const program = () =>
  isSea() ? [process.execPath] : [process.execPath, import.meta.filename ?? NodePath.resolve(process.argv[1]!)];

export const makeThreads = (limitMs = LIMIT_MS) => {
  let child: ChildProcess | undefined;
  /** What it was asked now. */
  let hear: ((line: string | undefined) => void) | undefined;
  let last: Promise<unknown> = Promise.resolve();
  const tooSlow = new Map<string, number>();

  const start = () => {
    const [command, ...args] = program();
    const made = spawn(command!, [...args, WORD], { stdio: ["pipe", "pipe", "ignore"] });
    const gone = () => {
      if (child !== made) return;
      child = undefined;
      hear?.(undefined);
    };
    made.on("error", gone).on("exit", gone);
    made.stdin.on("error", gone);
    NodeReadline.createInterface({ input: made.stdout }).on("line", (line) => child === made && hear?.(line));
    return made;
  };
  /** While nobody waits for an answer, it does not keep this program from ending. */
  const hold = (one: ChildProcess, isHeld: boolean) => {
    for (const part of [one, one.stdin, one.stdout] as unknown as ReadonlyArray<{ ref(): void; unref(): void }>) isHeld ? part.ref() : part.unref();
  };
  const askNow = async (directory: string, name: Name, args: ReadonlyArray<unknown>) => {
    if (performance.now() < (tooSlow.get(directory) ?? 0)) throw new Error("it took too long to read, a short while ago");
    tooSlow.delete(directory);
    const one = (child ??= start());
    hold(one, true);
    let isLate = false;
    const timer = setTimeout(() => {
      isLate = true;
      one.kill("SIGKILL");
    }, LONG.has(name) ? Math.max(limitMs, LONG_LIMIT_MS) : limitMs);
    try {
      const line = await new Promise<string | undefined>((resolve) => {
        hear = resolve;
        one.stdin!.write(`${JSON.stringify({ directory, name, args })}\n`);
      });
      if (isLate) tooSlow.set(directory, performance.now() + AGAIN_MS);
      if (line === undefined) throw new Error(isLate ? "it takes too long to read" : "the program that reads it ended");
      const { value, error } = JSON.parse(line) as { value?: unknown; error?: string };
      if (error !== undefined) throw new Error(error);
      return value;
    } finally {
      clearTimeout(timer);
      hear = undefined;
      if (child === one) hold(one, false);
    }
  };
  /** One after the other. The limit is only for the one that is read. */
  return <N extends Name>(directory: string, name: N, ...args: Rest<Parameters<Questions[N]>>): Promise<ReturnType<Questions[N]>> => {
    const mine = last.then(() => askNow(directory, name, args));
    last = mine.catch(() => {});
    return mine as Promise<ReturnType<Questions[N]>>;
  };
};
export type Threads = ReturnType<typeof makeThreads>;
/** One process for all that this program reads. It only starts once someone asks. */
export const threads = makeThreads();
