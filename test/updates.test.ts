/** One update of all machines: what the one does where someone asks for it, what the service of each other one does, and the yes in the chat. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, beforeEach, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vitest";

import packageJson from "../package.json" with { type: "json" };
import { makeApprovals } from "../src/approvals.ts";
import type { Answer } from "../src/asks.ts";
import { type AllSaid, FAILS, type Said, SAYS } from "../src/machines.ts";
import { MESSAGES } from "../src/notify.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import type { Busy } from "../src/Host.ts";
import type { Asked } from "../src/restarts.ts";
import type { Said as Message } from "../src/t3.ts";
import { answerUpdate, makeWanted, updateOthers, type UpdatePorts, type Wanted } from "../src/updates.ts";
import { passing } from "./clock.ts";
import { type Objects, recordsOn } from "./storage.ts";

/** What GitHub does. */
const release = { problem: undefined as (Error & { code?: string }) | undefined, installed: [] as number[], now: () => 0 };
vi.mock("node:sea", () => ({ isSea: () => true }));
vi.mock("../src/update.ts", async (real) => ({
  ...(await real<typeof import("../src/update.ts")>()),
  newest: async () => "99.0.0",
  install: async () => {
    release.installed.push(release.now());
    if (release.problem !== undefined) throw release.problem;
  },
}));
const stand = { host: {} as object };
vi.mock("../src/Host.ts", async (real) => {
  const actual = await real<typeof import("../src/Host.ts")>();
  return { ...actual, layer: () => Layer.succeed(actual.WorkspaceHost, stand.host as never) };
});
const WorkspaceMachine = await import("../src/Machine.ts");

const MINUTE = 60_000;
const [OLD, NEW] = ["1.0.0", "1.1.0"];
type Updating = NonNullable<Said["update"]>;
const said = (at: number, version: string, update?: Partial<Updating>): Said => ({
  ...{ at, version, problems: [], waits: [] },
  ...(update === undefined ? {} : { update: { at: 0, to: NEW, left: [], failed: [], ...update } }),
});

/** The command on `here`, with what the machines say as the minutes go by. */
const command = (more: { restart?: boolean; restarts?: () => ReadonlyArray<Asked>; all: (now: number, asked: Wanted | undefined) => AllSaid }) => {
  const [told, asked]: [string[], Wanted[]] = [[], []];
  const work = updateOthers({
    ...{ here: "here", version: NEW, restart: more.restart ?? false, since: 0, isAlone: false },
    said: Effect.map(Clock.currentTimeMillis, (now) => more.all(now, asked[0])),
    ask: (wanted) => Effect.sync(() => void asked.push(wanted)),
    restarts: Effect.sync(() => more.restarts?.() ?? []),
    tell: (text) => Effect.sync(() => void told.push(text)),
  });
  return { told, asked, work };
};

it.effect("if the new version does not run on the first machine, nothing is asked of the others", () =>
  Effect.gen(function* () {
    // systemd says that all went well, and the service ends at once. What is there is from before.
    const { asked, work } = command({ all: () => ({ here: said(-1, NEW), far: said(0, OLD) }) });
    const running = yield* Effect.forkChild(Effect.flip(work));
    yield* TestClock.adjust("6 minutes");
    const error = yield* Fiber.join(running);
    assert.include(error.message, "This machine has 1.1.0, but its service does not say that it runs. So nothing was asked of your other machines.");
    assert.deepStrictEqual(asked, []);
  }),
);

