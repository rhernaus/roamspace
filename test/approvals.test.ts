import { assert, it } from "@effect/vitest";

import { type Approval, isApproved, labelFor, makeApprovals } from "../src/approvals.ts";

const NOW = Date.UTC(2026, 11, 26, 12);
const WANTED = { workspace: "w1", thread: "t1", cloud: "aws", size: "c7i.xlarge", hours: 2, another: false, cost: "$0.41" };
const user = (text: string) => ({ at: NOW, from: "user" as const, text });
const agent = (text: string) => ({ at: NOW, from: "agent" as const, text });

it("only the user's own answer counts, on a card or in their words", () => {
  const approval: Approval = { ...WANTED, code: "K7QF", at: NOW };
  const label = labelFor(approval);
  assert.strictEqual(label, "Approve $0.41 for c7i.xlarge at aws, 2 h (K7QF)");
  const card = (question: string, ...answers: string[]) => ({ ...user([question, ...answers].join("\n")), answers });
  for (const one of [card("Rent it?", label), card("Rent it?", `${label} (Recommended)`), user("approve $0.41 K7QF"), user(" Approve $0.41 k7qf. ")])
    assert.isTrue(isApproved([user("hello"), one, agent("ok")], approval), one.text);
  for (const said of [
    [],
    // Whoever is not the user, whatever they say.
    [agent(label), agent("approve $0.41 K7QF"), { ...card("Rent it?", label), from: "agent" as const }],
    // The question holds it, and the answer is another one, or only a picture.
    [card(label, "No"), card(`Rent it?\n${label}`), card("approve $0.41 K7QF")],
    // With other answers beside it, it is not clear what they want.
    [card("Rent it?", "No", label), card("Two questions", label, "Blue")],
    // From before it was asked, such as with the same code.
    [{ ...card("Rent it?", label), at: NOW - 1 }, { ...user("approve $0.41 K7QF"), at: NOW - 1 }],
    // Another price, size, provider, number of hours or code.
    [card("Rent?", label.replace("0.41", "0.04")), card("Rent?", label.replace("2 h", "9 h"))],
    [card("Rent?", label.replace("aws", "boat")), card("Rent?", label.replace("K7QF", "K7QA"))],
    // Without the price, an agent could have told another one.
    [user("approve K7QF"), user("approve $0.04 K7QF"), user("approve"), user("yes"), user("do not approve $0.41 K7QF")],
    [user("why would I approve $0.41 K7QF?"), user(`This is what it said:\n${label}`)],
  ])
    assert.isFalse(isApproved(said, approval), JSON.stringify(said));
});

it("each approval is for exactly one thing, once", () => {
  const approvals = makeApprovals();
  assert.isFalse(approvals.waits("w1", "t1"));
  const first = approvals.ask(WANTED, NOW);
  assert.match(first.code, /^[A-Z0-9]{4}$/u);
  assert.isTrue(approvals.waits("w1", "t1"));
  assert.isFalse(approvals.waits("w2", "t1") || approvals.waits("w1", "t2"));
  // Asking again shows the same text, so that an answer to the first card still counts.
  assert.strictEqual(approvals.ask(WANTED, NOW + 60_000), first);
  for (const other of [{ hours: 3 }, { size: "c7i.2xlarge" }, { cost: "$0.42" }, { thread: "t2" }, { workspace: "w2" }, { cloud: "google" }, { another: true }])
    assert.notStrictEqual(approvals.ask({ ...WANTED, ...other }, NOW).code, first.code);
  approvals.use(WANTED);
  const second = approvals.ask(WANTED, NOW);
  assert.notStrictEqual(second.code, first.code);
  assert.isFalse(isApproved([{ ...user("Rent?"), answers: [labelFor(first)] }], second));
  // Later, the answer is too old.
  assert.notStrictEqual(approvals.ask(WANTED, NOW + 13 * 3_600_000).code, second.code);
});

it("an agent that asks for everything does not fill the memory", () => {
  const approvals = makeApprovals();
  const first = approvals.ask(WANTED, NOW);
  for (let hours = 3; hours < 63; hours += 1) approvals.ask({ ...WANTED, hours }, NOW);
  assert.notStrictEqual(approvals.ask(WANTED, NOW).code, first.code);
});
