/** Restarts that wait until no agent is busy, which the service does by itself. */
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

import { WorkspaceContentsError } from "../src/Contents.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import { type Asked, tellNews, whenQuiet } from "../src/restarts.ts";
import { passing } from "./clock.ts";

/** Takes the place of all that runs workspaces. */
const stand = { host: {} as object };
vi.mock("../src/Host.ts", async (real) => {
  const actual = await real<typeof import("../src/Host.ts")>();
  return { ...actual, layer: () => Layer.succeed(actual.WorkspaceHost, stand.host as never) };
});
const { WorkspaceRefusedError } = await import("../src/Host.ts");
const WorkspaceMachine = await import("../src/Machine.ts");

let home = "";
beforeEach(() => void (home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "restarts-"))));
afterEach(() => NodeFS.rmSync(home, { recursive: true, force: true }));

const until = Effect.fnUntraced(function* (isSo: () => boolean) {
  for (const end = performance.now() + 300_000; !isSo(); ) {
    assert.isBelow(performance.now(), end, `it never came to this: ${isSo}`);
    yield* passing("1 second");
  }
});

it.effect("waits again if an agent starts just before the stop, tells each thing once, and stops at any other trouble", () =>
  Effect.gen(function* () {
    const busy = ["A turn.", "A turn.", null, "The job a.", null].map((text) => (text === null ? null : { text, brief: "" }));
    const told: string[] = [];
    let tries = 0;
    const refused = (reason: "busy" | "image") => new WorkspaceRefusedError({ reason, detail: reason });
    const wait = (act: Effect.Effect<string, Error>) =>
      whenQuiet({ busy: () => Effect.sync(() => busy.shift() ?? null) }, "demo", act, (what) => Effect.sync(() => void told.push(what.text)));
    const first = yield* Effect.forkChild(wait(Effect.suspend(() => ((tries += 1) === 1 ? Effect.fail(refused("busy")) : Effect.succeed("done")))));
    yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* Fiber.join(first), "done");
    assert.deepStrictEqual([told, tries], [["A turn.", "The job a."], 2]);
    assert.strictEqual((yield* Effect.flip(wait(Effect.fail(refused("image"))))).message, "image");
    // An engine that does not answer once is no reason to stop after hours.
    let looks = 0;
    const down = new WorkspaceContentsError({ detail: "No answer." });
    const second = yield* Effect.forkChild(
      whenQuiet({ busy: () => Effect.suspend(() => ((looks += 1) === 1 ? Effect.fail(down) : Effect.succeed(null))) }, "demo", Effect.succeed("done"), () => Effect.void),
    );
    yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* Fiber.join(second), "done");
  }),
);

/** The service, with one workspace. */
const service = Effect.gen(function* () {
  const write = (file: string, value: unknown) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(home, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(home, file), typeof value === "string" ? value : JSON.stringify(value));
  };
  write("machine.json", { name: "here", engine: ["podman"], dns: [] });
  write("storage.json", { endpoint: "https://s3.example.com", bucket: "b", prefix: "p", region: "auto", accessKeyId: "id", secretAccessKey: "secret" });
  for (const folder of ["workspaces/demo", "asks/demo/in", "asks/demo/out"]) NodeFS.mkdirSync(NodePath.join(home, folder), { recursive: true });
  const now = { busy: null as string | null, brief: "1 thread is at work", record: { workspace: "w", state: "active", epoch: 4, image: "own:1" }, owned: true, fails: false, outdated: true, isNew: false, hows: [] as Array<object | undefined> };
  const did: string[] = [];
  stand.host = {
    local: Effect.succeed(["demo"]),
    status: () => Effect.sync(() => ({ name: "demo", owned: now.owned, container: "running", record: now.record })),
    supervise: () => Effect.succeed("running"),
    isOutdated: () => Effect.sync(() => now.outdated),
    docker: () => Effect.succeed("off"),
    runs: () => Effect.succeed({ busy: 1, total: 1 }),
    save: () => Effect.succeed({ id: "a".repeat(64), at: 0 }),
    shareImage: () => Effect.succeed("nothing to do"),
    mustBeChosen: () => Effect.void,
    prepareFor: () => Effect.sync(() => void did.push("prepare")),
    canRestartT3: () => Effect.sync(() => now.isNew),
    busy: (_name: string, how?: object) => Effect.sync(() => (now.hows.push(how), now.busy === null ? null : { text: now.busy, brief: now.brief })),
    start: (input: object) =>
      Effect.suspend(() => {
        did.push(JSON.stringify(input));
        if (now.fails) return Effect.fail(new WorkspaceRefusedError({ reason: "image", detail: "No such image." }));
        if (!("onlyT3" in input)) now.record = { ...now.record, epoch: now.record.epoch + 1 };
        return Effect.succeed({ continuedFrom: null });
      }),
  };
  const http = HttpClient.make((asked) => Effect.sync(() => HttpClientResponse.fromWeb(asked, new Response("", { status: 404 }))));
  const run = () => Effect.succeed({ code: 0, stdout: "", stderr: "" });
  const ports = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Layer.succeed(HttpClient.HttpClient, http), Layer.succeed(ProcessRunner.ProcessRunner, { run, show: () => Effect.succeed(0) }));
  const file = NodePath.join(home, "workspaces/demo/restart.json");
  const read = () => (NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : undefined);
  /** The service, until `use` is over. Then it ends, as in an update. */
  const during = <A, E>(use: (machine: (typeof WorkspaceMachine.WorkspaceMachine)["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const machine = yield* WorkspaceMachine.WorkspaceMachine;
      yield* Effect.forkScoped(machine.run);
      return yield* use(machine);
    }).pipe(Effect.scoped, Effect.provide(WorkspaceMachine.layer({ home }).pipe(Layer.provideMerge(ports))));
  return { write, now, did, read, during };
});
const START = '{"name":"demo","restart":true}';
/** The service prepares the next start when it begins, and a restart does it again, because that can be of a later moment. */
const READY = ["prepare", "prepare"];
const START_T3 = '{"name":"demo","onlyT3":true}';