it.effect("tells how each machine and workspace goes, and does not wait for a machine that is off", () =>
  Effect.gen(function* () {
    let threads = 1;
    const { told, asked, work } = command({
      restart: true,
      // Agents start and end all the time, and that is no news.
      restarts: () => [{ name: "demo", isDone: false, waits: `${(threads += 1)} threads are at work ("Fix the login", and more).` }],
      all: (now, wanted) => {
        const at = Math.floor(now / MINUTE) * MINUTE;
        const update = { at: wanted?.at ?? 0 };
        const isLater = (minutes: number) => now >= minutes * MINUTE;
        const isOff = { gone: said(-60 * MINUTE, OLD), late: said(0, OLD) };
        if (wanted === undefined) return { here: said(at + 1, NEW), a: said(0, OLD), b: said(0, OLD), ...isOff };
        return {
          here: said(at, NEW, { ...update, left: isLater(8) ? [] : ["demo"] }),
          a: isLater(2)
            ? { ...said(at, NEW, { ...update, left: isLater(4) ? [] : ["lab", "site"], failed: isLater(4) ? ["site"] : [] }), waits: [{ about: "lab", what: `${SAYS.waits}. Now ${isLater(3) ? "1 thread waits for your answer" : "2 threads are at work"}` }] }
            : said(at, OLD, update),
          b: said(at, OLD, { ...update, ...(isLater(2) ? { problem: FAILS.download } : {}) }),
          ...isOff,
        };
      },
    });
    const running = yield* Effect.forkChild(work);
    yield* TestClock.adjust("9 minutes");
    const { failed, off } = yield* Fiber.join(running);
    assert.deepStrictEqual(asked, [{ version: NEW, restart: true, at: 0 }]);
    assert.include(told.shift(), "Ctrl-C ends only this output.");
    assert.deepStrictEqual(told, [
      '  demo waits. 2 threads are at work ("Fix the login", and more).',
      "✓ a too.",
      "  lab waits. It restarts once no agent is busy. Now 2 threads are at work.",
      "  site waits. It restarts once no agent is busy.",
      "  lab waits. It restarts once no agent is busy. Now 1 thread waits for your answer.",
      "✓ lab restarted.",
      "✓ demo restarted.",
      "\nRestarted: lab, demo.",
    ]);
    assert.deepStrictEqual(off, ["gone", "late"]);
    assert.deepStrictEqual(failed, [
      "b: the download did not work. It says more: `roamspace status` there.",
      "site on a: it did not restart. `roamspace status` there says why.\n    Solve that. Then run on a: roamspace restart site --wait",
    ]);
  }),
);

it.effect("says which workspaces still have to restart for the new version, or that none has to", () =>
  Effect.gen(function* () {
    const after = Effect.fnUntraced(function* (restart: boolean, outdated: ReadonlyArray<string>) {
      const { told, work } = command({
        restart,
        all: (now, wanted) => {
          const at = Math.floor(now / MINUTE) * MINUTE;
          const mine = { ...said(at + 1, NEW, { at: wanted?.at ?? -1 }), outdated };
          return { here: mine, far: wanted !== undefined && now >= wanted.at + MINUTE ? mine : said(at, OLD) };
        },
      });
      const running = yield* Effect.forkChild(work);
      yield* TestClock.adjust("5 minutes");
      return [told.at(-1), (yield* Fiber.join(running)).outdated];
    });
    for (const restart of [true, false]) assert.deepStrictEqual(yield* after(restart, []), ["\nNo workspace has to restart: those that run have this version already.", []]);
    assert.deepStrictEqual(yield* after(false, ["demo"]), ["✓ far too.", ["demo", "demo on far"]]);
  }),
);

let home = "";
const { HOME } = process.env;
beforeEach(() => {
  process.env.HOME = home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "updates-"));
  Object.assign(release, { problem: undefined, installed: [] });
});
afterEach(() => {
  process.env.HOME = HOME;
  NodeFS.rmSync(home, { recursive: true, force: true });
});
const until = Effect.fnUntraced(function* (isSo: () => boolean) {
  for (const end = performance.now() + 300_000; !isSo(); ) {
    assert.isBelow(performance.now(), end, `it never came to this: ${isSo}`);
    yield* passing("5 seconds");
  }
});

