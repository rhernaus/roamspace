/** What someone sees who types a command, or an agent that runs one. With stand-ins for the engine, SSH and systemd. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, beforeEach, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import { Command } from "effect/cli";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { vi } from "vitest";

import { ContainerError, type DockerState } from "../src/Containers.ts";

/** The packaged program is `node` here, and nothing may replace that. */
const release = { newest: "99.0.0", installed: [] as string[] };
vi.mock("node:sea", () => ({ isSea: () => true }));
vi.mock("../src/update.ts", async (real) => ({
  ...(await real<typeof import("../src/update.ts")>()),
  newest: async () => release.newest,
  install: async (version: string) => void release.installed.push(version),
}));
const { command, tellDocker, version, warningsOf } = await import("../src/cli.ts");

const before = { path: process.env.PATH, home: process.env.HOME, execPath: process.execPath };
let root = "";
const at = (...parts: string[]) => NodePath.join(root, ...parts);
const put = (file: string, text: string, mode = 0o600) => {
  NodeFS.mkdirSync(NodePath.dirname(at(file)), { recursive: true });
  NodeFS.writeFileSync(at(file), text, { mode });
};
/** A program that writes down what it was asked. */
const program = (name: string, script: string) => put(name, `#!/bin/bash\necho "${NodePath.basename(name)} $*" >> "${at("ran")}"\n${script}\n`, 0o755);
const ran = () => (NodeFS.existsSync(at("ran")) ? NodeFS.readFileSync(at("ran"), "utf8").trim().split("\n") : []);
const terminal = (is: boolean) => {
  for (const one of [process.stdin, process.stdout]) Object.defineProperty(one, "isTTY", { value: is, configurable: true });
};
const KEY = "tskey-auth-secret";
const LINK = "https://demo.example.ts.net/pair#token=secret";

beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cli-"));
  Object.assign(release, { newest: "99.0.0", installed: [] });
  put("home/machine.json", JSON.stringify({ name: "home", engine: ["podman"], dns: [] }));
  put("home/storage.json", JSON.stringify({ endpoint: "https://s3.example.com", bucket: "b", prefix: "p", region: "auto", accessKeyId: "id", secretAccessKey: "secret" }));
  put("home/save.key", "key");
  put("home/login.env", "");
  put("home/workspaces/demo/lease.json", JSON.stringify({
    ...{ id: "c", phase: "running", pending: [], saved: ["a".repeat(64)], kept: [], deleting: null },
    current: { claim: "one", workspace: "w", state: "s", from: null },
  }));
  program("bin/podman", `case "$*" in *workspace-join*) cat > "${at("key")}";; *"t3 pair"*) echo "${LINK}";; esac`);
  // The other machine is a folder.
  program("bin/ssh", `HOME="${at("there")}" exec sh -c "\${@: -1}"`);
  program("bin/uname", "echo Linux x86_64");
  // What `process.execPath` is in the packaged program.
  program("roamspace", `case "$*" in *--version) echo "roamspace v\${FAKE_VERSION:-99.0.0}";; join) cat > /dev/null; cat "${at("reply")}";; esac; exit "\${FAKE_CODE:-0}"`);
  process.env.PATH = `${at("bin")}:${before.path}`;
  process.env.HOME = at("user");
  process.execPath = at("roamspace");
  terminal(false);
});
afterEach(() => {
  process.env.PATH = before.path;
  process.env.HOME = before.home;
  process.execPath = before.execPath;
  for (const name of ["FAKE_CODE", "FAKE_VERSION"]) delete process.env[name];
  for (const one of [process.stdin, process.stdout]) delete (one as { isTTY?: boolean }).isTTY;
  // On btrfs, that is closed.
  if (NodeFS.existsSync(at("home/workspaces/demo/states"))) NodeFS.chmodSync(at("home/workspaces/demo/states"), 0o700);
  NodeFS.rmSync(root, { recursive: true, force: true });
});

