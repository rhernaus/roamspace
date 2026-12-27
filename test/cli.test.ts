/** What someone sees who types a command, or an agent that runs one. With stand-ins for the engine, SSH and systemd. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, beforeEach, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import { Command } from "effect/cli";
import { HttpClient, HttpClientResponse } from "effect/http";
import { vi } from "vitest";

/** The packaged program is `node` here, and nothing may replace that. */
const release = { newest: "99.0.0", installed: [] as string[] };
vi.mock("node:sea", () => ({ isSea: () => true }));
vi.mock("../src/update.ts", async (real) => ({
  ...(await real<typeof import("../src/update.ts")>()),
  newest: async () => release.newest,
  install: async (version: string) => void release.installed.push(version),
}));
const { command, version } = await import("../src/cli.ts");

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
  program("roamspace", `case "$*" in *--version) echo "roamspace v99.0.0";; join) cat > /dev/null; cat "${at("reply")}";; refresh) echo "$FAKE_REFRESH"; [ "$FAKE_BROKEN" != "$HOME" ] || exit 1;; esac`);
  process.env.PATH = `${at("bin")}:${before.path}`;
  process.env.HOME = at("user");
  process.execPath = at("roamspace");
  terminal(false);
});
afterEach(() => {
  process.env.PATH = before.path;
  process.env.HOME = before.home;
  process.execPath = before.execPath;
  for (const name of ["FAKE_BROKEN", "FAKE_REFRESH"]) delete process.env[name];
  for (const one of [process.stdin, process.stdout]) delete (one as { isTTY?: boolean }).isTTY;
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
        const record = records[/\/workspaces\/(.*)\.json$/u.exec(pathname)?.[1] ?? ""];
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
    // Elsewhere, and `list` shows it.
    const unknown = yield* run(["status", "other"], { records: { other: { version: 99 } } });
    assert.include(unknown, "refused: This machine cannot tell whether there is a workspace named other. ");
    assert.include(unknown, "the ownership record of other is unreadable");
    assert.include(yield* run(["status", "../demo"]), "refused: Use 1 to 40 lowercase letters");
    assert.include(yield* run(["status", "demo"], { records: {} }), "demo: its record is missing from the storage");
    assert.include(yield* run(["status", "demo"], { records: { demo: { ...RECORD, state: "deleted" } } }), "demo: deleted, but this machine still has files of it");
    // An answer that nobody can read.
    const silent = yield* run(["status", "demo"], { records: { demo: {} } });
    assert.include(silent, "the ownership record of demo is unreadable");
    assert.include(silent, "demo: the storage does not answer. Here: ");
  }),
);

it.live("a workspace with a broken file on this machine is named, and the others are still shown and checked", () =>
  Effect.gen(function* () {
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    const { exitCode } = process;
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      vi.unstubAllGlobals();
      process.exitCode = exitCode;
    }));
    // It sorts before the good one.
    const records = { demo: RECORD, broken: { ...RECORD, machine: "there" } };
    program("bin/podman", `case "$*" in *" ps "*|"ps "*) printf 'roamspace-c\\trunning\\n';; esac`);
    const lease = "home/workspaces/broken/lease.json";
    for (const damage of [() => NodeFS.symlinkSync("lease.json", at(lease)), () => put(lease, "")]) {
      NodeFS.mkdirSync(at("home/workspaces/broken"), { recursive: true });
      NodeFS.rmSync(at(lease), { force: true });
      damage();
      const shown = yield* run(["list"], { records });
      assert.match(shown, /^demo: here \(running\)/mu);
      assert.match(shown, /^broken: this machine cannot tell if it is here\. Could not use .+$/mu);
      assert.lengthOf(shown.match(/^broken/gmu)!, 1);
      NodeFS.rmSync(at("ran"), { force: true });
      process.exitCode = 0;
      const checked = yield* run(["doctor"], { records });
      assert.match(checked, /^broken\nFAIL {2}This machine cannot tell if it is here\n {6}Could not use .+$/mu);
      assert.match(checked, /^demo$/mu);
      assert.isTrue(ran().some((line) => line.includes("workspace-doctor")));
      assert.strictEqual(process.exitCode, 1);
      // Another machine can have it, and delete there what nobody counted here.
      const thinned = yield* run(["thin", "--days", "1"], { records });
      assert.match(thinned, /^ {2}broken: this machine cannot tell if it is here\. .+ It is not known how many of its saves this deletes\.$/mu);
    }
  }).pipe(Effect.scoped),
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
    // What it says is told, for each machine.
    process.env.FAKE_REFRESH = "roamspace.service is switched off here, so it stays off.";
    const said = `\n  ${process.env.FAKE_REFRESH}`;
    const told = yield* run(["update", "--yes", "--all"]);
    for (const line of ["✓ This machine has 99.0.0.", "✓ server too."]) assert.include(told, line + said);
    delete process.env.FAKE_REFRESH;
    // The version is there, and something did not restart. Here, or only there.
    process.env.FAKE_BROKEN = at("there");
    assert.include(yield* run(["update", "--yes", "--all"]), "refused: 1 of your machines are not done with the update to 99.0.0.");
    process.env.FAKE_BROKEN = at("user");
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
    // What goes wrong can name them too, also half of them at the start of what is left of a long error.
    for (const [step, says, again] of [
      ["workspace-join", "demo did not join your tailnet.", "--tailscale --auth-key <file> "],
      ["t3 pair", "demo joined your tailnet, but T3 Code has no address there yet.", "--tailscale "],
      ["tailscale set", "demo is on your tailnet, but its SSH did not change.", ""],
    ] as const) {
      program("bin/podman", `case "$*" in *"${step}"*) printf '%s %s %0390d' "${LINK}" "${KEY}" 0 >&2; exit 1;; esac`);
      for (const ssh of ["--ssh", "--no-ssh"])
        assert.strictEqual(
          yield* connect("--auth-key", at("auth"), ssh),
          `refused: ${says} To see why, run this yourself, in a terminal:\n  roamspace connect demo ${again}${ssh}`,
        );
    }
    // In a terminal, the owner gets the links.
    program("bin/podman", "");
    terminal(true);
    assert.strictEqual(yield* connect(), "");
    assert.isTrue(ran().some((line) => line.endsWith("t3 pair --tailscale")));
  }),
);

it.live("an auth key in place of its file is not shown", () =>
  Effect.gen(function* () {
    for (const is of [false, true]) {
      terminal(is);
      const shown = yield* run(["connect", "demo", "--tailscale", "--auth-key", KEY]);
      assert.include(shown, "refused: The file of --auth-key cannot be read.");
      assert.notInclude(shown, KEY);
    }
    assert.deepStrictEqual(ran(), []);
  }),
);

it.live("connecting a workspace that is on another machine says so, also without a terminal", () =>
  Effect.gen(function* () {
    put("auth", KEY);
    const shown = yield* run(["connect", "other", "--tailscale", "--auth-key", at("auth")]);
    assert.strictEqual(shown, "refused: other is not on this machine.");
  }),
);
