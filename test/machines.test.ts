/** What each machine says of itself, and what `roamspace status` in a workspace makes of it. */
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { WorkspaceStatus } from "../src/Host.ts";
import { type AllSaid, makeMachines, overview, SAYS, type Said, wrongWith } from "../src/machines.ts";
import { type Objects, recordsOn } from "./storage.ts";

const NOW = Date.parse("2026-12-31T12:00:00Z");
const MINUTE = 60_000;
const said = (more: Partial<Said> = {}): Said => ({ at: NOW - MINUTE, version: "1.0.0", problems: [], waits: [], ...more });
const workspace = (name: string, machine: string, more: Partial<WorkspaceStatus> = {}, record: object = {}): WorkspaceStatus => ({
  ...{ name, phase: "running", kept: [], old: [], container: "running", owned: true },
  record: { version: 2, workspace: "w", epoch: 1, machine, image: "t3code:1.2.3", state: "active", snapshot: "a", savedAt: new Date(NOW - MINUTE).toISOString(), ...record } as never,
  ...more,
});

it.effect("a machine only changes what it says itself", () =>
  Effect.gen(function* () {
    const machines = makeMachines(recordsOn(new Map<string, Uint8Array>() as Objects));
    assert.deepStrictEqual(yield* machines.read, {});
    const [one, two] = [said(), said({ problems: [{ about: "demo", what: SAYS.docker }] })];
    yield* Effect.all([machines.set("one", one), machines.set("two", two)], { concurrency: 2 });
    assert.deepStrictEqual(yield* machines.read, { one, two });
    yield* machines.set("one", undefined);
    assert.deepStrictEqual(yield* machines.read, { two });
  }),
);

it("all that is wrong here has a sentence for the others, which never has a path or an error in it", () => {
  const all = (one: WorkspaceStatus, found = {}) => wrongWith(one, found, NOW).map(({ what }) => what);
  assert.deepStrictEqual(all(workspace("demo", "home")), []);
  assert.deepStrictEqual(all(workspace("demo", "home", { kept: ["/home/me/secret"], container: "absent" }), { saves: "No room in /home/me.", docker: "No crun.", restart: "No room." }), [SAYS.down, SAYS.saves, SAYS.docker, SAYS.restart, SAYS.kept]);
  assert.deepStrictEqual(all(workspace("demo", "home", {}, { savedAt: new Date(NOW - 50 * MINUTE).toISOString() })), [SAYS.saves]);
  assert.deepStrictEqual(all(workspace("demo", "home", { record: null, owned: false })), [SAYS.record]);
  // A released one has nothing to run or save.
  assert.deepStrictEqual(all(workspace("demo", "home", { owned: false, container: "absent" }, { state: "saved", savedAt: new Date(0).toISOString() })), []);
});

it("in a workspace, status says the same of each machine, also of its own, and never where something is", () => {
  const look = (all: AllSaid, more: Partial<Parameters<typeof overview>[0]> = {}) =>
    overview({ all, workspaces: [workspace("demo", "home"), workspace("lab", "office", { owned: false, container: "absent" })], lenders: [], keeper: null, copies: {}, now: NOW, ...more });
  const well = look({ home: said(), office: said() });
  assert.match(well, /^demo: on home, with T3 Code 1\.2\.3\n {2}last save: work until 31 Dec 2026, .*\nlab: on office, with T3 Code 1\.2\.3\n {2}last save: .*\n✓ All is well\.$/u);

  const problems = [{ about: "demo", what: SAYS.docker }];
  const copy = { place: "/mnt/disk", every: "night" as const, by: "home", until: NOW - 3 * 24 * 60 * MINUTE, problem: "/mnt/disk is not there." };
  const wrong = look({ home: said({ problems }), office: said({ at: NOW - 40 * MINUTE, version: "0.9.0" }) }, { copies: { usb: copy } });
  assert.include(wrong, "\n  problem: Docker does not work in it.\n  More about it: `roamspace status` on home\nlab: ");
  assert.include(wrong, "\nNothing was heard of office for 40 minutes. Is it on?\nCopy usb: 3 days old. home: It could not make a newer one. `roamspace status` there says why.\n✗ Not all is well. Look above at: demo, office, the copies.");
  assert.notInclude(wrong, "/mnt");

  const large = look({ home: said(), office: said() }, { workspaces: [workspace("demo", "home", {}, { local: true })] });
  assert.match(large, /\n {2}last save: .*\n {2}in no save: \/state\/local on home\. `roamspace status` there says how large it is\n✓ All is well\.$/u);

  const older = look({ home: said() });
  assert.include(older, "\nNo problem was found, but not all is known.\n  office can have a problem that only shows with `roamspace status` there.");
  assert.include(look({ home: said(), office: said({ version: "0.9.0" }) }), "\nVersions of roamspace: 1.0.0 on home; 0.9.0 on office\n✓ All is well.");
  // The machine that keeps the storage matters too, and its address has no capitals.
  assert.include(look({ home: said(), office: said(), NAS: said({ at: NOW - 60 * MINUTE }) }, { keeper: "nas", copies: { usb: { ...copy, until: NOW, problem: null } } }), "\nNothing was heard of NAS for 60 minutes. Is it on?\n✗");
});
