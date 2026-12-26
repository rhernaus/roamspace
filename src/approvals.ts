/**
 * When a rental goes over a budget, the user can approve that one. The service gives out a text, an agent
 * shows it on a question card, and the service looks in the chat for the answer. So it does not matter
 * what the agent says about it.
 */
import * as NodeCrypto from "node:crypto";

import type { Said } from "./t3.ts";

export interface Wanted {
  readonly workspace: string;
  readonly thread: string;
  readonly cloud: string;
  readonly size: string;
  readonly hours: number;
  /** Also if the workspace has one of that size already. */
  readonly another: boolean;
  /** The most it can cost, as the user sees it. */
  readonly cost: string;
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
export const labelFor = ({ cost, size, cloud, hours, code }: Approval) =>
  `Approve ${cost} for ${size} at ${cloud}, ${hours} h (${code})`;

/** Without a card. It has the price, because an agent could tell another one. */
export const typedFor = ({ cost, code }: Approval) => `approve ${cost} ${code}`;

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
    (["workspace", "thread", "cloud", "size", "hours", "another", "cost"] as const).every((key) => one[key] === other[key]);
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
    /** Whoever rents this uses up the approval for it, also if there turned out to be enough money. */
    use: (wanted: Wanted) => {
      open = open.filter((one) => !isSame(one, wanted));
    },
  };
};
export type Approvals = ReturnType<typeof makeApprovals>;