it.effect("an agent asks for a restart, which comes once it is done, and only once", () =>
  Effect.gen(function* () {
    const { write, now, did, read, during } = yield* service;
    now.busy = "A turn in demo is running.";
    const id = "00000000-0000-4000-8000-000000000001";
    yield* during(() =>
      Effect.gen(function* () {
        write(`asks/demo/in/${id}.json`, { at: yield* Clock.currentTimeMillis, ask: "restart" });
        const reply = NodePath.join(home, `asks/demo/out/${id}.json`);
        yield* until(() => NodeFS.existsSync(reply) && JSON.parse(NodeFS.readFileSync(reply, "utf8")).state === "done");
        yield* until(() => read()?.waits === now.busy);
        assert.deepStrictEqual([did, read()], [READY, { epoch: 4, by: "agent", waits: now.busy, brief: now.brief }]);
        now.busy = null;
        yield* until(() => read() === undefined);
        yield* TestClock.adjust("2 minutes");
      }),
    );
    assert.deepStrictEqual(did, [...READY, START]);
  }),
);

it.effect("an agent asks for a restart of only T3 Code, and gets one of all if someone asks for that too", () =>
  Effect.gen(function* () {
    const { write, now, did, read, during } = yield* service;
    Object.assign(now, { isNew: true, outdated: false, busy: "A turn in demo is running." });
    let count = 0;
    const ask = Effect.fnUntraced(function* (more: object = {}) {
      const id = `00000000-0000-4000-8000-00000000000${(count += 1)}`;
      write(`asks/demo/in/${id}.json`, { at: yield* Clock.currentTimeMillis, ask: "restart", ...more });
      const reply = NodePath.join(home, `asks/demo/out/${id}.json`);
      yield* until(() => NodeFS.existsSync(reply) && JSON.parse(NodeFS.readFileSync(reply, "utf8")).state === "done");
      return JSON.parse(NodeFS.readFileSync(reply, "utf8")).whole;
    });
    yield* during((machine) =>
      Effect.gen(function* () {
        assert.isFalse(yield* ask());
        yield* until(() => read()?.waits === now.busy);
        assert.deepStrictEqual(read(), { epoch: 4, by: "agent", onlyT3: true, waits: now.busy, brief: now.brief });
        assert.isTrue(now.hows.every((how) => (how as { onlyT3?: boolean }).onlyT3 === true));
        const { waits } = yield* machine.look({ name: "demo", owned: true, container: "running", record: now.record, kept: [] } as never);
        assert.deepStrictEqual(waits, { here: "T3 Code in it restarts once no agent is busy. Now: A turn in demo is running.", there: "T3 Code in it restarts once no agent is busy. Now 1 thread is at work", onlyT3: true });
        // An update does not wait for it.
        assert.deepStrictEqual(yield* machine.restarts(false), [{ name: "demo", isDone: true }]);
        now.busy = null;
        yield* until(() => read() === undefined);
        // Nothing new is needed for it, and it happens once. The service itself prepared the next start when it began.
        yield* TestClock.adjust("2 minutes");
        assert.deepStrictEqual(did.splice(0), ["prepare", START_T3]);

        now.busy = "A turn in demo is running.";
        assert.isFalse(yield* ask());
        yield* until(() => read()?.waits === now.busy);
        assert.isTrue(yield* ask({ all: true }));
        assert.isTrue(yield* ask(), "all of it still waits");
        now.busy = null;
        yield* until(() => read() === undefined);
        assert.deepStrictEqual(did, ["prepare", START]);
      }),
    );
  }),
);

it.effect("a restart that waited when the service ended, such as in an update, goes on with the next one", () =>
  Effect.gen(function* () {
    const { write, did, read, during } = yield* service;
    write("workspaces/demo/restart.json", { epoch: 4, by: "agent", waits: "A turn in demo is running." });
    yield* during(() => until(() => read() === undefined));
    assert.deepStrictEqual(did, [...READY, START]);
  }),
);

