/** The service itself, as `roamspace run` starts it, with a pretend bucket, engine and restic. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import packageJson from "../package.json" with { type: "json" };
import * as WorkspaceMachine from "../src/Machine.ts";
import { type AllSaid, SAYS } from "../src/machines.ts";
import { SERVER_VERSION } from "../src/ownStorage.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import { codeOfImage } from "../src/Records.ts";
import { RESTIC_VERSION } from "../src/Saves.ts";
import { passing } from "./clock.ts";
import { unseal } from "../src/secrets.ts";
import { bytesOf, inFolder, textIn } from "./storage.ts";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const HOUR = 3_600_000;
const id = (name: string, i: number) => `${name === "demo" ? "d" : "e"}${String(i).padStart(63, "0")}`;

const pass = passing("5 seconds");
/** Goes on until it is so, on a busy machine too. */
const until = Effect.fnUntraced(function* (isSo: () => boolean) {
  for (const end = performance.now() + 300_000; !isSo(); ) {
    assert.isBelow(performance.now(), end, `it never came to this: ${isSo}`);
    yield* pass;
  }
});

/** On btrfs, the service closes the folder with the disks. */
const clean = (home: string) => {
  for (const name of NodeFS.readdirSync(NodePath.join(home, "workspaces"))) NodeFS.chmodSync(NodePath.join(home, "workspaces", name, "states"), 0o700);
  NodeFS.rmSync(home, { recursive: true, force: true });
};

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
      write(`restic-${RESTIC_VERSION}`, "");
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
        put(`workspaces/${name}`, { version: 1, workspace, epoch: 1, claim: name, machine: "here", state, image: "own:1", imageCode: codeOfImage("key", { workspace, image: "own:1" }), snapshot, savedAt: new Date(NOW - 24 * HOUR).toISOString() });
      }
      const http = HttpClient.make((asked) =>
        Effect.sync(() => {
          const { pathname, searchParams } = new URL(asked.url);
          const prefix = searchParams.get("prefix");
          if (prefix !== null)
            return HttpClientResponse.fromWeb(asked, new Response([...bucket.keys()].flatMap((one) => (`p/${one}`.startsWith(prefix) ? [`<Contents><Key>p/${one}.json</Key><Size>1</Size></Contents>`] : [])).join("")));
          const key = /\/b\/p\/(.*)\.json$/u.exec(pathname)?.[1];
          const found = key === undefined ? undefined : bucket.get(key);
          if (asked.method === "PUT") {
            const text = new TextDecoder().decode(asked.body._tag === "Uint8Array" ? asked.body.body : undefined);
            put(key!, text);
            if (key === "machines") said.push(JSON.parse(text));
          } else if (found === undefined) return HttpClientResponse.fromWeb(asked, new Response("", { status: 404 }));
          return HttpClientResponse.fromWeb(asked, new Response(asked.method === "PUT" ? "" : found!.text, { headers: { etag: `"${bucket.get(key!)!.etag}"` } }));
        }),
      );
      /** All that this machine told the others. */
      const said: AllSaid[] = [];
      const problems = () => said.at(-1)?.here?.problems.filter(({ about }) => about === "demo").map(({ what }) => what);
      const commands: string[] = [];
      let isLocked = true;
      let made = 0;
      const noted: string[] = [];
      /** What restic does now. A save fails during a prune, and two at once use the same folder. */
      const busy = new Set<string>();
      let overlaps = "";
      const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
        Effect.suspend(() => {
          const what = ["backup", "prune"].find((one) => input.args.includes(one));
          if (what === undefined || !input.command.endsWith(`/restic-${RESTIC_VERSION}`)) return answerTo(input);
          // Each workspace has saves of its own.
          const where = input.env!.RESTIC_REPOSITORY!;
          if (busy.has(where)) overlaps = `${what} in ${where}`;
          busy.add(where);
          // A prune takes longer than the time between two saves, by the same clock.
          return Effect.sleep(what === "prune" ? "12 minutes" : "1 second").pipe(
            Effect.andThen(answerTo(input)),
            Effect.ensuring(Effect.sync(() => busy.delete(where))),
          );
        });
      const answerTo: typeof run = ({ command, args, env }) =>
        Effect.sync(() => {
          const answer = (stdout: string, code = 0, stderr = "") => ({ code, stdout, stderr });
          if (!command.endsWith(`/restic-${RESTIC_VERSION}`)) {
            commands.push([command, ...args].join(" "));
            // The newest first, as engines do. One is of its owner.
            if (args[0] === "images") return answer(["roamspace:9-3333333333", "roamspace:9-2222222222", "roamspace:9-1111111111", "roamspace:mine"].map((name) => `localhost/${name}`).join("\n"));
            if (args.includes("ps")) return answer(args.includes("label=roamspace=c-demo") ? "roamspace-c-demo\trunning\n" : "");
            if (command === "du") return answer("4\t");
            return answer("");
          }
          const workspace = env!.RESTIC_REPOSITORY!.split("/saves-")[1]!;
          const plain = args[0] === "--retry-lock" ? args.slice(2) : args;
          const mine = saves.get(workspace) ?? [];
          if (plain[0] === "snapshots") return answer(JSON.stringify(mine));
          if (plain[0] === "prune" && isLocked) return answer("", 1, "Fatal: no room");
          if (plain[0] === "forget") saves.set(workspace, mine.filter((one) => !plain.includes(one.id)));
          if (plain[0] === "backup") {
            const time = new Date(`${plain[plain.indexOf("--time") + 1]!.replace(" ", "T")}Z`).toISOString();
            const one = { id: `f${String((made += 1)).padStart(63, "0")}`, time, tags: [workspace] };
            if (plain.some((arg) => arg.includes("note:before%20the%20upgrade"))) noted.push(one.id);
            mine.push(one);
            return answer(JSON.stringify({ message_type: "summary", snapshot_id: one.id }));
          }
          return answer("");
        });
      const ports = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(HttpClient.HttpClient, http),
        Layer.succeed(ProcessRunner.ProcessRunner, { run, show: () => Effect.succeed(0) }),
      );
      yield* Effect.gen(function* () {
        const machine = yield* WorkspaceMachine.WorkspaceMachine;
        yield* Effect.forkScoped(machine.run);
        const old = () => Object.values(workspaceOf).map((one) => saves.get(one)!.filter(({ id }) => !id.startsWith("f")).length);
        // Without a choice, nothing goes.
        yield* until(() => made > 2);
        assert.deepStrictEqual(old(), [10, 10]);
        // The version before stays, for who goes back to it.
        yield* until(() => commands.some((one) => one.startsWith("docker rmi")));
        // It looks every hour, and the engine of this test never deletes one.
        assert.deepStrictEqual([...new Set(commands.filter((one) => one.startsWith("docker rmi")))], ["docker rmi localhost/roamspace:9-1111111111"]);
        assert.include(NodeFS.readFileSync(NodePath.join(home, ".config/systemd/user/roamspace.slice"), "utf8"), "MemoryMax=90%");
        assert.include(commands, "systemctl --user daemon-reload");

        yield* (yield* machine.policy).write({ days: 3, daily: 0, monthly: 0 });
        // Only those of the last three days stay, and the one before.
        yield* until(() => old().every((count) => count <= 3));
        assert.deepStrictEqual(old(), [3, 3]);
        // What failed is told, and the workspace itself hears it too, for `workspace-doctor`.
        const heard = () => NodeFS.readFileSync(NodePath.join(home, "asks/demo/out/save"), "utf8");
        const problem = () => (NodeFS.existsSync(problemFile) ? NodeFS.readFileSync(problemFile, "utf8") : "");
        const problemFile = NodePath.join(home, "workspaces/demo/problem.json");
        yield* until(() => problem().includes("Deleting old saves did not finish") && /^\d{10}\nDeleting old saves did not finish.*\n$/u.test(heard()));
        assert.include((yield* machine.problem("demo")).saves, "Deleting old saves did not finish");
        // The other machines hear that too, and never why: this is not encrypted.
        yield* until(() => problems()?.join() === SAYS.saves);
        assert.notInclude(bucket.get("machines")!.text, "did not finish");
        isLocked = false;
        yield* until(() => problem() === "" && /^\d{10}\n\n$/u.test(heard()));
        assert.deepStrictEqual(yield* machine.problem("demo"), {});
        // All that tell when it was saved say the same: the workspace, its record, the save itself, and whoever waited for it.
        const asked = yield* machine.saveNow("demo");
        let answer: Effect.Success<typeof asked.hear>;
        while ((answer = yield* asked.hear) === undefined) yield* pass;
        const kept = saves.get(workspaceOf.demo)!.find(({ id }) => id === answer!.save)!;
        assert.strictEqual(new Date(answer.until).toISOString(), kept.time);
        yield* until(() => {
          const { savedAt } = JSON.parse(bucket.get("workspaces/demo")!.text);
          return savedAt === saves.get(workspaceOf.demo)!.at(-1)!.time && heard() === `${Math.floor(Date.parse(savedAt) / 1000)}\n\n`;
        });
        yield* until(() => problems()?.length === 0);
        // The user asks in the chat if all is well. Another machine is off, and nobody but its lending is missing.
        NodeFS.mkdirSync(NodePath.join(home, "asks/demo/in"), { recursive: true });
        put("workspaces/lab", { ...JSON.parse(bucket.get("workspaces/demo")!.text), machine: "office-pc" });
        put("machines", { ...JSON.parse(bucket.get("machines")!.text), "office-pc": { at: (yield* Clock.currentTimeMillis) - 3 * HOUR, version: packageJson.version, problems: [], waits: [] } });
        NodeFS.writeFileSync(NodePath.join(home, "asks/demo/in/00000000-0000-4000-8000-000000000002.json"), JSON.stringify({ at: yield* Clock.currentTimeMillis, ask: "overview" }));
        const seen = NodePath.join(home, "asks/demo/out/00000000-0000-4000-8000-000000000002.json");
        yield* until(() => NodeFS.existsSync(seen) && JSON.parse(NodeFS.readFileSync(seen, "utf8")).state === "done");
        const { text } = JSON.parse(NodeFS.readFileSync(seen, "utf8"));
        assert.match(
          text,
          /^demo: on here, with the image own:1\n {2}last save: work until \d.*\nrest: saved, not running, with the image own:1\n {2}last save: .*\n(?: {2}.*\n)*lab: on office-pc, .*\n {2}last save: .*\nNothing was heard of office-pc for 3 hours\. Is it on\?\n✗ Not all is well\. Look above at: (?:rest, )?office-pc\.$/u,
        );
        for (const secret of [home, "s3.example.com"]) assert.notInclude(text, secret);
        // An agent asks for one with a note.
        const question = "00000000-0000-4000-8000-000000000001";
        NodeFS.writeFileSync(NodePath.join(home, `asks/demo/in/${question}.json`), JSON.stringify({ at: yield* Clock.currentTimeMillis, ask: "save", note: "before the upgrade" }));
        const reply = NodePath.join(home, `asks/demo/out/${question}.json`);
        yield* until(() => NodeFS.existsSync(reply) && JSON.parse(NodeFS.readFileSync(reply, "utf8")).state === "done");
        assert.strictEqual(JSON.parse(NodeFS.readFileSync(reply, "utf8")).saved.note, "before the upgrade");
        assert.lengthOf(noted, 1);
        // And it is still saved after that.
        const count = made;
        yield* until(() => made > count);
        assert.strictEqual(overlaps, "");
        // Without a change, it says every ten minutes that it is still there.
        const same = said.map(({ here }) => here!).flatMap((one, i, all) => (i > 0 && JSON.stringify({ ...one, at: 0 }) === JSON.stringify({ ...all[i - 1]!, at: 0 }) ? [one.at - all[i - 1]!.at] : []));
        assert.isAbove(same.length, 0);
        for (const ms of same) assert.isTrue(ms >= 10 * 60_000 && ms <= 12 * 60_000, `${ms}`);
      }).pipe(Effect.scoped, Effect.provide(WorkspaceMachine.layer({ home }).pipe(Layer.provideMerge(ports))));
      clean(home);
    }).pipe(Effect.scoped),
);

