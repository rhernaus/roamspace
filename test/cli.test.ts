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
    assert.include(yield* run(["status", "../demo"]), "refused: Use 1 to 40 lowercase letters");
    assert.include(yield* run(["status", "demo"], { records: {} }), "demo: its record is missing from the storage");
    assert.include(yield* run(["status", "demo"], { records: { demo: { ...RECORD, state: "deleted" } } }), "demo: deleted, but this machine still has files of it");
    // An answer that nobody can read.
    const silent = yield* run(["status", "demo"], { records: { demo: {} } });
    assert.include(silent, "the ownership record of demo is unreadable");
    assert.include(silent, "demo: the storage does not answer. Here: ");
  }),
);