it.effect("a restart goes on after a lost connection to the storage", () =>
  Effect.gen(function* () {
    const { write, now, did, read, during } = yield* service;
    write("workspaces/demo/restart.json", { epoch: 4, by: "update" });
    const { record } = now;
    now.record = undefined as never;
    yield* during(() =>
      Effect.gen(function* () {
        yield* until(() => read()?.waits?.startsWith("Cannot reach the storage"));
        now.record = record;
        yield* until(() => read() === undefined);
      }),
    );
    assert.deepStrictEqual(did, ["prepare", START]);
  }),
);

it.effect("a restart that someone did already, or of a workspace that left, does not happen again", () =>
  Effect.gen(function* () {
    const { write, now, did, read, during } = yield* service;
    for (const change of [{ epoch: 3 }, { epoch: 4, left: true }]) {
      write("workspaces/demo/restart.json", { epoch: change.epoch, by: "update" });
      now.owned = change.left !== true;
      yield* during(() => until(() => read() === undefined));
    }
    assert.notInclude(did, START);
  }),
);

it.effect("an update hears what a restart waits for, and why one failed, which only happens again if someone asks", () =>
  Effect.gen(function* () {
    const { now, did, during } = yield* service;
    const { HOME } = process.env;
    process.env.HOME = home;
    yield* Effect.addFinalizer(() => Effect.sync(() => void (process.env.HOME = HOME)));
    now.busy = "The job convert in demo is running.";
    now.fails = true;
    yield* during((machine) =>
      Effect.gen(function* () {
        const look = Effect.fnUntraced(function* (isSo: (one: Asked | undefined) => boolean) {
          for (let tries = 0; ; tries += 1) {
            const [one] = yield* machine.restarts(false);
            if (isSo(one)) return one;
            assert.isBelow(tries, 5000);
            yield* TestClock.adjust("1 second");
          }
        });
        assert.deepStrictEqual(yield* machine.restarts(true), [{ name: "demo", isDone: false }]);
        assert.strictEqual((yield* look((one) => one?.waits !== undefined))!.waits, now.busy);
        now.busy = null;
        assert.deepStrictEqual(yield* look((one) => one?.problem !== undefined), { name: "demo", isDone: false, problem: "No such image." });
        yield* TestClock.adjust("2 minutes");
        assert.deepStrictEqual(did.filter((one) => one === START), [START]);
        now.fails = false;
        yield* machine.restarts(true);
        assert.deepStrictEqual(yield* look((one) => one?.isDone === true), { name: "demo", isDone: true });
        // It has all of this version now, so there is nothing to do.
        now.outdated = false;
        assert.deepStrictEqual(yield* machine.restarts(true), []);
      }),
    );
  }).pipe(Effect.scoped),
);

it.effect("one that someone takes back does not come once it is quiet, or with the next service, but does if someone asks again", () =>
  Effect.gen(function* () {
    const { write, now, did, read, during } = yield* service;
    now.busy = "A turn in demo is running.";
    write("workspaces/demo/restart.json", { epoch: 4, by: "update", at: 7 });
    yield* during((machine) =>
      Effect.gen(function* () {
        yield* until(() => read()?.waits === now.busy);
        assert.strictEqual(yield* machine.cancelRestart("demo", 4), "cancelled");
        now.busy = null;
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual(yield* machine.cancelRestart("demo", 4), "none");
      }),
    );
    // What it was for stays, so the service does not ask again for the same update.
    assert.deepStrictEqual([did, read()], [READY, { epoch: 4, by: "update", at: 7, cancelled: true }]);
    const id = "00000000-0000-4000-8000-000000000002";
    yield* during(() =>
      Effect.gen(function* () {
        yield* TestClock.adjust("2 minutes");
        assert.notInclude(did, START);
        write(`asks/demo/in/${id}.json`, { at: yield* Clock.currentTimeMillis, ask: "restart" });
        yield* until(() => read() === undefined);
      }),
    );
    assert.deepStrictEqual(did.filter((one) => one !== "prepare"), [START]);
  }),
);

it.effect("whoever looks in a terminal only hears when it begins to wait for something else, and not of each agent", () =>
  Effect.gen(function* () {
    const told: Array<readonly [string, boolean]> = [];
    const tell = tellNews((text, isFirst) => Effect.sync(() => void told.push([text, isFirst])));
    const texts = ['1 thread is at work ("A job").', '2 threads are at work ("A", "B").', '1 thread waits for your answer ("A"), and 1 is at work ("B").', '1 thread waits for your answer ("A").', "The job a in demo is running."];
    for (const text of texts) yield* tell({ text, brief: "" });
    assert.deepStrictEqual(told, [[texts[0]!, true], [texts[2]!, false], [texts[4]!, false]]);
  }),
);