/** The service of a machine with two workspaces, of which `fresh` needs no restart. */
const service = (wanted: Wanted | null) => {
  const write = (file: string, text: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(home, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(home, file), text);
  };
  write("machine.json", JSON.stringify({ name: "here", engine: ["podman"], dns: [] }));
  write("save.key", "key");
  write("storage.json", JSON.stringify({ endpoint: "https://s3.example.com", bucket: "b", prefix: "p", region: "auto", accessKeyId: "id", secretAccessKey: "secret" }));
  for (const name of ["demo", "fresh"]) NodeFS.mkdirSync(NodePath.join(home, "workspaces", name), { recursive: true });
  const [commands, started]: [string[], string[]] = [[], []];
  const now = { fails: false, answers: true, busy: null as Busy | null, outdated: new Set(["demo"]) };
  stand.host = {
    local: Effect.succeed(["demo", "fresh"]),
    status: (name: string) => Effect.succeed({ name, owned: true, container: "running", kept: [], old: [], record: { workspace: name, state: "active", epoch: 4, image: "own:1", machine: "here", savedAt: new Date(8.64e15).toISOString() } }),
    isOutdated: ({ name }: { name: string }) => Effect.suspend(() => (now.answers ? Effect.succeed(now.outdated.has(name)) : Effect.fail(new Error("cannot list containers")))),
    supervise: () => Effect.succeed("running"),
    docker: () => Effect.succeed("off"),
    runs: () => Effect.succeed({ busy: 1, total: 1 }),
    save: () => Effect.succeed({ id: "a".repeat(64), at: 0 }),
    shareImage: () => Effect.succeed("nothing to do"),
    mustBeChosen: () => Effect.void,
    prepareFor: () => Effect.void,
    busy: () => Effect.sync(() => now.busy),
    start: ({ name }: { name: string }) =>
      Effect.suspend(() => {
        started.push(name);
        return now.fails ? Effect.fail(new Error("No room in /home/me.")) : Effect.sync(() => (now.outdated.delete(name), { continuedFrom: null }));
      }),
  };
  const objects = new Map([["/b/p/update.json", JSON.stringify(wanted)]]);
  /** What came to another address than the storage. */
  const sent: Array<readonly [url: string, text: string]> = [];
  const http = HttpClient.make((asked) =>
    Effect.sync(() => {
      const { pathname } = new URL(asked.url);
      if (asked.method === "POST") {
        sent.push([asked.url, new TextDecoder().decode(asked.body._tag === "Uint8Array" ? asked.body.body : undefined)]);
        return HttpClientResponse.fromWeb(asked, new Response("{}"));
      }
      if (asked.method === "PUT") objects.set(pathname, new TextDecoder().decode(asked.body._tag === "Uint8Array" ? asked.body.body : undefined));
      const text = objects.get(pathname);
      return HttpClientResponse.fromWeb(asked, new Response(text ?? "", { status: text === undefined ? 404 : 200, headers: { etag: '"1"' } }));
    }),
  );
  const run: ProcessRunner.ProcessRunner["Service"]["run"] = ({ command, args }) => Effect.sync(() => (commands.push([command, ...args].join(" ")), { code: 0, stdout: "", stderr: "" }));
  const ports = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Layer.succeed(HttpClient.HttpClient, http), Layer.succeed(ProcessRunner.ProcessRunner, { run, show: () => Effect.succeed(0) }));
  const mine = () => (JSON.parse(objects.get("/b/p/machines.json") ?? "{}") as Record<string, Said>).here;
  const during = <A, E>(use: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const machine = yield* WorkspaceMachine.WorkspaceMachine;
      const clock = yield* Clock.Clock;
      release.now = () => clock.currentTimeMillisUnsafe();
      yield* Effect.forkScoped(machine.run);
      return yield* use;
    }).pipe(Effect.scoped, Effect.provide(WorkspaceMachine.layer({ home }).pipe(Layer.provideMerge(ports))));
  return { objects, sent, commands, started, now, mine, during, refreshes: () => commands.filter((one) => one.endsWith(" refresh")).length };
};

it.effect("a machine that comes back later gets the version that someone asked for, and tries again if the download fails", () =>
  Effect.gen(function* () {
    release.problem = new Error("GitHub answered 503 for /home/me.");
    // From long before this service started.
    const { mine, during, refreshes, started } = service({ version: "99.0.0", restart: true, at: -9 * 3_600_000 });
    yield* during(
      Effect.gen(function* () {
        yield* until(() => mine()?.update?.problem === FAILS.download);
        const { at, to } = mine()!.update!;
        assert.deepStrictEqual([at, to, refreshes()], [-9 * 3_600_000, "99.0.0", 0]);
        assert.notInclude(JSON.stringify(mine()), "/home/me");
        assert.include(NodeFS.readFileSync(NodePath.join(home, "update.json"), "utf8"), "GitHub answered 503");
        release.problem = undefined;
        yield* until(() => refreshes() === 1);
        const [first, second] = release.installed;
        assert.isTrue(second! - first! >= 10 * MINUTE && second! - first! <= 12 * MINUTE, `${second! - first!}`);
        // Not before the new version runs.
        assert.deepStrictEqual(started, []);
      }),
    );
  }),
);