const RECORD = {
  ...{ version: 2, workspace: "00000000-0000-4000-8000-00000000000d", epoch: 1, claim: "one", machine: "home", image: "own:1" },
  ...{ state: "active", snapshot: "a".repeat(64), savedAt: new Date().toISOString() },
};
/** Runs a command, with a bucket that has these records. Gives what it printed, also if it refused. */
const run = (args: ReadonlyArray<string>, { records = { demo: RECORD } as Record<string, object>, asked = [] as string[], platform = NodeServices.layer as Layer.Layer<any> } = {}) =>
  Effect.gen(function* () {
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const { pathname } = new URL(request.url);
        asked.push(pathname);
        const name = /\/workspaces\/(.*)\.json$/u.exec(pathname)?.[1] ?? "";
        if (request.method === "PUT") records[name] = JSON.parse(new TextDecoder().decode(request.body._tag === "Uint8Array" ? request.body.body : undefined));
        const record = records[name];
        return HttpClientResponse.fromWeb(request, new Response(JSON.stringify(record ?? {}), { status: record ? 200 : 404, headers: { etag: '"1"' } }));
      }),
    );
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
    const done = yield* Effect.result(Command.runWith(command, { version: "test" })([...args, "--home", at("home")])).pipe(
      Effect.provide(Layer.mergeAll(platform, NodeCrypto.layer, Layer.succeed(HttpClient.HttpClient, http))),
    );
    log.mockRestore();
    if (done._tag === "Failure") {
      const failure = done.failure as Error & { userMessage?: string };
      lines.push(`refused: ${failure.userMessage ?? failure.message}`);
    }
    return lines.join("\n");
  }) as Effect.Effect<string>;

it.live("the status of one workspace asks for that one only, and says until when its last save goes", () =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const shown = yield* run(["status", "demo"], { asked });
    assert.match(shown, /^demo: here \(\w+\), with .*\n {2}last save: work until \d/u);
    assert.deepStrictEqual([...new Set(asked)], ["/b/p/workspaces/demo.json"]);
    assert.include(yield* run(["status", "nobody"]), "refused: There is no workspace named nobody. See all");
    assert.include(yield* run(["status", "../demo"]), "refused: Use 1 to 40 lowercase letters");
    assert.include(yield* run(["status", "demo"], { records: {} }), "demo: its record is missing from the storage");
    assert.include(yield* run(["status", "demo"], { records: { demo: { ...RECORD, state: "deleted" } } }), "demo: deleted, but this machine still has files of it");
    // An answer that nobody can read.
    const silent = yield* run(["status", "demo"], { records: { demo: {} } });
    assert.include(silent, "the ownership record of demo is unreadable");
    assert.include(silent, "demo: the storage does not answer. Here: ");
  }),
);

it.live("an update never waits for an answer that nobody can give", () =>
  Effect.gen(function* () {
    const refusal = "refused: Not a terminal, so nothing changed. Confirm with --yes.";
    assert.include(yield* run(["update"]), `roamspace 99.0.0 is out. Here is ${version}.`);
    // Also with the newest one, and for the other machines.
    for (const newest of ["99.0.0", version])
      for (const all of [[], ["--all"]]) {
        release.newest = newest;
        assert.include(yield* run(["update", ...all]), refusal);
      }
    assert.deepStrictEqual([release.installed, ran()], [[], []]);
    release.newest = "99.0.0";
    // Someone who presses Ctrl-C.
    terminal(true);
    const gone = Layer.succeed(
      Terminal.Terminal,
      Terminal.make({
        ...{ columns: Effect.succeed(80), rows: Effect.succeed(24), readLine: Effect.fail(new Terminal.QuitError({})), display: () => Effect.void },
        size: Effect.gen(function* () {
          const queue = yield* Queue.unbounded<Terminal.Size, any>();
          yield* Queue.offer(queue, { columns: 80, rows: 24 });
          return queue;
        }),
        readInput: Effect.gen(function* () {
          const queue = yield* Queue.unbounded<Terminal.UserInput, any>();
          yield* Queue.end(queue);
          return queue;
        }),
      }),
    );
    assert.match(yield* run(["update"], { platform: Layer.mergeAll(NodeServices.layer, gone) }), /Left as is\.$/u);
    assert.deepStrictEqual([release.installed, ran()], [[], []]);
  }),
);