it.effect(
  "a machine that misses something for Docker runs and saves the workspace anyway, and tells its owner and the agents",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "roamspace-service-"));
      const write = (file: string, value: unknown) => {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(home, file)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(home, file), typeof value === "string" ? value : JSON.stringify(value));
      };
      write("machine.json", { name: "here", engine: ["podman"], dns: [] });
      write("storage.json", { endpoint: "https://s3.example.com", bucket: "b", prefix: "p", region: "auto", accessKeyId: "id", secretAccessKey: "secret" });
      write("save.key", "key");
      write(`restic-${RESTIC_VERSION}`, "");
      NodeFS.mkdirSync(NodePath.join(home, "asks/demo/out"), { recursive: true });
      const [workspace, snapshot] = ["00000000-0000-4000-8000-00000000000d", id("demo", 9)];
      const claim = { claim: "demo", workspace, state: "s", from: snapshot, disk: true, docker: true };
      write("workspaces/demo/lease.json", { id: "c-demo", phase: "running", current: claim, pending: [], saved: [snapshot], kept: [], deleting: null });
      write("workspaces/demo/states/s/system/etc/hosts", "");
      write("workspaces/demo/states/s/state/work", "work");
      let record = JSON.stringify({ version: 2, workspace, epoch: 1, claim: "demo", machine: "here", state: "active", image: "own:1", imageCode: codeOfImage("key", { workspace, image: "own:1" }), snapshot, savedAt: new Date(NOW).toISOString() });
      const http = HttpClient.make((asked) =>
        Effect.sync(() => {
          if (!new URL(asked.url).pathname.endsWith("/workspaces/demo.json")) return HttpClientResponse.fromWeb(asked, new Response("", { status: 404 }));
          if (asked.method === "PUT") record = new TextDecoder().decode(asked.body._tag === "Uint8Array" ? asked.body.body : undefined);
          return HttpClientResponse.fromWeb(asked, new Response(record, { headers: { etag: `"${record.length}"` } }));
        }),
      );
      let made = 0;
      let isGone = false;
      const asked: string[] = [];
      const run: ProcessRunner.ProcessRunner["Service"]["run"] = ({ args }) =>
        Effect.sync(() => {
          const line = args.filter((one) => !one.startsWith("--events-backend=")).join(" ");
          asked.push(line);
          const answer = (stdout: string) => ({ code: 0, stdout, stderr: "" });
          if (line.startsWith("rm")) isGone = true;
          if (line.startsWith("ps")) return answer(isGone ? "" : "roamspace-c-demo\trunning\n");
          if (line.startsWith("info")) return answer("runc");
          if (line.includes(" snapshots ")) return answer(JSON.stringify([{ id: snapshot, time: new Date(NOW).toISOString(), tags: [workspace, "disk"] }]));
          if (line.includes(" backup ")) return answer(JSON.stringify({ message_type: "summary", snapshot_id: `f${String((made += 1)).padStart(63, "0")}` }));
          return answer("");
        });
      const ports = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Layer.succeed(HttpClient.HttpClient, http), Layer.succeed(ProcessRunner.ProcessRunner, { run, show: () => Effect.succeed(0) }));
      yield* Effect.gen(function* () {
        const machine = yield* WorkspaceMachine.WorkspaceMachine;
        yield* Effect.forkScoped(machine.run);
        const read = (file: string) => {
          try {
            return NodeFS.readFileSync(NodePath.join(home, file), "utf8");
          } catch {
            return "";
          }
        };
        // It is saved meanwhile.
        yield* until(() => made > 1 && read("workspaces/demo/problem.json").includes("sudo apt-get install crun") && read("asks/demo/out/save") !== "");
        // Its saves are well, and both `roamspace list` and `workspace-doctor` tell that apart.
        const known = yield* machine.problem("demo");
        assert.isUndefined(known.saves);
        assert.match(known.docker!, /^Docker does not work in it\. .*sudo apt-get install crun/u);
        assert.match(read("asks/demo/out/save"), /^\d{10}\n\n$/u);
        assert.match(NodeFS.readFileSync(NodePath.join(home, "asks/demo/out/docker"), "utf8"), /^Docker does not work in this workspace\. .*sudo apt-get install crun.*\n$/u);
        assert.isFalse(asked.some((line) => /^(?:build|run|stop|rm) /u.test(line)), "nothing is tried in vain, and the workspace goes on");
        // A save that is under way would make its folders again.
        yield* until(() => JSON.parse(read("workspaces/demo/lease.json")).saved.join() === `f${String(made).padStart(63, "0")}`);
        // Once it runs elsewhere, this machine has no problem with it.
        record = JSON.stringify({ ...JSON.parse(record), state: "saved" });
        yield* until(() => read("workspaces/demo/problem.json") === "");
        assert.deepStrictEqual(yield* machine.problem("demo"), {});
      }).pipe(Effect.scoped, Effect.provide(WorkspaceMachine.layer({ home }).pipe(Layer.provideMerge(ports))));
      clean(home);
    }),
);