it.effect("after an update, a machine prepares the next start of each workspace, one at a time, also if nobody asked for a restart", () =>
  Effect.gen(function* () {
    const { during, started } = service(null);
    const did: string[] = [];
    let offline = true;
    Object.assign(stand.host, {
      prepareFor: () =>
        Effect.gen(function* () {
          did.push("begins");
          yield* Effect.sleep("3 minutes");
          if (offline) return yield* Effect.fail(new Error("The internet is gone."));
          did.push("done");
        }),
    });
    yield* during(
      Effect.gen(function* () {
        yield* until(() => did.length === 2);
        yield* TestClock.adjust("10 minutes");
        assert.deepStrictEqual(did, ["begins", "begins"]);
        offline = false;
        yield* until(() => did.length === 6);
        yield* TestClock.adjust("3 hours");
      }),
    );
    assert.deepStrictEqual([did.slice(2), started], [["begins", "done", "begins", "done"], []]);
  }),
);

it.effect("with the wanted version, a machine restarts the workspaces that need it, once for each time that someone asks", () =>
  Effect.gen(function* () {
    const wanted = { version: packageJson.version, restart: true, at: 1 };
    const { objects, mine, during, now, started } = service(wanted);
    now.fails = true;
    yield* during(
      Effect.gen(function* () {
        yield* until(() => mine()?.update?.failed.length === 1);
        assert.deepStrictEqual(mine()!.update, { at: 1, to: packageJson.version, left: [], failed: ["demo"] });
        yield* TestClock.adjust("5 minutes");
        assert.deepStrictEqual(started, ["demo"]);
      }),
    );
    now.fails = false;
    assert.deepStrictEqual(mine()!.outdated, ["demo"]);
    // Not again with a new start of the service, but if someone asks again.
    yield* during(
      Effect.gen(function* () {
        yield* until(() => mine()!.at > 5 * MINUTE);
        assert.deepStrictEqual(started, ["demo"]);
        objects.set("/b/p/update.json", JSON.stringify({ ...wanted, at: 2 }));
        yield* until(() => mine()!.update!.at === 2 && mine()!.update!.left.length + mine()!.update!.failed.length === 0);
        assert.deepStrictEqual(started, ["demo", "demo"]);
      }),
    );
    assert.deepStrictEqual([release.installed, mine()!.outdated], [[], []]);
  }),
);

it.effect("a restart that someone asked for an earlier version does not count for a later one", () =>
  Effect.gen(function* () {
    const { mine, during, started } = service({ version: "0.0.1", restart: true, at: 1 });
    yield* during(
      Effect.gen(function* () {
        yield* until(() => mine() !== undefined);
        yield* TestClock.adjust("5 minutes");
        assert.deepStrictEqual([started, mine()!.outdated], [[], ["demo"]]);
      }),
    );
  }),
);

it.effect("while Podman does not answer, a machine never says that no workspace has to restart", () =>
  Effect.gen(function* () {
    const { mine, now, during } = service(null);
    now.answers = false;
    yield* during(
      Effect.gen(function* () {
        yield* TestClock.adjust("3 minutes");
        assert.isUndefined(mine());
        now.answers = true;
        yield* until(() => mine() !== undefined);
      }),
    );
    assert.deepStrictEqual(mine()!.outdated, ["demo"]);
  }),
);

it.effect("the service sends the message that a workspace is not saved, and has what it needs for that on its own disk", () =>
  Effect.gen(function* () {
    const { objects, sent, during } = service(null);
    let savedAt = 0;
    const { status } = stand.host as { status: (name: string) => Effect.Effect<{ record: object }> };
    const look = (name: string) => Effect.map(status(name), (one) => ({ ...one, record: { ...one.record, savedAt: new Date(savedAt).toISOString() } }));
    Object.assign(stand.host, { status: look, all: Effect.suspend(() => Effect.map(Effect.all(["demo", "fresh"].map(look)), (workspaces) => ({ workspaces, missing: null }))) });
    const address = "https://ntfy.example.com/topic";
    objects.set("/b/p/notify.json", JSON.stringify({ address, told: {}, isOpen: false, wellAt: 0 }));
    const kept = () => JSON.parse(NodeFS.readFileSync(NodePath.join(home, "notify.json"), "utf8"));
    yield* during(
      Effect.gen(function* () {
        yield* until(() => sent.length > 0);
        assert.deepStrictEqual(sent, [[address, MESSAGES.lost]]);
        assert.isAbove(yield* Clock.currentTimeMillis, 45 * MINUTE);
        yield* until(() => kept().toldAt !== null);
        savedAt = 8.64e15;
        yield* until(() => sent.length > 1 && kept().toldAt === null);
        assert.deepStrictEqual(sent.slice(1), [[address, MESSAGES.back]]);
      }),
    );
  }),
);

