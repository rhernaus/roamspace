/** The service itself, as `roamspace run` starts it, with a pretend bucket, engine and restic. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as WorkspaceMachine from "../src/Machine.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const HOUR = 3_600_000;
const id = (name: string, i: number) => `${name === "demo" ? "d" : "e"}${String(i).padStart(63, "0")}`;

it.effect(
  "the service deletes the old saves that the owner does not want, of what runs here and of what rests here",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "roamspace-service-"));
      // `saveNow` writes the unit of the service there.
      const { HOME } = process.env;
      process.env.HOME = home;
      yield* Effect.addFinalizer(() => Effect.sync(() => void (process.env.HOME = HOME)));
      const write = (file: string, value: unknown) => {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(home, file)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(home, file), typeof value === "string" ? value : JSON.stringify(value));
      };
      write("machine.json", { name: "here", engine: ["docker"], dns: [] });
      write("storage.json", { endpoint: "https://s3.example.com", bucket: "b", prefix: "p", region: "auto", accessKeyId: "id", secretAccessKey: "secret" });
      write("save.key", "key");
      write("restic", "");
      NodeFS.mkdirSync(NodePath.join(home, "asks/demo/out"), { recursive: true });
      const bucket = new Map<string, { text: string; etag: number }>();
      const put = (key: string, value: unknown) =>
        bucket.set(key, { text: typeof value === "string" ? value : JSON.stringify(value), etag: (bucket.get(key)?.etag ?? 0) + 1 });
      /** The saves of each workspace: the oldest is ten days old, and then one for each day. */
      const saves = new Map<string, Array<{ id: string; time: string; tags: string[] }>>();
      const workspaceOf = { demo: "00000000-0000-4000-8000-00000000000d", rest: "00000000-0000-4000-8000-00000000000e" };
      for (const [name, state] of [["demo", "active"], ["rest", "saved"]] as const) {
        const workspace = workspaceOf[name];
        saves.set(workspace, Array.from({ length: 10 }, (_, i) => ({ id: id(name, i), time: new Date(NOW - (10 - i) * 24 * HOUR).toISOString(), tags: [workspace] })));
        const snapshot = id(name, 9);
        const claim = { claim: name, workspace, state: "s", from: snapshot };
        write(`workspaces/${name}/lease.json`, { id: `c-${name}`, phase: state === "active" ? "running" : "released", current: claim, pending: [], saved: [snapshot], kept: [], deleting: null });
        write(`workspaces/${name}/states/s/work`, "work");
        put(`workspaces/${name}`, { version: 1, workspace, epoch: 1, claim: name, machine: "here", state, image: "own:1", snapshot, savedAt: new Date(NOW - 24 * HOUR).toISOString() });
      }
      const http = HttpClient.make((asked) =>
        Effect.sync(() => {
          const key = /\/b\/p\/(.*)\.json$/u.exec(new URL(asked.url).pathname)?.[1];
          const found = key === undefined ? undefined : bucket.get(key);
          if (asked.method === "PUT") put(key!, new TextDecoder().decode(asked.body._tag === "Uint8Array" ? asked.body.body : undefined));
          else if (found === undefined) return HttpClientResponse.fromWeb(asked, new Response("", { status: 404 }));
          return HttpClientResponse.fromWeb(asked, new Response(asked.method === "PUT" ? "" : found!.text, { headers: { etag: `"${bucket.get(key!)!.etag}"` } }));
        }),
      );
      let isLocked = true;
      let isBroken = false;
      let isGone = false;
      let made = 0;
      /** What restic does now. A save fails during a prune, and two at once use the same folder. */
      const busy = new Set<string>();
      let overlaps = "";
      const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
        Effect.suspend(() => {
          const what = ["backup", "prune"].find((one) => input.args.includes(one));
          if (what === undefined || !input.command.endsWith("/restic")) return answerTo(input);
          // Each workspace has saves of its own.
          const where = input.env!.RESTIC_REPOSITORY!;
          if (busy.has(where)) overlaps = `${what} in ${where}`;
          busy.add(where);
          // A prune takes longer than the time between two saves.
          return Effect.promise(() => new Promise((resolve) => setTimeout(resolve, what === "prune" ? 800 : 15))).pipe(
            Effect.andThen(answerTo(input)),
            Effect.ensuring(Effect.sync(() => busy.delete(where))),
          );
        });
      const answerTo: typeof run = ({ command, args, env }) =>
        Effect.sync(() => {
          const answer = (stdout: string, code = 0, stderr = "") => ({ code, stdout, stderr });
          if (!command.endsWith("/restic")) {
            if (args.includes("rm") && args.some((one) => one.endsWith("c-demo"))) isGone = true;
            if (args.includes("ps")) return answer(!isGone && args.includes("label=roamspace=c-demo") ? "roamspace-c-demo\trunning\n" : "");
            if (command === "du") return answer("4\t");
            return answer("");
          }
          const workspace = env!.RESTIC_REPOSITORY!.split("/saves-")[1]!;
          const plain = args[0] === "--retry-lock" ? args.slice(2) : args;
          const mine = saves.get(workspace) ?? [];
          if (plain[0] === "snapshots") return answer(JSON.stringify(mine));
          if (plain[0] === "prune" && isLocked) return answer("", 1, "Fatal: no room");
          if (plain[0] === "forget") saves.set(workspace, mine.filter((one) => !plain.includes(one.id)));
          if (plain[0] === "backup" && isBroken) return answer("", 1, "Fatal: no bucket");
          if (plain[0] === "backup") {
            const time = new Date(`${plain[plain.indexOf("--time") + 1]!.replace(" ", "T")}Z`).toISOString();
            const one = { id: `f${String((made += 1)).padStart(63, "0")}`, time, tags: [workspace] };
            mine.push(one);
            return answer(JSON.stringify({ message_type: "summary", snapshot_id: one.id }));
          }
          return answer("");
        });
      /** The service looked at a workspace that it had marked as taken over. So the step that marked it is done. */
      let isSeen = false;
      /** What happens just before the problem of a workspace is removed, which is after a save. */
      let beforeAllIsWell: Effect.Effect<void> = Effect.void;
      const files = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (real) => ({
          ...real,
          readFileString: (file, encoding) =>
            Effect.tap(real.readFileString(file, encoding), (text) =>
              Effect.sync(() => {
                if (file.endsWith("/demo/lease.json") && text.includes("fenced")) isSeen = true;
              }),
            ),
          remove: (file, options) =>
            Effect.andThen(Effect.suspend(() => (file.endsWith("/demo/problem.json") ? beforeAllIsWell : Effect.void)), real.remove(file, options)),
        }) satisfies FileSystem.FileSystem),
      ).pipe(Layer.provide(NodeServices.layer));
      const ports = Layer.mergeAll(
        NodeServices.layer,
        files,
        NodeCrypto.layer,
        Layer.succeed(HttpClient.HttpClient, http),
        Layer.succeed(ProcessRunner.ProcessRunner, { run, show: () => Effect.succeed(0) }),
      );
      yield* Effect.gen(function* () {
        const machine = yield* WorkspaceMachine.WorkspaceMachine;
        yield* Effect.forkScoped(machine.run);
        /** Files and locks take real time, and all else goes by the clock of the test. */
        const pass = Effect.fnUntraced(function* (minutes: number, isDone = () => false) {
          for (let step = 0; step < minutes * 12 && !isDone(); step += 1) {
            yield* TestClock.adjust("5 seconds");
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
          }
        });
        const old = () => Object.values(workspaceOf).map((one) => saves.get(one)!.filter(({ id }) => !id.startsWith("f")).length);
        // Without a choice, nothing goes.
        yield* pass(20);
        assert.deepStrictEqual(old(), [10, 10]);
        assert.isAbove(made, 0, `the one that runs is saved meanwhile: ${yield* machine.problem("demo")}`);

        yield* (yield* machine.policy).write({ days: 3, daily: 0, monthly: 0 });
        yield* pass(60, () => old().every((count) => count === 3));
        // Only those of the last three days stay, and the one before. What failed is told.
        assert.deepStrictEqual(old(), [3, 3]);
        yield* pass(20);
        assert.include(yield* machine.problem("demo"), "Deleting old saves did not finish");
        // The workspace itself hears it too, for `workspace-doctor`.
        const heard = () => NodeFS.readFileSync(NodePath.join(home, "asks/demo/out/save"), "utf8");
        assert.match(heard(), /^\d{10}\nDeleting old saves did not finish.*\n$/u);
        isLocked = false;
        yield* pass(100);
        assert.isUndefined(yield* machine.problem("demo"));
        assert.match(heard(), /^\d{10}\n\n$/u);
        // All that tell when it was saved say the same: the workspace, its record, the save itself, and whoever waited for it.
        const asked = yield* machine.saveNow("demo");
        let answer: Effect.Success<typeof asked.hear>;
        for (let step = 0; step < 60 && answer === undefined; step += 1) {
          yield* pass(1);
          answer = yield* asked.hear;
        }
        const told = () => Number(heard().split("\n")[0]);
        yield* pass(1);
        const { savedAt } = JSON.parse(bucket.get("workspaces/demo")!.text);
        const last = saves.get(workspaceOf.demo)!.at(-1)!;
        assert.deepStrictEqual([told(), last.time], [Math.floor(Date.parse(savedAt) / 1000), savedAt]);
        const { until, save } = answer!;
        assert.strictEqual(new Date(until).toISOString(), saves.get(workspaceOf.demo)!.find(({ id }) => id === save)!.time);
        const count = made;
        yield* pass(15);
        assert.isAbove(made, count, "and it is still saved after that");
        assert.strictEqual(overlaps, "");

        // Another machine takes over while the service still notes that this save went well. Whoever asked for it hears of that save.
        isBroken = true;
        yield* pass(60, () => NodeFS.existsSync(NodePath.join(home, "workspaces/demo/problem.json")));
        assert.include(yield* machine.problem("demo"), "no bucket");
        beforeAllIsWell = Effect.promise(async () => {
          put("workspaces/demo", { ...JSON.parse(bucket.get("workspaces/demo")!.text), claim: "other", machine: "there" });
          for (let i = 0; i < 10_000 && !isSeen; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
        });
        const late = yield* machine.saveNow("demo");
        isBroken = false;
        answer = undefined;
        for (let step = 0; step < 60 && answer === undefined; step += 1) {
          yield* pass(1);
          answer = yield* late.hear;
        }
        assert.isTrue(isSeen);
        const one = saves.get(workspaceOf.demo)!.at(-1)!;
        assert.deepStrictEqual(answer, { until: Date.parse(one.time), problem: null, save: one.id });
      }).pipe(Effect.scoped, Effect.provide(WorkspaceMachine.layer({ home }).pipe(Layer.provideMerge(ports))));
      NodeFS.rmSync(home, { recursive: true, force: true });
    }).pipe(Effect.scoped),
  60_000,
);
