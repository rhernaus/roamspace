/**
 * What an agent may only do after the user approved it: a rental that goes over a budget, and an update of all machines. The service
 * gives out a text, an agent shows it on a question card, and the service looks in the chat for the answer. So it does not matter
 * what the agent says about it.
 */
import * as NodeCrypto from "node:crypto";

import type { Said } from "./t3.ts";

export interface Wanted {
  readonly workspace: string;
  readonly thread: string;
  /** All that matters about it, as the user sees it, such as "$0.41 for large at aws, 2 h". */
  readonly what: string;
  /** What someone types who has no card, such as "$0.41". An agent could tell something else, so it has what matters most. */
  readonly short: string;
  /** For a rental: also if the workspace has one of that size already. */
  readonly another?: boolean;
}
export interface Approval extends Wanted {
  readonly code: string;
  readonly at: number;
}

/** The user can be away from their phone for a while. */
const KEEP_MS = 12 * 3_600_000;
/** For each workspace. An agent can ask for every size and number of hours. */
const MOST = 50;
/** None that look or sound like another one. */
const LETTERS = "ACDEFHJKLMNPQRTUVWXY34679";

/** What the user agrees to. Everything that matters is in it, because an agent writes the rest of the card. */
export const labelFor = ({ what, code }: Approval) => `Approve ${what} (${code})`;

/** Without a card. */
export const typedFor = ({ short, code }: Approval) => `approve ${short} ${code}`;

/** For the agent. */
export const howToAsk = (approval: Approval, say: string) =>
  `So ask the user, in this thread. Use your tool for questions, with only this question. ${say}, and give two options: "No", and exactly this one:\n\n  ${labelFor(approval)}\n\nIf they choose that, run the same command once more. If they do not, do not ask again. Without such a tool, they can type: ${typedFor(approval)}\n\nDid another thread delegate this to you? Then they can also answer there. Only their own answer counts, and not that of an agent.`;

/** The question on a card can hold anything, because an agent wrote it. So only the answer counts. */
export const isApproved = (chat: ReadonlyArray<Said>, approval: Approval) =>
  chat.some(
    ({ at, from, text, answers }) =>
      from === "user" &&
      // Older words were about something else.
      at >= approval.at &&
      (answers === undefined
        ? text.trim().replace(/[.!]$/u, "").toLowerCase() === typedFor(approval).toLowerCase()
        : // Agents often add this to an option.
          answers.length === 1 && answers[0]!.replace(/ \(Recommended\)$/u, "") === labelFor(approval)),
  );

/** Those that wait for the user. After a restart of the service, an agent has to ask again. */
export const makeApprovals = () => {
  let open: ReadonlyArray<Approval> = [];
  const isSame = (one: Wanted, other: Wanted) =>
    (["workspace", "thread", "what", "short", "another"] as const).every((key) => one[key] === other[key]);
  return {
    /** Whether the chat of this thread can have an answer. */
    waits: (workspace: string, thread: string) =>
      open.some((one) => one.workspace === workspace && one.thread === thread),
    /** The one that waits already for exactly this, or a new one. */
    ask: (wanted: Wanted, now: number): Approval => {
      open = open.filter(({ at }) => Math.abs(now - at) < KEEP_MS);
      const known = open.find((one) => isSame(one, wanted));
      if (known !== undefined) return known;
      let code: string;
      do code = Array.from({ length: 4 }, () => LETTERS[NodeCrypto.randomInt(LETTERS.length)]).join("");
      while (open.some((one) => one.code === code));
      const approval = { ...wanted, code, at: now };
      const mine = open.filter(({ workspace }) => workspace === wanted.workspace);
      const old = mine.length < MOST ? undefined : mine[0];
      open = [...open.filter((one) => one !== old), approval];
      return approval;
    },
    /** Whoever does this uses up the approval for it, also if a rental turned out to need none. */
    use: (wanted: Wanted) => {
      open = open.filter((one) => !isSame(one, wanted));
    },
  };
};
export type Approvals = ReturnType<typeof makeApprovals>;