it.live("an update lets the new program restart what runs, here and on the others", () =>
  Effect.gen(function* () {
    put("home/machines.json", JSON.stringify({ server: { target: "server", command: '"$HOME/.local/bin/roamspace"' } }));
    NodeFS.mkdirSync(at("there/.local/bin"), { recursive: true });
    NodeFS.copyFileSync(at("roamspace"), at("there/.local/bin/roamspace"));
    const refreshes = () => ran().filter((line) => line === "roamspace refresh").length;
    assert.include(yield* run(["update", "--yes"]), "✓ This machine has 99.0.0.");
    assert.deepStrictEqual([release.installed, refreshes()], [["99.0.0"], 1]);
    assert.include(yield* run(["update", "--yes", "--all"]), "✓ server too.");
    assert.strictEqual(refreshes(), 3);
    process.env.FAKE_CODE = "1";
    assert.include(yield* run(["update", "--yes"]), "refused: This machine has 99.0.0, but the update is not finished.");
  }),
);

it.live("adding a machine says what it can do, and what it needs for the rest", () =>
  Effect.gen(function* () {
    const add = (reply: object) => {
      put("reply", JSON.stringify({ name: "server", command: "roamspace", ...reply }));
      return run(["machine", "add", "server"]);
    };
    const can = yield* add({ lacks: [] });
    assert.include(can, "✓ server can run your workspaces.");
    assert.include(can, "roamspace move <name> server");
    const lends = yield* add({ lacks: ["Podman", "A disk"] });
    assert.include(lends, "It can lend its free compute");
    assert.include(lends, "It cannot run workspaces yet. For that:\n  - Podman\n  - A disk\n");
    assert.notInclude(lends, "roamspace move");
    // Such as one that runs with --command.
    const old = yield* add({});
    assert.include(old, "does not say if it can run workspaces");
    assert.notInclude(old, "roamspace move");
  }),
);

it.live("connecting on Tailscale shows no link to whoever is not in a terminal", () =>
  Effect.gen(function* () {
    const connect = (...more: string[]) => run(["connect", "demo", "--tailscale", ...more]);
    assert.include(yield* connect(), "refused: Run this yourself, in a terminal.");
    assert.deepStrictEqual(ran(), []);
    put("auth", `${KEY}\n`);
    const shown = yield* connect("--auth-key", at("auth"));
    assert.strictEqual(shown, "✓ demo is on your tailnet. To pair T3 Code with it, run this yourself, in a terminal:\n  roamspace connect demo --tailscale");
    assert.strictEqual(NodeFS.readFileSync(at("key"), "utf8"), KEY);
    // T3 Code gets its address by that.
    assert.isTrue(ran().some((line) => line.endsWith("t3 pair --tailscale")));
    // What goes wrong can name them too.
    program("bin/podman", `echo "invalid key ${KEY}, or visit https://login.tailscale.com/a/1234" >&2; exit 1`);
    const failed = yield* connect("--auth-key", at("auth"));
    assert.include(failed, "invalid key <key>, or visit <link>");
    program("bin/podman", `case "$*" in *"t3 pair"*) echo "${LINK}" >&2; exit 1;; esac`);
    const unpaired = yield* connect("--auth-key", at("auth"));
    assert.include(unpaired, "demo joined your tailnet, but T3 Code has no address there yet");
    assert.notInclude(unpaired, "secret");
    // In a terminal, the owner gets the links.
    program("bin/podman", "");
    terminal(true);
    assert.strictEqual(yield* connect(), "");
    assert.isTrue(ran().some((line) => line.endsWith("t3 pair --tailscale")));
  }),
);

