/** What the commands say and refuse about Docker in a workspace, with a pretend bucket, engine, restic and SSH. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { Command } from "effect/cli";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import { command, tellDocker, warningsOf } from "../src/cli.ts";
import { ContainerError, type DockerState } from "../src/Containers.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "roamspace-cli-"));
const { PATH } = process.env;
process.env.PATH = `${path.join(root, "bin")}:${PATH}`;
afterAll(() => {
  process.env.PATH = PATH;
  // On btrfs, that is closed.
  const states = path.join(root, "home/workspaces/demo/states");
  if (fs.existsSync(states)) fs.chmodSync(states, 0o700);
  fs.rmSync(root, { recursive: true, force: true });
});
const program = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${text}\n`, { mode: 0o755 });
};
// The workspace `demo` runs until someone removes it. What Docker had here before 0.19.0 is in `images`.
program(path.join(root, "bin/podman"), `echo "$*" >> ${root}/asked
case "$*" in
  ps*) [ -e ${root}/stopped ] || printf 'roamspace-c-demo\\trunning\\n' ;;
  rm*) touch ${root}/stopped ;;
  "volume ls"*) [ ! -d ${root}/images ] || echo ${root}/images ;;
  unshare*) shift; exec "$@" ;;
esac`);
program(path.join(root, "home/restic"), `case "$*" in
  *" backup "*) echo '{"message_type":"summary","snapshot_id":"${"f".repeat(64)}"}' ;;
  *" snapshots "*) echo '[]' ;;
esac`);
const LOG = `[12:00:00.000] INFO (#1): Getting Docker for the workspaces on this machine.
[12:00:01.000] WARN (#2): It starts without devices. The engine said:
no such device { name: 'demo' }
[12:00:02.000] INFO (#3): Workspace started
✓ demo is running here, with T3 Code 1.

Warning: Docker does not work in it, and all else does. It needs crun.
It gets no devices here.`;
program(path.join(root, "bin/ssh"), `echo "ssh $*" >> ${root}/asked
case "$*" in *" prepare "*) echo '[12:00:00.000] INFO (#1): Building the workspace image.' ;; *) cat <<'EOF'
${LOG}
EOF
;; esac`);

/** Makes `demo` run here again, and gives what a command printed, or why it refused. */
const roamspace = (...args: string[]) =>
  Effect.gen(function* () {
    const write = (file: string, value: unknown) => {
      fs.mkdirSync(path.dirname(path.join(root, "home", file)), { recursive: true });
      fs.writeFileSync(path.join(root, "home", file), typeof value === "string" ? value : JSON.stringify(value));
    };
    const snapshot = "1".repeat(64);
    const workspace = "00000000-0000-4000-8000-00000000000d";
    write("machine.json", { name: "here", engine: ["podman"], dns: [] });
    write("machines.json", { there: { target: "there", command: "roamspace" } });
    write("storage.json", { endpoint: "https://s3.example.com", bucket: "b", prefix: "p", region: "auto", accessKeyId: "id", secretAccessKey: "secret" });
    write("save.key", "key");
    write("workspaces/demo/lease.json", { id: "c-demo", phase: "running", current: { claim: "demo", workspace, state: "s", from: snapshot, disk: true, docker: true }, pending: [], saved: [snapshot], kept: [], deleting: null });
    write("workspaces/demo/states/s/system/etc/hosts", "");
    write("workspaces/demo/states/s/state/work", "work");
    fs.rmSync(path.join(root, "stopped"), { force: true });
    fs.writeFileSync(path.join(root, "asked"), "");
    let record = JSON.stringify({ version: 2, workspace, epoch: 1, claim: "demo", machine: "here", state: "active", image: "own:1", snapshot, savedAt: "2026-12-27T12:00:00.000Z" });
    const http = HttpClient.make((asked) =>
      Effect.sync(() => {
        if (!new URL(asked.url).pathname.endsWith("/workspaces/demo.json")) return HttpClientResponse.fromWeb(asked, new Response("", { status: 404 }));
        if (asked.method === "PUT") record = new TextDecoder().decode(asked.body._tag === "Uint8Array" ? asked.body.body : undefined);
        return HttpClientResponse.fromWeb(asked, new Response(record, { headers: { etag: `"${record.length}"` } }));
      }),
    );
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
    const done = yield* Effect.result(Command.runWith(command, { version: "test" })([...args, "--home", path.join(root, "home")])).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Layer.succeed(HttpClient.HttpClient, http))),
      Effect.ensuring(Effect.sync(() => log.mockRestore())),
    );
    const text = done._tag === "Success" ? lines.join("\n") : `error: ${(done.failure as Error).message}`;
    return { text, state: JSON.parse(record).state, asked: fs.readFileSync(path.join(root, "asked"), "utf8") };
  }).pipe((effect) => effect as Effect.Effect<{ text: string; state: string; asked: string }>);

