/** Tells whoever waits for a command which step runs now, and how far it is. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** Undefined if nobody waits, such as in the service. */
export const Steps = Context.Reference<((line: string) => void) | undefined>("roamspace/Steps", { defaultValue: () => undefined });

const LINE = /^\s*(.+…)(?: \d+%)?$/u;
/** Also how a machine hears of the steps of another one, in what that prints. */
export const isStep = (line: string) => LINE.test(line);

/** Says that this one begins. What it gives says how far that is, from 0 to 1. */
export const step = (text: string) =>
  Effect.map(Steps, (tell) => {
    if (tell === undefined) return undefined;
    tell(`${text}…`);
    let last = 0;
    return (done: number) => {
      const percent = Math.min(9, Math.floor(done * 10)) * 10;
      if (percent > last) tell(`${text}… ${percent}%`);
      last = Math.max(last, percent);
    };
  });
/** The same, and in the log of the service. */
export const stepOrLog = (text: string) =>
  Effect.tap(step(text), (far) => (far === undefined ? Effect.logInfo(`${text}.`) : Effect.void));

/** One line for each step. In a terminal, how far it is comes in place of that line. */
export const makeShow = (isTerminal: boolean, print: (line: string) => void) => {
  let last: string | undefined;
  return (line: string) => {
    const now = LINE.exec(line)?.[1];
    print(isTerminal && now === last ? `\u001b[1A\u001b[2K${line}` : line);
    last = now;
  };
};