const LOG = `[12:00:00.000] INFO (#1): Getting Docker for the workspaces on this machine.
[12:00:01.000] WARN (#2): It starts without devices. The engine said:
no such device { name: 'demo' }
[12:00:02.000] INFO (#3): Workspace started
✓ demo is running here, with T3 Code 1.

Warning: Docker does not work in it, and all else does. It needs crun.
It gets no devices here.`;
/** Makes `demo` run here with a disk of its own, and gives what a command printed, or why it refused. What Docker had before 0.19.0 is in `images`. */
const roamspace = (...args: string[]) =>
  Effect.gen(function* () {
    NodeFS.rmSync(at("stopped"), { force: true });
    NodeFS.rmSync(at("ran"), { force: true });
    put("home/machines.json", JSON.stringify({ there: { target: "there", command: "roamspace" } }));
    put("home/workspaces/demo/lease.json", JSON.stringify({
      ...{ id: "c-demo", phase: "running", pending: [], saved: [RECORD.snapshot], kept: [], deleting: null },
      current: { claim: RECORD.claim, workspace: RECORD.workspace, state: "s", from: RECORD.snapshot, disk: true, docker: true },
    }));
    put("home/workspaces/demo/states/s/system/etc/hosts", "");
    put("home/workspaces/demo/states/s/state/work", "work");
    program("bin/podman", `case "$*" in
  ps*) [ -e "${at("stopped")}" ] || printf 'roamspace-c-demo\\trunning\\n' ;;
  rm*) touch "${at("stopped")}" ;;
  "volume ls"*) [ ! -d "${at("images")}" ] || echo "${at("images")}" ;;
  unshare*) shift; exec "$@" ;;
esac`);
    program("home/restic", `case "$*" in
  *" backup "*) echo '{"message_type":"summary","snapshot_id":"${"f".repeat(64)}"}' ;;
  *" snapshots "*) echo '[]' ;;
esac`);
    program("bin/ssh", `case "$*" in *" prepare "*) echo '[12:00:00.000] INFO (#1): Building the workspace image.' ;; *) cat <<'EOF'
${LOG}
EOF
;; esac`);
    const records = { demo: { ...RECORD, savedAt: "2026-12-27T12:00:00.000Z" } };
    const text = yield* run(args, { records });
    return { text, state: records.demo.state, asked: ran() };
  });

it.live("release and move leave no volumes behind without a word, and do not wait for Docker", () =>
  Effect.gen(function* () {
    NodeFS.mkdirSync(at("images/volumes/db/_data"), { recursive: true });
    for (const one of [["release", "demo"], ["move", "demo", "there"]]) {
      const { text, state, asked } = yield* roamspace(...one);
      assert.match(text, /^refused: .*would stay on this machine: db\. .*--leave-volumes/u);
      assert.strictEqual(state, "active");
      assert.isFalse(asked.some((line) => /^podman (?:run|rm|stop|build|info)|^ssh .* start demo/u.test(line)), "it goes on, and nothing starts Docker for this");
      const left = yield* roamspace(...one, "--leave-volumes");
      assert.strictEqual(left.state, "saved", left.text);
      assert.isTrue(NodeFS.existsSync(at("images/volumes/db/_data")));
    }
    NodeFS.rmSync(at("images"), { recursive: true });
    const { text, state, asked } = yield* roamspace("release", "demo");
    assert.strictEqual(state, "saved", text);
    assert.isFalse(asked.some((line) => /^podman (?:run|build|info)/u.test(line)));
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
    const file = at("home/workspaces/demo/problem.json");
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    const late = /\n {2}problem: No newer save is done yet: it takes long, or it fails\. [^\n]*/u;
    const docker = "\n  problem: Docker does not work in it. It needs crun.";
    NodeFS.writeFileSync(file, JSON.stringify({ docker: "Docker does not work in it. It needs crun." }));
    const { text } = yield* roamspace("list");
    assert.match(text, late);
    assert.include(text, docker);
    assert.notInclude((yield* roamspace("save", "demo")).text, "crun");
    NodeFS.writeFileSync(file, JSON.stringify({ detail: "No room.", docker: "Docker does not work in it. It needs crun." }));
    assert.include((yield* roamspace("list")).text, `\n  problem: No room.${docker}`);
    assert.include((yield* roamspace("save", "demo")).text, " No room.");
    NodeFS.rmSync(file);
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
