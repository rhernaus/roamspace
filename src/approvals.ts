/**
 * When a rental goes over a budget, the user can approve that one. The service gives out a text, an agent
 * shows it on a question card, and the service looks in the chat for the answer. So it does not matter
 * what the agent says about it.
 */
import * as NodeCrypto from "node:crypto";

import type { Said } from "./t3.ts";

interface Wanted {
  readonly workspace: string;
  readonly thread: string;
  readonly cloud: string;
  readonly size: string;
  readonly hours: number;
  /** The most it can cost, as the user sees it. */
  readonly cost: string;
}
export interface Approval extends Wanted {
  readonly code: string;
  readonly at: number;
}

/** The user can be away from their phone for a while. */
const KEEP_MS = 12 * 3_600_000;
/** An agent can ask for every size and number of hours. */
const MOST = 50;
/** None that look or sound like another one. */
const LETTERS = "ACDEFHJKLMNPQRTUVWXY34679";

/** What the user agrees to. Everything that matters is in it, because an agent writes the rest of the card. */
export const labelFor = ({ cost, size, cloud, hours, code }: Approval) =>
  `Approve ${cost} for ${size} at ${cloud}, ${hours} h (${code})`;

/** The question on a card can hold anything, because an agent wrote it. So only the answer counts. */
export const isApproved = (chat: ReadonlyArray<Said>, approval: Approval) =>
  chat.some(
    ({ from, text, answers }) =>
      from === "user" &&
      (answers === undefined
        ? text.trim().replace(/[.!]$/u, "").toLowerCase() === `approve ${approval.code.toLowerCase()}`
        : answers.includes(labelFor(approval))),
  );

/** Those that wait for the user. After a restart of the service, an agent has to ask again. */
export const makeApprovals = () => {
  let open: ReadonlyArray<Approval> = [];
  const isSame = (one: Wanted, other: Wanted) =>
    (["workspace", "thread", "cloud", "size", "hours", "cost"] as const).every((key) => one[key] === other[key]);
  return {
    /** Whether the chat of this thread can have an answer. */
    waits: (workspace: string, thread: string) =>
      open.some((one) => one.workspace === workspace && one.thread === thread),
    /** The one that waits already for exactly this, or a new one. */
    ask: (wanted: Wanted, now: number): Approval => {
      open = open.filter(({ at }) => Math.abs(now - at) < KEEP_MS);
      const known = open.find((one) => isSame(one, wanted));
      if (known !== undefined) return known;
      const code = Array.from({ length: 4 }, () => LETTERS[NodeCrypto.randomInt(LETTERS.length)]).join("");
      const approval = { ...wanted, code, at: now };
      open = [...open.slice(1 - MOST), approval];
      return approval;
    },
    /** It is for one rental. */
    use: ({ code }: Approval) => {
      open = open.filter((one) => one.code !== code);
    },
  };
};
export type Approvals = ReturnType<typeof makeApprovals>;