it.effect(
  "the service makes the copy from 0.32.0 each night, tries again after a failure, and never without its disk",
  () =>
    Effect.gen(function* () {
      // Just before 3:00, by the clock of this machine.
      const start = new Date(NOW).setHours(2, 50, 0, 0);
      yield* TestClock.setTime(start);
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "roamspace-service-"));
      const [home, folder] = [NodePath.join(root, "home"), NodePath.join(root, "disk/roamspace")];
      const write = (file: string, value: unknown) => {
        NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
        NodeFS.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
      };
      const at = (file: string) => NodePath.join(home, file);
      write(at("machine.json"), { name: "here", engine: ["podman"], dns: [] });
      write(at("storage.json"), { endpoint: "https://s3.example.com", bucket: "b", prefix: "p", region: "auto", accessKeyId: "id", secretAccessKey: "secret" });
      write(at("save.key"), "key");
      write(at(`restic-${RESTIC_VERSION}`), "");
      NodeFS.mkdirSync(at("workspaces"));
      // A workspace that runs here hears how the copy is.
      write(at("workspaces/demo/lease.json"), { id: "c", phase: "running", current: { claim: "one", workspace: "w", state: "s", from: null }, pending: [], saved: [], kept: [], deleting: null });
      NodeFS.mkdirSync(at("asks/demo/out"), { recursive: true });
      const heard = () => (NodeFS.existsSync(at("asks/demo/out/copy")) ? NodeFS.readFileSync(at("asks/demo/out/copy"), "utf8") : undefined);
      const state = { place: folder, nightly: true, until: start - HOUR, problem: null };
      write(at("copy.json"), { to: { folder }, state });
      const keys = { bucket: "roamspace-0123456789abcdef", port: 7171, accessKeyId: "roamspace", secretAccessKey: "ab" };
      const objects = inFolder(NodePath.join(root, "bucket"));
      objects.set("p/keep.json", bytesOf("one"));
      /** The server of the copy, while that runs. */
      let served = "";
      const http = HttpClient.make((asked) => {
        if (served === "" && new URL(asked.url).hostname === "127.0.0.1")
          return Effect.fail(new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request: asked }) }));
        return Effect.sync(() => {
          const { hostname, pathname, searchParams } = new URL(asked.url);
          const reply = (status: number, body: ConstructorParameters<typeof Response>[0] = "") => HttpClientResponse.fromWeb(asked, new Response(body, { status, headers: { etag: '"1"' } }));
          const store = hostname === "127.0.0.1" ? inFolder(NodePath.join(served, keys.bucket)) : objects;
          const key = pathname.split("/").slice(2).join("/");
          if (searchParams.has("list-type")) {
            const prefix = searchParams.get("prefix")!;
            const all = [...store.keys()].filter((one) => one.startsWith(prefix) && !one.includes("/", prefix.length));
            return reply(200, all.map((one) => `<Contents><Key>${one}</Key><Size>${store.get(one)!.length}</Size></Contents>`).join(""));
          }
          if (asked.method === "PUT") store.set(key, asked.body._tag === "Uint8Array" ? asked.body.body : new Uint8Array());
          if (asked.method === "DELETE") return store.delete(key), reply(204, null);
          const found = store.get(key);
          return found === undefined ? reply(404) : reply(200, new Uint8Array(found));
        });
      });
      const run: ProcessRunner.ProcessRunner["Service"]["run"] = ({ command, args }) =>
        command.includes("versitygw")
          ? Effect.andThen(Effect.sync(() => void (served = args.at(-1)!)), Effect.never).pipe(Effect.onInterrupt(() => Effect.sync(() => void (served = ""))))
          : Effect.succeed({ code: 0, stdout: "", stderr: "" });
      write(at(`versitygw-${SERVER_VERSION}`), "");
      const ports = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Layer.succeed(HttpClient.HttpClient, http), Layer.succeed(ProcessRunner.ProcessRunner, { run, show: () => Effect.succeed(0) }));
      yield* Effect.gen(function* () {
        const machine = yield* WorkspaceMachine.WorkspaceMachine;
        yield* Effect.forkScoped(machine.run);
        const known = () => JSON.parse(NodeFS.readFileSync(at("copies/copy-here.json"), "utf8")).state as { until: number; problem: string | null };
        const now = Clock.currentTimeMillis;
        // The disk is away at night. That is told, and nothing is written in its place.
        yield* until(() => NodeFS.existsSync(at("copies/copy-here.json")) && known().problem !== null);
        assert.isFalse(NodeFS.existsSync(at("copy.json")));
        const tried = yield* now;
        assert.isAtLeast(tried, start + 10 * 60_000, "not before 3:00");
        assert.include(known().problem ?? "", `${folder} is not there. Is its disk connected?`);
        yield* until(() => (unseal("key", textIn(objects, "p/settings/copies.json") ?? "", "settings copies") ?? "").includes("is not there"));
        assert.isFalse(NodeFS.existsSync(folder));
        yield* until(() => heard()?.startsWith(`Copy copy-here: less than a day old. here: ${folder} is not there.`) === true);
        // It is back, and the next hour has the copy.
        write(NodePath.join(folder, "keys.json"), keys);
        yield* TestClock.adjust("50 minutes");
        assert.strictEqual(known().until, start - HOUR);
        yield* until(() => known().until > start);
        assert.isAtLeast((yield* now) - tried, HOUR);
        assert.isNull(known().problem);
        yield* until(() => heard() === "\n");
        const target = inFolder(NodePath.join(folder, "data", keys.bucket));
        assert.strictEqual(textIn(target, "home/keep.json"), "one");
        // Once each night.
        const first = known().until;
        objects.set("p/keep.json", bytesOf("two"));
        yield* TestClock.adjust(start + 24 * HOUR - (yield* now));
        assert.strictEqual(known().until, first);
        yield* until(() => known().until > first);
        assert.isAtLeast(known().until, start + 24 * HOUR + 10 * 60_000, "not before 3:00");
        assert.strictEqual(textIn(target, "home/keep.json"), "two");
        assert.strictEqual(served, "", "its server only runs meanwhile");
      }).pipe(Effect.scoped, Effect.provide(WorkspaceMachine.layer({ home }).pipe(Layer.provideMerge(ports))));
      NodeFS.rmSync(root, { recursive: true, force: true });
    }),
);
