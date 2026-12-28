/** Restarts that wait until no agent is busy: what the service does by itself, and what `roamspace update --restart` tells of it. */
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
import { type Asked, type Place, restartAll, whenQuiet } from "../src/restarts.ts";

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

/** Files take real time, and all else goes by the clock of the test. */
const until = Effect.fnUntraced(function* (isSo: () => boolean) {
  for (const end = performance.now() + 60_000; !isSo(); ) {
    assert.isBelow(performance.now(), end, `it never came to this: ${isSo}`);
    yield* TestClock.adjust("1 second");
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 2)));
  }
});

it.effect("waits again if an agent starts just before the stop, tells each thing once, and stops at any other trouble", () =>
  Effect.gen(function* () {
    const busy = ["A turn.", "A turn.", null, "The job a.", null] as Array<string | null>;
    const told: string[] = [];
    let tries = 0;
    const refused = (reason: "busy" | "image") => new WorkspaceRefusedError({ reason, detail: reason });
    const wait = (act: Effect.Effect<string, Error>) =>
      whenQuiet({ busy: () => Effect.sync(() => busy.shift() ?? null) }, "demo", act, (what) => Effect.sync(() => void told.push(what)));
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
  const now = { busy: null as string | null, record: { workspace: "w", state: "active", epoch: 4, image: "own:1" }, owned: true, fails: false };
  const did: string[] = [];
  stand.host = {
    local: Effect.succeed(["demo"]),
    status: () => Effect.sync(() => ({ name: "demo", owned: now.owned, container: "running", record: now.record })),
    supervise: () => Effect.succeed("running"),
    docker: () => Effect.succeed("off"),
    runs: () => Effect.succeed({ busy: 1, total: 1 }),
    save: () => Effect.succeed({ id: "a".repeat(64), at: 0 }),
    shareImage: () => Effect.succeed("nothing to do"),
    prepare: () => Effect.sync(() => void did.push("prepare")),
    busy: () => Effect.sync(() => now.busy),
    start: (input: object) =>
      Effect.suspend(() => {
        did.push(JSON.stringify(input));
        if (now.fails) return Effect.fail(new WorkspaceRefusedError({ reason: "image", detail: "No such image." }));
        now.record = { ...now.record, epoch: now.record.epoch + 1 };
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
        assert.deepStrictEqual([did, read()], [["prepare"], { epoch: 4, by: "agent", waits: now.busy }]);
        now.busy = null;
        yield* until(() => read() === undefined);
        yield* TestClock.adjust("2 minutes");
      }),
    );
    assert.deepStrictEqual(did, ["prepare", START]);
  }),
);

it.effect("a restart that waited when the service ended, such as in an update, goes on with the next one", () =>
  Effect.gen(function* () {
    const { write, did, read, during } = yield* service;
    write("workspaces/demo/restart.json", { epoch: 4, by: "agent", waits: "A turn in demo is running." });
    yield* during(() => until(() => read() === undefined));
    assert.deepStrictEqual(did, ["prepare", START]);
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
    assert.deepStrictEqual(did, []);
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
      }),
    );
  }).pipe(Effect.scoped),
);

/** A machine that answers with the next of these each time, and then goes on with the last. */
const place = (machine: string | undefined, ...answers: Array<ReadonlyArray<Asked> | string>): Place & { readonly asked: boolean[] } => {
  const asked: boolean[] = [];
  return {
    machine,
    asked,
    look: (isNew) =>
      Effect.suspend(() => {
        asked.push(isNew);
        const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
        return typeof answer === "string" ? Effect.fail({ message: answer }) : Effect.succeed(answer);
      }),
  };
};
const follow = (places: ReadonlyArray<Place>) => {
  const told: string[] = [];
  return { told, all: restartAll(places, (text) => Effect.sync(() => void told.push(text))) };
};

it.effect("an update tells of each workspace how it went, also if a machine is away for a moment or for good", () =>
  Effect.gen(function* () {
    const waits = { name: "demo", isDone: false, waits: "A turn in demo is running." };
    const here = place(undefined, [{ name: "demo", isDone: false }, { name: "site", isDone: false }], [waits, { name: "site", isDone: false, problem: "No room." }], [waits], [{ ...waits, isDone: true }]);
    const { told, all } = follow([
      here,
      place("a", [{ name: "lab", isDone: false }], "gone", [{ name: "lab", isDone: true }]),
      place("b", [{ name: "far", isDone: false }], "It does not answer."),
      place("c", "It is off."),
      place("d", []),
    ]);
    const running = yield* Effect.forkChild(all);
    yield* TestClock.adjust("10 minutes");
    assert.deepStrictEqual(yield* Fiber.join(running), [
      "The workspaces on c: It is off.\n    Then run on c: roamspace restart <workspace> --wait",
      "site: No room.\n    Solve that. Then run: roamspace restart site --wait",
      "far on b: It does not answer.\n    Then run on b: roamspace restart far --wait",
    ]);
    assert.include(told[0], "Restarting demo, site, lab, far, each as soon as no agent in it is busy.");
    assert.deepStrictEqual(told.slice(1), ["  demo waits. A turn in demo is running.", "✓ lab restarted.", "✓ demo restarted.", "\nRestarted: lab, demo."]);
    assert.deepStrictEqual(here.asked, [true, false, false, false]);
  }),
);

it.effect("whoever stops looking hears what still has to restart, and a terminal that closes ends nothing before all are asked", () =>
  Effect.gen(function* () {
    const deaf: number[] = [];
    const before = process.listenerCount("SIGHUP");
    const one = place("a", [{ name: "lab", isDone: false }]);
    const { told, all } = follow([{ ...one, look: (isNew) => Effect.andThen(Effect.sync(() => void deaf.push(process.listenerCount("SIGHUP") - before)), one.look(isNew)) }]);
    const running = yield* Effect.forkChild(all);
    yield* TestClock.adjust("7 seconds");
    yield* Fiber.interrupt(running);
    assert.deepStrictEqual(deaf, [1, 0]);
    assert.strictEqual(told.at(-1), "\nNot restarted yet. Their machines still do that:\n  lab on a. To cut off what runs in it: roamspace restart lab --interrupt");
  }),
);