it.effect("the other machines hear in numbers what a restart waits for, and not each time that an agent starts or ends", () =>
  Effect.gen(function* () {
    const { objects, mine, during, now, started } = service({ version: packageJson.version, restart: true, at: 1 });
    const says = () => mine()?.waits[0]?.what;
    const isBusy = (brief: string) => void (now.busy = { text: `${brief} ("Fix the login").`, brief });
    isBusy("1 thread is at work");
    yield* during(
      Effect.gen(function* () {
        yield* until(() => says() === "It restarts once no agent is busy. Now 1 thread is at work");
        const { at } = mine()!;
        isBusy("2 threads are at work");
        yield* TestClock.adjust("3 minutes");
        assert.strictEqual(mine()!.at, at);
        isBusy("1 thread waits for your answer, and 1 is at work");
        yield* until(() => says() === "It restarts once no agent is busy. Now 1 thread waits for your answer, and 1 is at work");
        assert.isBelow(mine()!.at - at, 9 * MINUTE);
        assert.notInclude([...objects.values()].join(""), "Fix the login");
        // Whoever looks at the update hears that this one did not restart.
        NodeFS.writeFileSync(NodePath.join(home, "workspaces/demo/restart.json"), JSON.stringify({ epoch: 4, by: "update", at: 1, cancelled: true }));
        yield* until(() => mine()!.update!.left.length === 0);
        assert.deepStrictEqual([mine()!.update!.failed, mine()!.waits, started], [["demo"], [], []]);
      }),
    );
  }),
);

it.effect("in a workspace, status names the threads of that workspace, and only counts those of others", () =>
  Effect.gen(function* () {
    const { during, now } = service(null);
    const host = stand.host as Record<string, unknown>;
    host.all = Effect.map(Effect.all(["demo", "fresh"].map(host.status as (name: string) => Effect.Effect<object>)), (workspaces) => ({ workspaces, missing: null }));
    now.busy = { text: '1 thread is at work ("Fix the login").', brief: "1 thread is at work" };
    for (const name of ["demo", "fresh"]) NodeFS.writeFileSync(NodePath.join(home, "workspaces", name, "restart.json"), JSON.stringify({ epoch: 4, by: "agent", waits: now.busy.text, brief: now.busy.brief }));
    for (const side of ["in", "out"]) NodeFS.mkdirSync(NodePath.join(home, "asks/demo", side), { recursive: true });
    const id = "00000000-0000-4000-8000-000000000001";
    const reply = NodePath.join(home, `asks/demo/out/${id}.json`);
    const answer = () => (NodeFS.existsSync(reply) ? JSON.parse(NodeFS.readFileSync(reply, "utf8")) : undefined);
    yield* during(
      Effect.gen(function* () {
        NodeFS.writeFileSync(NodePath.join(home, `asks/demo/in/${id}.json`), JSON.stringify({ at: yield* Clock.currentTimeMillis, ask: "overview" }));
        yield* until(() => answer()?.text !== undefined);
      }),
    );
    assert.match(answer().text, /^demo: .*\n {2}last save: .*\n {2}It restarts once no agent is busy\. Now: 1 thread is at work \("Fix the login"\)\.\nfresh: .*\n {2}last save: .*\n {2}It restarts once no agent is busy\. Now 1 thread is at work\.\n/u);
  }),
);