it.live("release and move leave no volumes behind without a word, and do not wait for Docker", () =>
  Effect.gen(function* () {
    fs.mkdirSync(path.join(root, "images/volumes/db/_data"), { recursive: true });
    for (const one of [["release", "demo"], ["move", "demo", "there"]]) {
      const { text, state, asked } = yield* roamspace(...one);
      assert.match(text, /^error: .*would stay on this machine: db\. .*--leave-volumes/u);
      assert.strictEqual(state, "active");
      assert.notMatch(asked, /^(?:run|rm|stop|build|info)| start demo/mu, "it goes on, and nothing starts Docker for this");
      const left = yield* roamspace(...one, "--leave-volumes");
      assert.strictEqual(left.state, "saved", left.text);
      assert.isTrue(fs.existsSync(path.join(root, "images/volumes/db/_data")));
    }
    fs.rmSync(path.join(root, "images"), { recursive: true });
    const { text, state, asked } = yield* roamspace("release", "demo");
    assert.strictEqual(state, "saved", text);
    assert.notMatch(asked, /^(?:run|build|info)/mu);
  }),
);

it.live("move shows what the other machine warns of, and nothing else that it says", () =>
  Effect.gen(function* () {
    const { text } = yield* roamspace("move", "demo", "there");
    assert.strictEqual(
      text,
      "✓ Saved. Starting on there…\n✓ demo is running on there.\nOn there: It starts without devices. The engine said:\nOn there: no such device { name: 'demo' }\nOn there: Docker does not work in it, and all else does. It needs crun.",
    );
    assert.deepStrictEqual(warningsOf("[12:00:00.000] INFO (#1): one\nWarning: two\nthree"), ["two"]);
  }),
);

it.live("list shows a problem of Docker beside one of the saves, and save only that", () =>
  Effect.gen(function* () {
    const file = path.join(root, "home/workspaces/demo/problem.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const late = /\n {2}problem: It is saved every five minutes, but not lately\. [^\n]*/u;
    const docker = "\n  problem: Docker does not work in it. It needs crun.";
    fs.writeFileSync(file, JSON.stringify({ docker: "Docker does not work in it. It needs crun." }));
    const { text } = yield* roamspace("list");
    assert.match(text, late);
    assert.include(text, docker);
    assert.notInclude((yield* roamspace("save", "demo")).text, "crun");
    fs.writeFileSync(file, JSON.stringify({ detail: "No room.", docker: "Docker does not work in it. It needs crun." }));
    assert.include((yield* roamspace("list")).text, `\n  problem: No room.${docker}`);
    assert.include((yield* roamspace("save", "demo")).text, " No room.");
    fs.rmSync(file);
    assert.notInclude((yield* roamspace("list")).text, "Docker");
  }),
);

it.effect("a command waits five minutes for Docker at most, and only fails if someone asked for it", () =>
  Effect.gen(function* () {
    const tell = (docker: Effect.Effect<"off" | DockerState, ContainerError>, mustWork: boolean) =>
      Effect.gen(function* () {
        const before = (yield* TestConsole.logLines).length;
        const done = yield* Effect.forkChild(Effect.result(tellDocker({ docker: () => docker }, "demo", mustWork)));
        yield* TestClock.adjust("5 minutes");
        assert.isDefined(done.pollUnsafe(), "it goes on");
        const result = yield* Fiber.join(done);
        return result._tag === "Success" ? (yield* TestConsole.logLines).slice(before).join("") : `error: ${result.failure.message}`;
      });
    const broken = Effect.fail(new ContainerError({ operation: "run Docker", detail: "needs\ncrun" }));
    // Getting it takes longer than that.
    for (const slow of [Effect.never, Effect.succeed("starting" as const)]) {
      assert.match(yield* tell(slow, false), /^\nWarning: Docker in it is still starting/u);
      assert.match(yield* tell(slow, true), /^error: demo runs, but not as you asked\. Docker in it is still starting/u);
    }
    assert.match(yield* tell(broken, false), /^\nWarning: Docker does not work in it, and all else does\. .*needs crun$/u);
    assert.match(yield* tell(broken, true), /^error: demo runs, but not as you asked\. Docker does not work in it/u);
    for (const how of ["off", "ready"] as const) assert.strictEqual(yield* tell(Effect.succeed(how), false), "");
    assert.strictEqual(yield* tell(Effect.succeed("ready"), true), "");
    assert.match(yield* tell(Effect.succeed("off"), true), /^error: demo runs, but not as you asked\. Docker in it is off/u);
  }),
);