it.effect("in a workspace, all machines only get the newest version after the user's own yes in the chat", () =>
  Effect.gen(function* () {
    const began: Array<readonly [string, boolean]> = [];
    let [chat, wanted, last]: [ReadonlyArray<Message>, Wanted | null, Answer | undefined] = [[], null, undefined];
    let all: AllSaid = { here: said(0, OLD), far: said(0, OLD) };
    const ports: UpdatePorts = {
      newest: Effect.succeed(NEW),
      said: Effect.sync(() => all),
      wanted: Effect.sync(() => wanted),
      approvals: makeApprovals(),
      chat: () => Effect.sync(() => chat),
      start: (...of) => Effect.sync(() => void began.push(of)),
    };
    const ask = (more: object = { restart: true, thread: "t1" }) =>
      Effect.map(answerUpdate(ports, "demo", { at: 0, ask: "update", ...more }, (answer) => Effect.sync(() => void (last = answer))), () => last!);
    assert.include((yield* ask({ restart: true })).text, "T3CODE_THREAD_ID is not set");
    const first = yield* ask();
    assert.strictEqual(first.state, "refused");
    assert.include(first.text, "/releases/tag/v1.1.0\n");
    const option = /^ {2}(Approve the update of all machines to 1\.1\.0, with a restart of the workspaces that need it \(\w{4}\))$/mu.exec(first.text!)![1]!;
    for (const one of [{ from: "agent", text: option }, { from: "user", text: option, answers: ["No"] }] as const) {
      chat = [{ at: 0, ...one }];
      assert.strictEqual((yield* ask()).text, first.text);
    }
    chat = [{ at: 0, from: "user", text: "Update?", answers: [option] }];
    // They approved a restart too, and that is another question.
    assert.strictEqual((yield* ask({ thread: "t1" })).state, "refused");
    assert.deepStrictEqual(began, []);
    const yes = yield* ask();
    assert.strictEqual(yes.state, "done");
    assert.include(yes.text, "So finish your work and end your turn.");
    assert.deepStrictEqual(began, [[NEW, true]]);
    // Once, also if the machines did not hear it yet.
    assert.strictEqual((yield* ask()).state, "refused");

    wanted = { version: NEW, restart: true, at: 1 };
    assert.include((yield* ask()).text, "This was asked for already");
    all = { here: said(0, NEW, { at: 1 }), far: said(0, NEW, { at: 1 }) };
    assert.include((yield* ask()).text, "There is nothing to do. All machines of the user have 1.1.0");
    assert.lengthOf(began, 1);
  }),
);

it.effect("the service begins what the user approved apart from itself, because that restarts it", () =>
  Effect.gen(function* () {
    const { commands, during } = service(null);
    let chat: ReadonlyArray<Message> = [];
    Object.assign(stand.host, { chat: () => Effect.sync(() => chat) });
    const ask = Effect.fnUntraced(function* (i: number) {
      const [id, folder] = [`00000000-0000-4000-8000-00000000000${i}`, NodePath.join(home, "asks/demo")];
      for (const side of ["in", "out"]) NodeFS.mkdirSync(NodePath.join(folder, side), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(folder, `in/${id}.json`), JSON.stringify({ at: yield* Clock.currentTimeMillis, ask: "update", restart: true, thread: "t1" }));
      const reply = NodePath.join(folder, `out/${id}.json`);
      yield* until(() => NodeFS.existsSync(reply));
      return JSON.parse(NodeFS.readFileSync(reply, "utf8")) as Answer;
    });
    yield* during(
      Effect.gen(function* () {
        const { text } = yield* ask(1);
        chat = [{ at: yield* Clock.currentTimeMillis, from: "user", text: /type: (.*)$/mu.exec(text!)![1]! }];
        assert.include((yield* ask(2)).text, "The update of all machines to 99.0.0 began.");
      }),
    );
    const line = commands.find((one) => one.startsWith("systemd-run "))!;
    assert.match(line, /^systemd-run --user --collect --quiet --unit=roamspace-update sh -c .*ROAMSPACE_HOME=.* update --all --restart --yes --to 99\.0\.0$/u);
  }),
);

it.effect("a second question for the same version never takes back that workspaces restart, and an older version changes nothing", () =>
  Effect.gen(function* () {
    const wanted = makeWanted(recordsOn(new Map<string, Uint8Array>() as Objects));
    yield* wanted.ask({ version: "2.0.0", restart: true, at: 1 });
    // One machine is off meanwhile. It still has to restart its workspaces when it is back.
    yield* wanted.ask({ version: "2.0.0", restart: false, at: 2 });
    // And one that was taken back does not come again: nobody asked for that since.
    assert.deepStrictEqual(yield* wanted.read, { version: "2.0.0", restart: true, at: 2, restartAt: 1 });
    yield* wanted.ask({ version: "1.9.0", restart: false, at: 3 });
    yield* wanted.ask({ version: "2.0.0", restart: false, at: 3 });
    assert.deepStrictEqual(yield* wanted.read, { version: "2.0.0", restart: true, at: 3, restartAt: 1 });
    yield* wanted.ask({ version: "2.0.0", restart: true, at: 4 });
    assert.deepStrictEqual(yield* wanted.read, { version: "2.0.0", restart: true, at: 4 });
    yield* wanted.ask({ version: "2.1.0", restart: false, at: 5 });
    assert.deepStrictEqual(yield* wanted.read, { version: "2.1.0", restart: false, at: 5 });
  }),
);
