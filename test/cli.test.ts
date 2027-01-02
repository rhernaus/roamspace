/** What someone sees who types a command, or an agent that runs one. With stand-ins for the engine, SSH and systemd. */
import { createHash } from "node:crypto";
import nodeFs, * as NodeFS from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, beforeEach, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
/** Takes the place of all that runs workspaces, for a test that is not about that. */
const stand = { host: undefined as object | undefined };
vi.mock("../src/Host.ts", async (real) => {
  const actual = await real<typeof import("../src/Host.ts")>();
  const layer: typeof actual.layer = (options) =>
    stand.host === undefined ? actual.layer(options) : Layer.succeed(actual.WorkspaceHost, stand.host as never);
  return { ...actual, layer };
});
const { command, version } = await import("../src/cli.ts");
const { SAYS } = await import("../src/machines.ts");
const { SERVER_VERSION } = await import("../src/ownStorage.ts");
const { CLOUDS } = await import("../src/providers.ts");
const { codeOfImage } = await import("../src/Records.ts");
const { makeSaveNow } = await import("../src/saveNow.ts");
const { RESTIC_VERSION } = await import("../src/Saves.ts");
const { seal, unseal } = await import("../src/secrets.ts");

const before = { path: process.env.PATH, home: process.env.HOME, execPath: process.execPath, argv: process.argv };
let root = "";
const at = (...parts: string[]) => NodePath.join(root, ...parts);
const put = (file: string, text: string, mode = 0o600) => {
  NodeFS.mkdirSync(NodePath.dirname(at(file)), { recursive: true });
  NodeFS.writeFileSync(at(file), text, { mode });
};
/** A program that writes down what it was asked. */
const program = (name: string, script: string) => put(name, `#!/bin/bash\n[ "$1" != --events-backend=file ] || shift\necho "${NodePath.basename(name)} $*" >> "${at("ran")}"\n${script}\n`, 0o755);
const ran = () => (NodeFS.existsSync(at("ran")) ? NodeFS.readFileSync(at("ran"), "utf8").trim().split("\n") : []);
const terminal = (is: boolean) => {
  for (const one of [process.stdin, process.stdout]) Object.defineProperty(one, "isTTY", { value: is, configurable: true });
};
const KEY = "tskey-auth-secret";
const LINK = "https://demo.example.ts.net/pair#token=secret";

beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cli-"));
  Object.assign(release, { newest: "99.0.0", installed: [] });
  stand.host = undefined;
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
  process.argv = before.argv;
  process.exitCode = 0;
  for (const name of ["FAKE_CODE", "FAKE_VERSION"]) delete process.env[name];
  for (const one of [process.stdin, process.stdout]) delete (one as { isTTY?: boolean }).isTTY;
  // On btrfs, a start closes that.
  if (NodeFS.existsSync(at("home/workspaces/demo/states"))) NodeFS.chmodSync(at("home/workspaces/demo/states"), 0o700);
  NodeFS.rmSync(root, { recursive: true, force: true });
});

/** The list of machines that lend, as only who has the save key can write and read it. */
const lent = (pool: object, key = "key") => seal(key, JSON.stringify(pool), "lending");
/** The list of copies, as it is in the bucket. */
const copiesAs = (all: object) => seal("key", JSON.stringify(all), "settings copies");
const opened = (text: string, key = "key") => JSON.parse(unseal(key, text, "lending")!);
const CHOSEN = { workspace: "00000000-0000-4000-8000-00000000000d", image: "own:1" };
const RECORD = {
  ...{ version: 2, epoch: 1, claim: "one", machine: "home", ...CHOSEN, imageCode: codeOfImage("key", CHOSEN) },
  ...{ state: "active", snapshot: "a".repeat(64), savedAt: new Date().toISOString() },
};
/** Someone in a terminal who presses this key, or Ctrl-C. */
const pressing = (key?: string) =>
  Layer.succeed(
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
        if (key === undefined) yield* Queue.end(queue);
        else yield* Queue.offer(queue, { input: Option.some(key), key: { name: key, ctrl: false, meta: false, shift: false } });
        return queue;
      }),
    }),
  );
/** Someone who types these, one for each question. `shown` gets what is on their screen. */
const typing = (answers: string[], shown: string[] = []) =>
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      ...{ columns: Effect.succeed(80), rows: Effect.succeed(24), readLine: Effect.fail(new Terminal.QuitError({})), display: (text) => Effect.sync(() => void shown.push(text)) },
      size: Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Terminal.Size, any>();
        yield* Queue.offer(queue, { columns: 80, rows: 24 });
        return queue;
      }),
      readInput: Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Terminal.UserInput, any>();
        const answer = answers.shift();
        if (answer === undefined) yield* Queue.end(queue);
        else for (const key of [...answer, "enter"]) yield* Queue.offer(queue, { input: key === "enter" ? Option.none() : Option.some(key), key: { name: key, ctrl: false, meta: false, shift: false } });
        return queue;
      }),
    }),
  );
/** A bucket that keeps what is written, by its path. */
const bucketOf = (objects: Map<string, string>) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const { pathname, searchParams } = new URL(request.url);
      const reply = (status: number, text: string | null = "") => HttpClientResponse.fromWeb(request, new Response(text, { status, headers: { etag: etagOf(objects.get(pathname)) } }));
      const etagOf = (text = "") => `"${createHash("md5").update(text).digest("hex")}"`;
      if (searchParams.has("list-type")) {
        const prefix = searchParams.get("prefix")!;
        const all = [...objects].flatMap(([key, text]) => (key.startsWith(`${pathname}/${prefix}`) ? [[key.slice(pathname.length + 1), text.length] as const] : []));
        const folderOf = (key: string) => (searchParams.has("delimiter") && key.includes("/", prefix.length) ? key.slice(0, key.indexOf("/", prefix.length) + 1) : undefined);
        const folders = new Set(all.flatMap(([key]) => folderOf(key) ?? []));
        return reply(200, [
          ...all.flatMap(([key, size]) => (folderOf(key) === undefined ? [`<Contents><Key>${key}</Key><Size>${size}</Size></Contents>`] : [])),
          ...[...folders].map((folder) => `<CommonPrefixes><Prefix>${folder}</Prefix></CommonPrefixes>`),
        ].join(""));
      }
      const found = objects.get(pathname);
      if (request.method === "GET") return found === undefined ? reply(404) : reply(200, found);
      if (request.method === "DELETE") return objects.delete(pathname), reply(204, null);
      const { "if-match": match, "if-none-match": none } = request.headers;
      if ((none === "*" && found !== undefined) || (match !== undefined && match !== etagOf(found))) return reply(412);
      objects.set(pathname, new TextDecoder().decode(request.body._tag === "Uint8Array" ? request.body.body : undefined));
      return reply(200);
    }),
  );
/** Runs a command, with a bucket that has these records. Gives what it printed, also if it refused. */
const run = (args: ReadonlyArray<string>, { records = { demo: RECORD } as Record<string, object>, asked = [] as string[], bucket = undefined as HttpClient.HttpClient | undefined, platform = NodeServices.layer as Layer.Layer<any> } = {}) =>
  Effect.gen(function* () {
    process.argv = [process.execPath, "roamspace", ...args, "--home", at("home")];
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
      Effect.provide(Layer.mergeAll(platform, NodeCrypto.layer, Layer.succeed(HttpClient.HttpClient, bucket ?? http))),
    );
    log.mockRestore();
    if (done._tag === "Failure") {
      const failure = done.failure as Error & { userMessage?: string };
      lines.push(`refused: ${failure.userMessage ?? failure.message}`);
    }
    return lines.join("\n");
  }) as Effect.Effect<string>;

it.live("restore says what is wrong with a time before it looks for anything", () =>
  Effect.gen(function* () {
    const restore = (...args: string[]) => run(["restore", "demo", "notes", ...args]);
    assert.include(yield* restore("--before", "some day", "--to", at("to")), "refused: some day is not a time. Use one such as");
    assert.include(yield* restore("--before", "yesterday", "--save", "abababab", "--to", at("to")), "refused: Use --save or --before, not both.");
    assert.include(yield* restore("--before", "yesterday"), "refused: Say where to put it");
    assert.isFalse(NodeFS.existsSync(at("to")));
  }),
);

it.live("going back to a save first says what that means, and never happens without a yes", () =>
  Effect.gen(function* () {
    services();
    const [old, now] = ["1a2b3c4d".padEnd(64, "0"), "9f8e7d6c".padEnd(64, "0")];
    const at = Date.parse("2026-12-20T14:31:00Z");
    const started: object[] = [];
    let [note, whole, record] = ["before the upgrade" as string | undefined, true, { ...RECORD } as object];
    const picked: object[] = [];
    stand.host = {
      status: () => Effect.sync(() => ({ name: "demo", owned: true, container: "running", record })),
      pick: (_name: string, which: object) => Effect.sync(() => (picked.push(which), { id: old, at, whole, ...(note === undefined ? {} : { note }) })),
      start: (input: object) => Effect.sync(() => (started.push(input), { continuedFrom: null, before: now })),
      docker: () => Effect.succeed("ready"),
      history: () => Effect.succeed({ saves: [{ id: old, at, whole: true, note }, { id: now, at: at + 1000, whole: true }], versions: [], hasOlder: false }),
    };
    const start = (...args: string[]) => run(["start", "demo", ...args]);
    const asks = yield* start("--save", "1a2b3c4d");
    assert.match(asks, /^This takes all of demo back to 20 Dec 2026, .*\(before the upgrade\): the system, files, databases, sign-ins and threads\.\n/u);
    assert.include(asks, "They are first saved, so you can return to them.\nDocker's containers and images go, and are in no save. Its volumes are.");
    assert.include(asks, "refused: Not a terminal, so nothing changed. Confirm with --yes.");
    terminal(true);
    const no = yield* run(["start", "demo", "--save", "1a2b3c4d"], { platform: Layer.merge(NodeServices.layer, pressing("n")) });
    assert.isTrue(no.endsWith("Left as is."), no);
    assert.lengthOf(started, 0);
    terminal(false);

    const done = yield* start("--save", "1a2b3c4d", "--yes", "--interrupt");
    assert.deepInclude(started.at(-1), { name: "demo", save: old, interrupt: true, continueFromLastSave: false });
    for (const line of [
      /^✓ demo is running here/mu,
      /^It is as it was on 20 Dec 2026, .* Turns that ran then do not go on by themselves: tell the agent what to do\.$/mu,
      /^Start your containers again/mu,
      /is save 9f8e7d6c: roamspace start demo --save 9f8e7d6c$/mu,
      /roamspace restore demo <path> --save 9f8e7d6c --to <folder>$/mu,
    ])
      assert.match(done, line);

    // Released, without Docker, and to a save of before 0.18.0.
    [note, whole, record] = [undefined, false, { ...RECORD, state: "saved", docker: false }];
    const released = yield* start("--before", "2026-12-20 15:00", "--yes");
    assert.deepInclude(picked.at(-1), { save: undefined, before: new Date("2026-12-20 15:00").getTime() });
    assert.include(released, "with a new system.\nMessages and work from after that are then not in it. They are in its last save");
    assert.notInclude(released, "ontainers");

    const count = started.length;
    assert.include(yield* start("--save", "1a2b3c4d", "--before", "yesterday"), "refused: Use --save or --before, not both.");
    assert.include(yield* start("--save", "nonsense"), "refused: nonsense is not the ID of a save.");
    assert.include(yield* start("--save", "1a2b3c4d", "--continue-from-last-save"), "refused: First continue it with --continue-from-last-save, and then go back.");
    assert.lengthOf(started, count);
    // Without these, a workspace that runs stays as it is.
    assert.include(yield* start("--yes"), "demo runs here already.");

    note = "before the upgrade";
    const list = yield* run(["restore", "demo"]);
    assert.match(list, /^ {2}1a2b3c4d {2}20 Dec 2026, \S+ \S+ {2}before the upgrade$/mu);
    assert.include(list, "Take the whole workspace back to one: roamspace start demo --save <id>");
  }),
);

/** What machines say of themselves, `minutes` ago. */
const saying = (objects: Map<string, string>, all: Record<string, { problems?: ReadonlyArray<readonly [string, string]>; waits?: ReadonlyArray<readonly [string, string]>; version?: string; minutes?: number }>) => {
  const notes = (some: ReadonlyArray<readonly [string, string]> = []) => some.map(([about, what]) => ({ about, what }));
  objects.set("/b/p/machines.json", JSON.stringify(Object.fromEntries(
    Object.entries(all).map(([name, one]) => [name, { at: Date.now() - (one.minutes ?? 1) * 60_000, version: one.version ?? version, problems: notes(one.problems), waits: notes(one.waits) }]),
  )));
};

it.live("the status of one workspace asks for that one only, and says until when its last save goes", () =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const shown = yield* run(["status", "demo"], { asked });
    assert.match(shown, /^demo: here \(\w+\), with .*\n {2}last save: work until \d/u);
    assert.deepStrictEqual([...new Set(asked)].sort(), ["/b/p/machines.json", "/b/p/workspaces/demo.json"]);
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

it.live("status also says who uses the machines that lend, what agents spent, how large the storage is, and if all is well", () =>
  Effect.gen(function* () {
    const objects = machines("/b/p");
    program("bin/podman", `case "$*" in ps*) printf 'roamspace-c\\trunning\\n' ;; esac`);
    const status = () => run(["status"], { bucket: bucketOf(objects) });
    const after = (text: string) => text.split("\n").slice(text.split("\n").findIndex((line) => line.startsWith("Machines that lend:")));
    const whose = { name: "demo", workspace: RECORD.workspace };
    const rental = { ...whose, host: "home-pc", size: "small", price: 1, settled: true };
    const policy = { ...whose, month: 5_000_000, sizes: ["small"], hours: 2 };
    const day = 24 * 3_600_000;
    objects.set("/b/p/budgets/boat.json", JSON.stringify({
      policies: [policy],
      rentals: [
        { ...rental, machine: "one", from: Date.now(), until: Date.now(), cost: 1_200_000 },
        { ...rental, machine: "two", from: Date.now() - 40 * day, until: Date.now() - 40 * day, cost: 3_000_000 },
      ],
    }));
    objects.set("/b/p/budgets/aws.json", JSON.stringify({ policies: [policy], rentals: [] }));
    objects.set("/b/p/budgets/total.json", JSON.stringify({ caps: [{ ...whose, month: 7_000_000 }] }));
    objects.set("/b/p/saves-1/data/00/a", "x".repeat(3_000_000));
    const lines = after(yield* status());
    assert.match(lines[1]!, /^ {2}my-server: used by demo on home-pc until \d.* at the latest$/u);
    assert.deepStrictEqual(lines.slice(2, -1), [
      "  office-pc: nobody uses it",
      "Agents may rent. Spent this month:",
      `  demo: ${["$0.00 of $5.00 at aws", "$1.20 of $5.00 at boat"].sort((a, b) => Object.keys(CLOUDS).indexOf(a.split(" ").at(-1)!) - Object.keys(CLOUDS).indexOf(b.split(" ").at(-1)!)).join(", ")}, $1.20 of $7.00 at all together`,
      "No problem was found, but not all is known.",
      "  office-pc, attic-pc, my-server can have a problem that only shows with `roamspace status` there. With the newest roamspace, a machine says that by itself.",
    ]);
    assert.strictEqual(lines.at(-1), "The storage has 3.0 MB, with all saves.");

    // One that is off, and one that is only busy.
    const { lenders } = opened(objects.get("/b/p/lending.json")!);
    lenders["my-server"].at -= 20 * 60_000;
    lenders["office-pc"].overloaded = true;
    objects.set("/b/p/lending.json", lent({ lenders }));
    const busy = after(yield* status());
    assert.match(busy[1]!, /at the latest\. It takes no new work now: nothing was heard of it for 20 minutes$/u);
    assert.strictEqual(busy[2], "  office-pc: nobody uses it. It takes no new work now: it is overloaded itself");

    // The machine of one does not save anymore, and the other has a problem here.
    objects.set("/b/p/workspaces/lab.json", JSON.stringify({ ...RECORD, machine: "office-pc", savedAt: new Date(Date.now() - 50 * 60_000).toISOString() }));
    put("home/workspaces/demo/problem.json", JSON.stringify({ detail: "No room." }));
    const wrong = yield* status();
    assert.match(wrong, /^lab: on office-pc.*\n.*\n {2}problem: No newer save came from office-pc\. If that machine is on, run `roamspace status` there\.$/mu);
    assert.include(wrong, "\n✗ Not all is well. Look above at: demo, lab.\n");
    assert.notInclude(wrong, "✓");
  }),
);

it.live("status knows the problems on all machines, and never says that all is well while one of them is silent", () =>
  Effect.gen(function* () {
    const objects = machines("/b/p");
    program("bin/podman", `case "$*" in ps*) printf 'roamspace-c\\trunning\\n' ;; esac`);
    const status = (...only: string[]) => run(["status", ...only], { bucket: bucketOf(objects) });
    saying(objects, { "office-pc": {}, "attic-pc": {}, "my-server": {} });
    const well = yield* status();
    assert.include(well, "\n✓ All is well. To check this machine too: roamspace doctor\n");
    assert.notMatch(well, /problem|Versions|only shows/u);

    saying(objects, {
      "office-pc": { problems: [["lab", SAYS.saves], ["lab", "A newer machine knows more"], ["rented-large", SAYS.extra]], waits: [["lab", SAYS.waits]] },
      // Files of an older copy of the one that runs here.
      "attic-pc": { problems: [["demo", SAYS.kept]], version: "0.1.0" },
      "my-server": { minutes: 200 },
    });
    // The machine itself says what is wrong, so nobody has to hear that no save came from it.
    objects.set("/b/p/workspaces/lab.json", JSON.stringify({ ...RECORD, machine: "office-pc", savedAt: new Date(Date.now() - 50 * 60_000).toISOString() }));
    const wrong = yield* status();
    const lab = /^lab: on office-pc, .*\n {2}last save: .*\n {2}problem: Something is wrong with its saves\.\n {2}problem: A newer machine knows more\.\n {2}It restarts once no agent is busy\.\n {2}More about it: `roamspace status` on office-pc$/mu;
    assert.match(wrong, lab);
    assert.match(wrong, /^demo: here .*\n {2}last save: .*\n {2}problem: It can have work that is in no save\.\n {2}More about it: `roamspace status` on attic-pc$/mu);
    assert.include(wrong, "\nrented-large: Something is wrong with this extra machine. More about it: `roamspace status` on office-pc\n");
    assert.include(wrong, `\nNothing was heard of my-server for 3 hours. Is it on?\nVersions of roamspace: ${version} on home-pc, office-pc; 0.1.0 on attic-pc\n`);
    // Once is enough.
    assert.lengthOf(wrong.match(/nothing was heard|No newer save/giu)!, 1);
    const verdict = /^✗ Not all is well\. Look above at: (.*)\.$/mu.exec(wrong)![1]!;
    assert.deepStrictEqual(verdict.split(", ").sort(), ["demo", "lab", "my-server", "rented-large"]);
    assert.notInclude(wrong, "✓");
    assert.match(yield* status("lab"), lab);

    saying(objects, { "office-pc": { minutes: 60 * 72, problems: [["lab", SAYS.docker]] }, "attic-pc": {}, "my-server": {} });
    // What it said last can be over.
    const silent = yield* status("lab");
    assert.match(silent, /\nNothing was heard of office-pc for 3 days\. Is it on\? If you do not use it anymore: roamspace machine remove office-pc$/u);
    assert.notInclude(silent, "problem");

    // One that only lends, and is off for days.
    const { lenders } = opened(objects.get("/b/p/lending.json")!);
    objects.set("/b/p/lending.json", lent({ lenders: { ...lenders, "my-server": { ...lenders["my-server"], at: Date.now() - 72 * 3_600_000 } } }));
    saying(objects, { "office-pc": {}, "attic-pc": {}, "my-server": { minutes: 60 * 72 } });
    const off = yield* status();
    assert.include(off, "\nNothing was heard of my-server for 3 days. Is it on? If you do not use it anymore: roamspace machine remove my-server\n✗ Not all is well. Look above at: my-server.\n");
  }),
);

it.live("status here shows what waits and what is wrong as the others hear it, with the details", () =>
  Effect.gen(function* () {
    program("bin/podman", `case "$*" in ps*) printf 'roamspace-c\\trunning\\n' ;; esac`);
    const bucket = bucketOf(new Map([["/b/p/workspaces/demo.json", JSON.stringify(RECORD)]]));
    const restart = (more: object) => put("home/workspaces/demo/restart.json", JSON.stringify({ epoch: 1, by: "update", at: 5, ...more }));
    const text = '1 thread waits for your answer ("Fix the login").';
    restart({ waits: text, brief: "1 thread waits for your answer" });
    const waits = yield* run(["status"], { bucket });
    assert.include(waits, `\n  It restarts once no agent is busy. Now: ${text}\n✓ All is well.`);
    assert.strictEqual(yield* run(["restart", "demo", "--cancel"], { bucket }), "✓ demo does not restart by itself anymore.");
    const back = yield* run(["status"], { bucket });
    assert.include(back, "\n  Its restart was taken back, so it still runs what an older roamspace started. To restart it: roamspace restart demo --wait\n✓ All is well.");
    assert.strictEqual(yield* run(["restart", "demo", "--cancel"], { bucket }), "No restart of demo waits.");
    restart({ begun: true });
    assert.strictEqual(yield* run(["restart", "demo", "--cancel"], { bucket }), "refused: The restart of demo has begun, so nobody can take it back.");
    // Someone restarted it meanwhile, and the service did not look yet.
    restart({ epoch: 0, waits: text });
    assert.notInclude(yield* run(["status"], { bucket }), "It restarts once");
    assert.include(yield* run(["restart", "demo", "--cancel", "--wait"], { bucket }), "refused: Use --cancel without");
    assert.include(yield* run(["restart", "dmeo", "--cancel"], { bucket }), "refused: There is no workspace named dmeo.");
    put("home/workspaces/demo/restart.json", JSON.stringify({ epoch: 1, by: "update", problem: "No room." }));
    const failed = yield* run(["status"], { bucket });
    assert.include(failed, "\n  problem: It did not restart by itself. No room. Solve that, and run: roamspace restart demo --wait\n✗ Not all is well. Look above at: demo.");
  }),
);

it.live("status is short for whoever lends and rents nothing, and never says that all is well if a workspace is down", () =>
  Effect.gen(function* () {
    const bucket = bucketOf(new Map([["/b/p/workspaces/demo.json", JSON.stringify(RECORD)]]));
    const size = `The storage has ${JSON.stringify(RECORD).length} bytes, with all saves.`;
    const down = (yield* run(["status"], { bucket })).split("\n");
    assert.deepStrictEqual(down.slice(2), ["✗ Not all is well. Look above at: demo.", size]);
    program("bin/podman", `case "$*" in ps*) printf 'roamspace-c\\trunning\\n' ;; esac`);
    const well = (yield* run(["status"], { bucket })).split("\n");
    assert.deepStrictEqual(well.slice(2), ["✓ All is well. To check this machine too: roamspace doctor", size]);
    // On a full disk, nobody can write down why a rented machine is still there.
    const until = Date.now() - 3_600_000;
    put("home/rentals/m1.json", JSON.stringify({
      ...{ name: "demo", workspace: "w", machine: "m1", label: "rented-large", cloud: "hetzner", id: "7", until, startBy: until, idleMs: 1 },
      ...{ access: null, ending: false, stop: false, seenAt: until, problem: null },
    }));
    const late = yield* run(["status"], { bucket });
    assert.match(late, /^rented-large \(m1\): .*\n {2}problem: It should be gone by now\. Look at hetzner if it still costs money\./mu);
    assert.include(late, "✗ Not all is well. Look above at: rented-large.");
    assert.include(yield* run(["burst", "demo"], { bucket }), "problem: It should be gone by now.");
    const silent = yield* run(["status"]);
    assert.include(silent, "Not all is known, because the storage does not answer.");
    assert.notInclude(silent, "All is well");
  }),
);

it.live("notify sends a first message before it keeps an address, and status says that messages are on", () =>
  Effect.gen(function* () {
    program("bin/podman", `case "$*" in ps*) printf 'roamspace-c\\trunning\\n' ;; esac`);
    const objects = new Map([["/b/p/workspaces/demo.json", JSON.stringify(RECORD)]]);
    const sent: string[] = [];
    let status = 404;
    const storage = bucketOf(objects);
    const bucket = HttpClient.make((request) => {
      if (request.method !== "POST") return storage.execute(request);
      sent.push(`${request.url} ${new TextDecoder().decode(request.body._tag === "Uint8Array" ? request.body.body : undefined)}`);
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status })));
    });
    const notify = (...args: string[]) => run(["notify", ...args], { bucket });
    const none = yield* notify();
    const [, address] = /^ {2}2\. Run: roamspace notify (https:\/\/ntfy\.sh\/roamspace-[\da-f]{32})$/mu.exec(none)!;
    assert.include(none, `: ${address!.split("/").at(-1)}\n`);
    assert.notInclude(yield* run(["status"], { bucket }), "Messages");
    assert.include(yield* notify("http://ntfy.sh/topic"), "refused: Nothing changed. Use https.");
    assert.deepStrictEqual(sent, []);
    assert.include(yield* notify(address!), "refused: Nothing changed. The message was not sent. That address answered HTTP 404.");
    assert.isFalse(objects.has("/b/p/notify.json"));

    status = 200;
    assert.include(yield* notify(address!), "✓ A first message is sent.");
    assert.match(sent.at(-1)!, /^https:\/\/ntfy\.sh\/roamspace-\w{32} roamspace: this works\./u);
    assert.include(yield* notify(), `Your machines send a message to ${address} when`);
    const on = yield* run(["status"], { bucket });
    assert.include(on, "\nMessages: on. You get one when a workspace is no longer saved.\n✓ All is well.");
    // Whoever knows it can send there.
    assert.notInclude(on, address!);
    assert.include(yield* notify(address!, "--off"), "refused: Use --off alone.");
    assert.include(yield* notify("--off"), "✓ Your machines send no messages anymore.");
    assert.include(yield* notify(), "Your machines send no messages.");
  }),
);

it.live("status says that all saves are only on one machine, as long as its storage has no copy", () =>
  Effect.gen(function* () {
    program("bin/podman", `case "$*" in ps*) printf 'roamspace-c\\trunning\\n' ;; esac`);
    put("home/storage.json", JSON.stringify({ ...JSON.parse(NodeFS.readFileSync(at("home/storage.json"), "utf8")), endpoint: "https://my-server.example.ts.net:8443", own: true }));
    const objects = new Map([["/b/p/workspaces/demo.json", JSON.stringify(RECORD)]]);
    const status = () => run(["status"], { bucket: bucketOf(objects) });
    const only = "Copies: none, so all saves are only on my-server. If its disk breaks, they are gone. Make a copy on another disk, or better on another machine:\n  roamspace storage add <name> --to <folder>\n";
    const alone = yield* status();
    assert.include(alone, `\n${only}✗ Not all is well. Look above at: the copies.\n`);
    assert.notInclude(alone, "All is well");
    put("home/workspaces/demo/problem.json", JSON.stringify({ detail: "No room." }));
    assert.include(yield* status(), `\n${only}✗ Not all is well. Look above at: demo, the copies.\n`);
    NodeFS.rmSync(at("home/workspaces/demo/problem.json"));
    objects.set("/b/p/settings/copies.json", copiesAs({ usb: { place: "/mnt/disk", every: "night", by: "home-pc", until: Date.now(), problem: null } }));
    saying(objects, { "my-server": {} });
    assert.match(yield* status(), /^Copy usb: all until .*\n✓ All is well/mu);
    // Nothing is saved yet, so nothing can be lost.
    objects.delete("/b/p/settings/copies.json");
    objects.set("/b/p/workspaces/demo.json", JSON.stringify({ ...RECORD, snapshot: null, savedAt: null }));
    assert.notInclude(yield* status(), "Copies:");
    assert.notInclude(yield* run(["status"]), "Copies:");
  }),
);

it.live("save makes a save now", () =>
  Effect.gen(function* () {
    services();
    const saves = makeSaveNow(at("home/workspaces"));
    /** The service, which answers whoever asks. */
    const service = Effect.gen(function* () {
      for (;;) {
        const asked = yield* saves.pending("demo");
        if (asked.length > 0) yield* saves.answer("demo", asked, { until: Date.parse("2026-12-20T14:31:00Z"), problem: null });
        yield* Effect.sleep("20 millis");
      }
    });
    const saved = yield* Effect.raceFirst(run(["save", "demo"]), service) as Effect.Effect<string>;
    assert.match(saved, /^Saving demo\. .*\n✓ demo is saved, with the work until 20 Dec 2026/mu);
    const records = { demo: { ...RECORD, state: "saved" } };
    assert.match(yield* run(["save", "demo"], { records }), /^demo does not run, so there is nothing new to save\. Last save: work until \d/u);
    assert.include(yield* run(["save", "demo"], { records: { demo: {} } }), "refused: demo was not saved. ");
  }),
);

it.live("old copies go after a question, and ones with work that no save has only if someone says so", () =>
  Effect.gen(function* () {
    const save = "a".repeat(64);
    const lease = (more: object) =>
      put("home/workspaces/demo/lease.json", JSON.stringify({ id: "c", phase: "released", pending: [], saved: [save], kept: [], deleting: null, current: { claim: "one", workspace: RECORD.workspace, state: "s", from: null, disk: true }, ...more }));
    // It moved to another machine.
    const records = { demo: { ...RECORD, claim: "two", machine: "other" } };
    program("bin/podman", `case "$1 $2 $3" in "unshare btrfs filesystem") echo "     Total   Exclusive  Set shared  Filename"; for one in "\${@:6}"; do echo " 3221225472  2147483648  1073741824  $one"; done;; "unshare sh "*) shift; exec "$@";; esac`);
    put(`home/restic-${RESTIC_VERSION}`, `#!/bin/bash\necho '${JSON.stringify([{ id: save, time: RECORD.savedAt, tags: [RECORD.workspace] }])}'\n`, 0o700);
    const copy = (name: string) => at("home/workspaces/demo/states", name);
    const make = (name: string) => {
      // On btrfs, deleting one closes that.
      if (NodeFS.existsSync(at("home/workspaces/demo/states"))) NodeFS.chmodSync(at("home/workspaces/demo/states"), 0o700);
      put(`home/workspaces/demo/states/${name}/work`, "work");
    };
    make("s");
    lease({});
    assert.include(yield* run(["list"], { records }), `demo: on other, with the image own:1\n  last save: `);
    assert.include(yield* run(["list", "demo"], { records }), `  old copy, with all its work in the saves: ${copy("s")}\n  To make room: roamspace delete demo --old-copies`);
    const shown = yield* run(["delete", "demo", "--old-copies"], { records });
    assert.include(shown, `  ${copy("s")}\n    All its work is in the saves.\nWithout them, at least 2`);
    assert.include(shown, "refused: Not a terminal, so nothing was deleted.");
    assert.isTrue(NodeFS.existsSync(copy("s")));
    const asked: string[] = [];
    assert.include(yield* run(["delete", "demo", "--old-copies", "--yes"], { records, asked }), "✓ The old copies are gone.");
    assert.isFalse(NodeFS.existsSync(copy("s")));
    // Nothing of the workspace itself.
    assert.deepStrictEqual([...new Set(asked)], ["/b/p/workspaces/demo.json"]);
    assert.include(yield* run(["delete", "demo", "--old-copies"], { records }), "This machine has no old copies of demo.");

    make("s");
    make("lost");
    lease({ kept: ["lost"] });
    const refused = yield* run(["delete", "demo", "--old-copies", "--yes"], { records });
    assert.include(refused, `  ${copy("lost")}\n    It can have work that is in NO save.\n  ${copy("s")}\n    All its work is in the saves.\nWithout them, at least 4`);
    assert.include(refused, "refused: Nothing was deleted");
    assert.isTrue(NodeFS.existsSync(copy("lost")) && NodeFS.existsSync(copy("s")));
    assert.include(yield* run(["delete", "demo", "--old-copies", "--yes", "--force"], { records }), "✓ The old copies are gone.");
    assert.deepStrictEqual(NodeFS.readdirSync(at("home/workspaces/demo/states")), []);
    assert.include(yield* run(["delete", "demo", "--old-copies"], { records: {} }), "refused: There is no workspace named demo in your storage.");
  }),
);

it.live("the folder for large files is named before a workspace leaves, and only goes after a question of its own", () =>
  Effect.gen(function* () {
    const folder = at("large files");
    services();
    const did: string[] = [];
    const act = (what: string) => Effect.sync(() => void did.push(what));
    stand.host = {
      localFolder: () => Effect.sync(() => (NodeFS.existsSync(folder) ? folder : undefined)),
      measure: () => Effect.succeed(190e9),
      status: () => Effect.succeed({ name: "demo", owned: true, container: "running", record: { ...RECORD, local: true } }),
      start: ({ local }: { local?: string | false }) => Effect.as(act(`start ${local}`), { continuedFrom: null }),
      docker: () => Effect.succeed("ready"),
      release: () => act("release"),
      planRemoval: () => Effect.succeed({ scope: "everything", record: RECORD, kept: [], workspace: RECORD.workspace }),
      remove: () => act("remove"),
      erase: (directory: string) => Effect.andThen(act(`erase ${directory}`), Effect.sync(() => NodeFS.rmSync(directory, { recursive: true }))),
    };
    const make = () => put("large files/render", "");
    make();
    assert.include(yield* run(["start", "demo", "--local", folder]), `Its /state/local is ${folder} on this machine. That is in no save, and does not move along.`);
    yield* run(["start", "demo", "--local", "some/../large"]);
    yield* run(["start", "demo", "--no-local"]);
    assert.include(yield* run(["start", "demo", "--no-local", "--local", folder]), "refused: Use --local or --no-local, not both.");
    assert.deepStrictEqual(did.splice(0), [`start ${folder}`, `start ${NodePath.resolve("large")}`, "start false"]);

    const stays = `/state/local stays on this machine, and is in no save: 190.0 GB in ${folder}.`;
    assert.match(yield* run(["release", "demo"]), new RegExp(`^${stays}.*\\n✓ demo is saved and released`, "u"));
    did.length = 0;

    const left = `is still on this machine: ${folder}. To delete that too: podman unshare rm -rf '${folder}'`;
    assert.include(yield* run(["delete", "demo", "--yes"]), left);
    terminal(true);
    const shown: string[] = [];
    const answer = (...answers: string[]) => run(["delete", "demo"], { platform: Layer.merge(NodeServices.layer, typing(answers, shown)) });
    assert.include(yield* answer("y", "n"), left);
    assert.include(shown.join(""), `190.0 GB in ${folder}`);
    assert.deepStrictEqual(did.splice(0), ["remove", "remove"]);
    assert.notInclude(yield* answer("y", "y"), "is still on this machine");
    assert.deepStrictEqual(did, ["remove", `erase ${folder}`]);
  }),
);

it.live("status says how large the folder is that no save has", () =>
  Effect.gen(function* () {
    put("large/render", "x".repeat(50_000));
    put("home/workspaces/demo/lease.json", JSON.stringify({
      ...{ id: "c", phase: "running", pending: [], saved: ["a".repeat(64)], kept: [], deleting: null },
      current: { claim: "one", workspace: RECORD.workspace, state: "s", from: null, disk: true, local: at("large") },
    }));
    program("bin/podman", `[ "$1" != unshare ] || { shift; exec "$@"; }`);
    assert.match(yield* run(["list", "demo"]), new RegExp(`\\n  in no save: /state/local, with [\\d.]+ kB in ${at("large")} on this machine`, "u"));
    // From a machine that never had it.
    NodeFS.rmSync(at("home/workspaces/demo"), { recursive: true });
    const records = { demo: { ...RECORD, machine: "other", local: true } };
    assert.include(yield* run(["list", "demo"], { records }), "\n  in no save: /state/local on other. `roamspace status` there says how large it is");
  }),
);

it.live("an update never waits for an answer that nobody can give", () =>
  Effect.gen(function* () {
    // It looks where the workspaces run.
    const changed = () => ran().filter((line) => !line.startsWith("podman ps "));
    const refusal = "refused: Not a terminal, so nothing changed. Confirm with --yes.";
    assert.include(yield* run(["update"]), `roamspace 99.0.0 is out. Here is ${version}.\nWhat changes, and what to do first: https://github.com/rhernaus/roamspace/releases/tag/v99.0.0\n`);
    // Also with the newest one, and for the other machines.
    for (const newest of ["99.0.0", version])
      for (const all of [[], ["--all"]]) {
        release.newest = newest;
        assert.include(yield* run(["update", ...all]), refusal);
      }
    assert.deepStrictEqual([release.installed, changed()], [[], []]);
    release.newest = "99.0.0";
    // Someone who presses Ctrl-C.
    terminal(true);
    assert.match(yield* run(["update"], { platform: Layer.mergeAll(NodeServices.layer, pressing()) }), /Left as is\.$/u);
    assert.deepStrictEqual([release.installed, changed()], [[], []]);
  }),
);

/** A bucket where the new service of this machine says how it is, as soon as the new program did its `refresh`. */
const updating = (objects: Map<string, string>, others: Record<string, object> = {}) => {
  const real = bucketOf(objects);
  return HttpClient.make((request) =>
    Effect.suspend(() => {
      const isUpdated = ran().includes("roamspace refresh");
      const asked = JSON.parse(objects.get("/b/p/update.json") ?? "null") as { at: number } | null;
      const update = asked === null ? {} : { update: { at: asked.at, to: "99.0.0", left: [], failed: [] } };
      const entry = { at: Date.now(), version: isUpdated ? "99.0.0" : version, problems: [], waits: [], ...update };
      objects.set("/b/p/machines.json", JSON.stringify({ home: entry, ...others }));
      return real.execute(request);
    }),
  );
};

it.live("an update runs the new program, and then tells the others through the storage", () =>
  Effect.gen(function* () {
    const objects = new Map([["/b/p/workspaces/far.json", JSON.stringify({ ...RECORD, machine: "attic" })]]);
    const wanted = () => JSON.parse(objects.get("/b/p/update.json") ?? "null");
    const off = { at: Date.now() - 3 * 3_600_000, version, problems: [], waits: [] };
    const bucket = updating(objects, { server: off });
    const alone = yield* run(["update", "--yes"], { bucket });
    assert.include(alone, "✓ This machine has 99.0.0.\n\nYour other machines need the same version. For server: roamspace update --all");
    assert.include(yield* run(["update", "--yes", "--restart"], { bucket }), "refused: All your machines need the same version before a restart.");
    assert.deepStrictEqual([release.installed, wanted()], [["99.0.0"], null]);

    const all = yield* run(["update", "--yes", "--all", "--restart"], { bucket });
    assert.deepInclude(wanted(), { version: "99.0.0", restart: true });
    assert.include(all, "\nNot done yet: server. Nothing was heard from there, so it can be off. It does the rest by itself when it is back.");
    assert.match(all, /\nNot asked: attic\. An older roamspace cannot do this by itself yet\. Run `roamspace update` there once\.$/u);
    assert.notInclude(all, "refused");
    assert.isFalse(ran().some((line) => line.startsWith("ssh ")));

    // Before anything changes, it looks if the others can hear it.
    release.installed.length = 0;
    assert.match(yield* run(["update", "--yes", "--all"], { bucket: bucketOf(new Map([["/b/p/machines.json", "?"]])) }), /^refused: Nothing changed\. /u);
    assert.deepStrictEqual(release.installed, []);
    process.env.FAKE_CODE = "1";
    assert.include(yield* run(["update", "--yes"], { bucket }), "refused: This machine has 99.0.0, but the update is not finished.");
    // What the user approved in a chat. Only `status` can still say that it failed.
    assert.notInclude(yield* run(["status"], { bucket }), "did not work");
    yield* run(["update", "--all", "--yes", "--to", "99.0.0"], { bucket });
    assert.match(yield* run(["status"], { bucket }), /\nThe update of this machine to 99\.0\.0 did not work\. This machine has 99\.0\.0, but the update is not finished\. .*\nSolve that, and run: roamspace update --all\n/u);
  }),
);

/** A workspace whose agent is done after `looks` looks. */
const quietAfter = (looks: number, acts: string[]) => {
  services();
  let count = 0;
  return {
    status: () => Effect.succeed({ name: "demo", owned: true, container: "running", record: RECORD }),
    mustBeChosen: () => Effect.void,
    prepareFor: () => Effect.sync(() => void acts.push("prepare")),
    prepare: () => Effect.sync(() => void acts.push("prepare")),
    busy: () => Effect.sync(() => ((count += 1) > looks ? null : { text: "A turn in demo is running.", brief: "" })),
    start: () => Effect.sync(() => (acts.push(`start after ${count}`), { continuedFrom: null })),
    release: () => Effect.sync(() => void acts.push(`release after ${count}`)),
    docker: () => Effect.succeed("ready"),
    localFolder: () => Effect.succeed(undefined),
  };
};

it.live("--wait does it once no agent is busy, says what it waits for, and Ctrl-C changes nothing", () =>
  Effect.gen(function* () {
    put("home/machines.json", JSON.stringify({ server: { target: "server", command: at("roamspace") } }));
    program("roamspace", `case "$1" in --version) echo "roamspace v${version}";; about) echo '{"lacks":[]}';; esac`);
    const waiting = "Waiting until no agent in demo is busy. Ctrl-C ends that, and changes nothing.\n  A turn in demo is running.\n";
    for (const [args, acts, says] of [
      [["restart", "demo"], ["prepare", "start after 2"], "✓ demo is running here"],
      [["release", "demo"], ["release after 2"], "✓ demo is saved and released."],
      [["move", "demo", "server"], ["release after 2"], "✓ demo is running on server."],
    ] as const) {
      const did: string[] = [];
      stand.host = quietAfter(1, did);
      const shown = yield* run([...args, "--wait"]);
      assert.include(shown, waiting);
      assert.include(shown, says);
      assert.deepStrictEqual(did, [...acts]);
      did.length = 0;
      stand.host = quietAfter(Infinity, did);
      assert.isTrue(Option.isNone(yield* Effect.timeoutOption(run([...args, "--wait"]), "1 second")));
      assert.deepStrictEqual(did.filter((one) => one !== "prepare"), []);
    }
    for (const what of [["restart", "demo"], ["start", "demo", "--t3", "9.0.0"]])
      assert.include(yield* run([...what, "--wait", "--interrupt"]), "refused: Use --wait or --interrupt, not both.");
  }),
);

it.live("another T3 Code waits for agents, but not for a job if all but T3 Code goes on", () =>
  Effect.gen(function* () {
    for (const [args, onlyT3] of [[[], true], [[], false], [["--devices"], false]] as const) {
      const did: string[] = [];
      const hows: Array<object | undefined> = [];
      const quiet = quietAfter(1, did);
      stand.host = {
        ...quiet,
        status: () => Effect.succeed({ name: "demo", owned: true, container: "running", record: RECORD }),
        busy: (_name: string, how?: object) => (hows.push(how), (quiet as { busy: () => Effect.Effect<unknown> }).busy()),
        canRestartT3: (_name: string, image: string) => Effect.sync(() => (did.push(image), onlyT3)),
        start: ({ image }: { image: string }) => Effect.sync(() => (did.push(`start ${image}`), { continuedFrom: null, ...(onlyT3 ? { onlyT3 } : {}) })),
        devices: Effect.succeed({ flags: [], found: [], problems: [] }),
      };
      const shown = yield* run(["start", "demo", "--t3", "9.0.0", "--wait", ...args]);
      assert.include(shown, "Waiting until no agent in demo is busy.");
      assert.strictEqual(shown.includes("\n  Only T3 Code restarted, and all else in it went on."), onlyT3);
      // The image is ready before it waits.
      assert.deepStrictEqual(did, ["prepare", ...(args.length === 0 ? ["t3code:9.0.0"] : []), "start t3code:9.0.0"]);
      assert.deepStrictEqual(hows, hows.map(() => ({ onlyT3 })));
    }
  }),
);

it.live("an update from 0.26.1 asks the new program on each machine for its restarts", () =>
  Effect.gen(function* () {
    services();
    stand.host = { ...quietAfter(0, []), local: Effect.succeed(["demo"]), isOutdated: () => Effect.succeed(true) };
    assert.strictEqual(yield* run(["restarts", "--ask"]), '[{"name":"demo","isDone":false}]');
    assert.deepInclude(JSON.parse(NodeFS.readFileSync(at("home/workspaces/demo/restart.json"), "utf8")), { epoch: 1, by: "update" });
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

/** A systemd that does all, and where nothing runs yet. */
const services = () => {
  program("bin/systemctl", `case "$*" in *is-active*) exit 3;; esac`);
  program("bin/loginctl", "echo yes");
};
/**
 * This machine is home-pc. It added office-pc, my-server, which lends, and old-pc, which is off. Only the storage knows attic-pc.
 * `prefix` is where the storage has all.
 */
const machines = (prefix: string) => {
  put("home/machine.json", JSON.stringify({ name: "home-pc", engine: ["podman"], dns: [] }));
  put(`home/restic-${RESTIC_VERSION}`, "#!/bin/sh\n", 0o755);
  put("home/machines.json", JSON.stringify(Object.fromEntries(["my-server", "office-pc", "old-pc"].map((name) => [name, { target: name, command: at("roamspace") }]))));
  services();
  program("bin/ssh", `case "$*" in *" old-pc "*) echo "ssh: connect to host old-pc port 22: Connection timed out" >&2; exit 255;; esac\nexec sh -c "\${@: -1}"`);
  program("roamspace", `case "$*" in about) echo '{"lacks":[]}';; join) cat >> "${at("invites")}"; echo '{"name":"theirs","command":"roamspace"}';; esac`);
  const lender = {
    ...{ at: Date.now(), version, cpus: 16, memoryGb: 30, memory: { total: 64, used: 4 }, load: [0, 0, 0], overloaded: false },
    loans: [{
      ...{ machine: "roamspace-1a2b3c4d", from: "home-pc", name: "demo", image: "own:1", publicKey: "ssh-ed25519 AAAA" },
      ...{ until: Date.now() + 60_000, idleMinutes: 60, ready: null, problem: null },
    }],
  };
  const objects = new Map([[`${prefix}/lending.json`, lent({ lenders: { "my-server": lender, "office-pc": { ...lender, loans: [] } } })]]);
  for (const [name, machine] of [["demo", "home-pc"], ["lab", "office-pc"], ["archive", "attic-pc"]])
    objects.set(`${prefix}/workspaces/${name}.json`, JSON.stringify({ ...RECORD, machine }));
  return objects;
};
const invites = () => (NodeFS.existsSync(at("invites")) ? NodeFS.readFileSync(at("invites"), "utf8") : "");
const namesIn = (file: string) => Object.keys(JSON.parse(NodeFS.readFileSync(at(file), "utf8")));

it.live("the list of machines says what each can do and has, also if one is off or was not added here", () =>
  Effect.gen(function* () {
    const bucket = bucketOf(machines("/b/p"));
    const shown = (yield* run(["machine", "list"], { bucket })).split("\n");
    // Whether this machine can run workspaces depends on where the test runs.
    assert.match(shown[0]!, /^home-pc {5}this machine\. Has demo/u);
    assert.deepStrictEqual(shown.filter((line) => /^(?!home-pc)\w/u.test(line)), [
      "my-server   can run workspaces, and lends: 16 CPUs, 64 GB. Used by demo on home-pc",
      "office-pc   can run workspaces, and lends: 16 CPUs, 64 GB. Has lab",
      "old-pc      does not answer, or has an older roamspace",
      "attic-pc    was not added from here. Has archive",
    ]);
    // A laptop that is off must not hold up the rest for minutes.
    assert.isTrue(ran().filter((line) => line.startsWith("ssh ")).every((line) => line.includes("ConnectTimeout=")));
    program("roamspace", `echo '{"lacks":["Podman"]}'`);
    assert.include(yield* run(["machine", "list"], { bucket }), "\nmy-server   cannot run workspaces yet, and lends: 16 CPUs, 64 GB. Used by demo on home-pc. To run workspaces, it needs:\n  - Podman\n");
  }),
);

it.live("the list has the machine that keeps the storage, once, also if nothing else names it", () =>
  Effect.gen(function* () {
    const bucket = bucketOf(machines("/b/p"));
    const storage = JSON.parse(NodeFS.readFileSync(at("home/storage.json"), "utf8"));
    const keeps = (name: string) => {
      put("home/storage.json", JSON.stringify({ ...storage, endpoint: `https://${name}.example.ts.net:8443`, own: true }));
      return Effect.map(run(["machine", "list"], { bucket }), (shown) => shown.split("\n").filter((line) => line.toLowerCase().startsWith(name)));
    };
    assert.deepStrictEqual(yield* keeps("first-pc"), ["first-pc    was not added from here. Keeps the storage"]);
    put("home/machines.json", JSON.stringify({ "Old-PC": { target: "old-pc", command: "roamspace" } }));
    assert.deepStrictEqual(yield* keeps("old-pc"), ["Old-PC      does not answer, or has an older roamspace. Keeps the storage"]);
  }),
);

it.live("removing a machine gives the storage new keys, and says who still needs them", () =>
  Effect.gen(function* () {
    const own = { bucket: "roamspace-0123456789abcdef", port: 7171, accessKeyId: "roamspace", secretAccessKey: "ab".repeat(32) };
    const objects = machines(`/${own.bucket}/home`);
    const bucket = bucketOf(objects);
    const storage = { ...own, endpoint: "http://127.0.0.1:7171", prefix: "home", region: "us-east-1", own: true };
    put("home/storage.json", JSON.stringify(storage));
    put("home/storage/keys.json", JSON.stringify(own));
    put(`home/storage/versitygw-${SERVER_VERSION}`, "");
    NodeFS.mkdirSync(at("home/storage/data", own.bucket), { recursive: true });
    program("bin/tailscale", `echo '${JSON.stringify({ TCP: { 8443: { HTTPS: true } }, Web: { "home-pc.example.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:7171" } } } } })}'`);
    const secret = () => JSON.parse(NodeFS.readFileSync(at("home/storage.json"), "utf8")).secretAccessKey;

    for (const [args, why] of [
      [["office-pc"], "Not a terminal, so nothing changed. Confirm with --yes."],
      [["nobody", "--yes"], "Nothing changed, because nobody is not in the list of your machines: my-server, office-pc, old-pc, attic-pc. Is the name right? Then run this in a terminal, without --yes."],
      [["home-pc", "--yes"], "home-pc is this machine. You can remove: my-server"],
    ] as const)
      assert.include(yield* run(["machine", "remove", ...args], { bucket }), `refused: ${why}`);
    assert.deepStrictEqual([secret(), invites()], [own.secretAccessKey, ""]);

    const shown = yield* run(["machine", "remove", "office-pc", "--yes"], { bucket });
    for (const line of [
      "This gives the storage new keys, so that office-pc cannot read or change your saves anymore.",
      "lab is still there. Do you have that machine? Then first run `roamspace release lab` on it.",
      "attic-pc was not added from here, so it does not get the new keys, and stops saving until you run here: roamspace machine add <ssh-target>",
      "✓ The storage has new keys, and office-pc is removed.",
      "✓ my-server has the new keys.",
      "✗ old-pc still needs the new keys: old-pc does not answer: ssh: connect to host old-pc port 22: Connection timed out\n  Solve that, and run here: roamspace machine add old-pc",
      "✗ attic-pc still needs the new keys: run here: roamspace machine add <ssh-target>",
      "Continue lab from its last save: roamspace start lab --continue-from-last-save",
    ])
      assert.include(shown, line);
    assert.notInclude(shown, "at your provider");
    assert.match(secret(), /^[0-9a-f]{64}$/u);
    assert.notStrictEqual(secret(), own.secretAccessKey);
    const invite = JSON.parse(invites());
    assert.deepInclude(invite, { removed: "office-pc", login: null });
    assert.deepInclude(invite.storage, { endpoint: "https://home-pc.example.ts.net:8443", secretAccessKey: secret() });
    assert.deepStrictEqual(namesIn("home/machines.json"), ["my-server", "old-pc"]);
    assert.deepStrictEqual(Object.keys(opened(objects.get(`/${own.bucket}/home/lending.json`)!).lenders), ["my-server"]);

    // Such as the one that added this one, after its workspaces went on elsewhere.
    terminal(true);
    const before = secret();
    const ask = (key?: string) => run(["machine", "remove", "first-pc"], { bucket, platform: Layer.mergeAll(NodeServices.layer, pressing(key)) });
    const left = yield* ask();
    assert.include(left, "first-pc is not in the list of your machines. Only these will have access after this: ");
    assert.match(left, /after this: .*my-server, old-pc, .*attic-pc/u);
    assert.match(left, /Left as is\.$/u);
    assert.strictEqual(secret(), before);
    const removed = yield* ask("y");
    assert.include(removed, "✓ The storage has new keys, and first-pc is removed.");
    assert.include(removed, "✓ my-server has the new keys.");
    assert.notStrictEqual(secret(), before);
    terminal(false);

    // Another machine cannot make keys for it.
    put("home/storage.json", JSON.stringify({ ...storage, endpoint: "https://attic-pc.example.ts.net:8443" }));
    NodeFS.renameSync(at("home/storage/keys.json"), at("keys.json"));
    assert.include(yield* run(["machine", "remove", "my-server", "--yes"], { bucket }), "refused: Only the machine that keeps your storage can make new keys. Run this on attic-pc.");
  }),
);

it.live("a copy becomes the storage once all machines can follow, and after a loss it says what it has and tells them", () =>
  Effect.gen(function* () {
    services();
    const objects = machines("/b/p");
    const bucket = bucketOf(objects);
    const storage = (...args: string[]) => run(["storage", ...args], { bucket });
    const now = NodeFS.readFileSync(at("home/storage.json"), "utf8");
    const next = { ...JSON.parse(now), endpoint: "https://next.example.com", bucket: "n" };
    put("next.json", JSON.stringify(next));
    const text = "a save";
    const snapshot = createHash("sha256").update(text).digest("hex");
    objects.set(`/b/p/saves-${RECORD.workspace}/snapshots/${snapshot}`, text);
    const set = (name: string, machine: string, state: string) => objects.set(`/b/p/workspaces/${name}.json`, JSON.stringify({ ...RECORD, snapshot, machine, state }));
    set("demo", "home-pc", "active");
    set("lab", "office-pc", "active");
    set("archive", "attic-pc", "active");
    assert.include(yield* storage("add", "nas", "--storage", at("next.json"), "--only", "lab"), "has all saves of 1 workspace");

    assert.strictEqual(yield* storage("primary", "b"), "b is the storage of all already, in b at s3.example.com.\nFor a workspace that has its saves in another place: roamspace storage primary b <workspace>");
    assert.include(yield* storage("primary", "nas"), "refused: Not a terminal, so nothing changed. Confirm with --yes.");
    assert.include(yield* storage("primary", "usb", "--yes"), "refused: There is no copy named usb. You have: nas.");
    const everyone = { "my-server": {}, "office-pc": {}, "old-pc": {}, "attic-pc": {} };
    saying(objects, { ...everyone, "office-pc": { version: "0.0.1" } });
    assert.include(yield* storage("primary", "nas", "--yes"), `refused: Nothing changed, because office-pc does not have roamspace ${version} yet, and would not follow to the new place. Update it: roamspace update --all`);
    assert.deepStrictEqual([NodeFS.readFileSync(at("home/storage.json"), "utf8"), objects.has("/b/p/moved.json")], [now, false]);
    saying(objects, everyone);
    const shown = yield* storage("primary", "nas", "--yes");
    assert.include(shown, "has all saves of 3 workspaces");
    assert.include(shown, "✓ nas is the storage now.\nYour other machines go there by themselves, within some minutes, and one that is off once it is back. b is a copy from now on. To go back: roamspace storage primary b");
    assert.strictEqual(invites(), "");
    assert.deepStrictEqual(JSON.parse(NodeFS.readFileSync(at("home/storage.json"), "utf8")), { ...next, name: "nas" });
    assert.match(yield* storage(), /^Storage nas: in n at next\.example\.com, .*\nCopy b: .*until .*night/u);
    // Nobody else can read where it went.
    assert.notInclude(objects.get("/b/p/moved.json"), "next");
    // A machine that had that key.
    put("new.json", JSON.stringify({ ...next, accessKeyId: "id-2", secretAccessKey: "secret-2" }));
    assert.include(
      yield* run(["machine", "remove", "office-pc", "--yes", "--storage", at("new.json")], { bucket }),
      "office-pc can know the key of b in b at s3.example.com too, because that was your storage. Make a new one at your provider, and run on ",
    );

    // That one breaks.
    assert.include(yield* storage("primary", "b", "--lost", "--yes"), "refused: Your storage nas still works, so nothing changed.");
    yield* storage("copy", "b");
    for (const key of [...objects.keys()]) if (key.startsWith("/n/")) objects.delete(key);
    const closed = HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 403 }))));
    assert.match(yield* run(["storage", "primary", "b", "--yes"], { bucket: closed }), /refused: Nothing changed\. .*\nIs your storage gone for good\? Then go on with what b has: roamspace storage primary b --lost$/u);
    const lost = yield* storage("primary", "b", "--lost", "--yes");
    assert.match(lost, /^nas does not answer, or is empty\. b in b at s3\.example\.com has all until .*:\n {2}archive: work until .*\n {2}demo: work until .*\n {2}lab: work until /u);
    for (const line of ["✓ b is the storage now.", "✓ my-server uses it too.", "✗ old-pc does not know that yet: old-pc does not answer", "Does nas work again later? Then it hears that b took its place."]) assert.include(lost, line);
    assert.strictEqual(JSON.parse(NodeFS.readFileSync(at("home/storage.json"), "utf8")).bucket, "b");
  }),
);

it.live("one workspace gets another bucket for its saves, the lists say where all are, and a removed machine can know that key too", () =>
  Effect.gen(function* () {
    services();
    const objects = machines("/b/p");
    program("bin/podman", `case "$*" in ps*) printf 'roamspace-c\\trunning\\n' ;; esac`);
    const bucket = bucketOf(objects);
    const storage = (...args: string[]) => run(["storage", ...args], { bucket });
    const now = JSON.parse(NodeFS.readFileSync(at("home/storage.json"), "utf8"));
    put("nas.json", JSON.stringify({ ...now, endpoint: "https://nas.example.com", bucket: "n" }));
    const text = "a save";
    const snapshot = createHash("sha256").update(text).digest("hex");
    for (const name of ["demo", "lab", "archive"]) {
      const record = JSON.parse(objects.get(`/b/p/workspaces/${name}.json`)!);
      objects.set(`/b/p/saves-${record.workspace}/snapshots/${snapshot}`, text);
      objects.set(`/b/p/workspaces/${name}.json`, JSON.stringify({ ...record, version: 2, snapshot, savedAt: "2027-01-01T10:00:00.000Z" }));
    }
    yield* storage("add", "nas", "--storage", at("nas.json"));
    const everyone = { "my-server": {}, "office-pc": {}, "old-pc": {}, "attic-pc": {} };
    saying(objects, { ...everyone, "office-pc": { version: "0.0.1" } });
    assert.include(yield* storage("primary", "nas", "demo"), `refused: Nothing changed, because office-pc does not have roamspace ${version} yet, and cannot work with a workspace that has a place of its own. Update it`);
    saying(objects, everyone);
    assert.include(yield* storage("primary", "nas", "dmeo"), "refused: Nothing changed. There is no workspace named dmeo.");
    const shown = yield* storage("primary", "nas", "demo", "lab");
    assert.match(shown, /✓ demo has its saves in nas from now on\.\n(?:.*\n)*✓ lab has its saves in nas from now on\.\nb keeps a copy of them, which this machine makes each night\. To go back: roamspace storage primary b demo lab$/u);
    assert.match(
      yield* storage(),
      /^Storage b: in b at s3\.example\.com, with .*\. For the saves of archive\nStorage nas: in n at nas\.example\.com\. For the saves of demo, lab\nCopy nas: all until .*, each night, by home-pc in n at nas\.example\.com\nCopy in b: demo until 1 Jan 2027, .*, lab until 1 Jan 2027, .*, each night, by home-pc$/u,
    );
    const status = yield* run(["status"], { bucket });
    assert.match(status, /^ {2}last save: work until 1 Jan 2027, .*, in nas\n {2}copies: b until 1 Jan 2027, /mu);
    assert.include(yield* storage("remove", "nas"), "refused: nas has the saves of demo, lab, so it has to stay. To give them another place first: roamspace storage primary b demo lab");
    assert.include(yield* storage("primary", "b", "--lost"), "\nFor a workspace that has its saves in another place: roamspace storage primary b <workspace> --lost");

    assert.include(yield* storage("primary", "b", "demo", "--lost"), "refused: Not a terminal, so nothing changed. Confirm with --yes.");
    assert.include(yield* storage("primary", "b", "demo", "--lost", "--yes"), "refused: Nothing changed. nas works, and has the last save of demo. To use b from now on, without losing anything: roamspace storage primary b demo");

    // All go to one place again, and nas is the storage of all.
    saying(objects, { ...everyone, "home-pc": {} });
    assert.include(yield* storage("primary", "nas", "--yes"), "✓ nas is the storage now.");
    assert.match(yield* storage(), /^Storage nas: in n at nas\.example\.com, with .*[^.]\nCopy b: all until /u);
    const back = yield* storage("primary", "b", "demo");
    assert.include(back, "✓ demo has its saves in b from now on.");
    assert.match(yield* storage(), /^Storage nas: .*\. For the saves of archive, lab\nStorage b: in b at s3\.example\.com\. For the saves of demo\n/u);

    put("new.json", JSON.stringify({ ...now, endpoint: "https://nas.example.com", bucket: "n", accessKeyId: "id-2", secretAccessKey: "secret-2" }));
    const removed = yield* run(["machine", "remove", "office-pc", "--yes", "--storage", at("new.json")], { bucket });
    assert.include(removed, "office-pc can know the key of b in b at s3.example.com too, because workspaces have or had their saves there. Make a new one at your provider, and run on ");
    assert.include(removed, ":\n  roamspace storage add b --storage <file>\nThen delete the old one.");
    assert.notInclude(removed, "the key of nas");
  }),
);

it.live("with a bucket, removing a machine needs a new key, and the owner deletes the old one", () =>
  Effect.gen(function* () {
    const bucket = bucketOf(machines("/b/p"));
    const now = NodeFS.readFileSync(at("home/storage.json"), "utf8");
    const remove = (...more: string[]) => run(["machine", "remove", "office-pc", "--yes", ...more], { bucket });
    assert.include(yield* remove(), "refused: Nothing changed, because only your provider can make keys for your bucket.");
    put("same.json", now);
    assert.include(yield* remove("--storage", at("same.json")), "refused: Nothing changed, because that file has the key that is in use now.");
    assert.deepStrictEqual([NodeFS.readFileSync(at("home/storage.json"), "utf8"), invites(), namesIn("home/machines.json").length], [now, "", 3]);

    const next = { ...JSON.parse(now), accessKeyId: "id-2", secretAccessKey: "secret-2" };
    put("next.json", JSON.stringify(next));
    const shown = yield* remove("--storage", at("next.json"));
    assert.include(shown, "✓ my-server has the new key.");
    assert.include(shown, "✗ attic-pc still needs the new key: run there: roamspace setup --storage <file>");
    assert.isTrue(shown.endsWith("First give old-pc, attic-pc the new key. Then delete the old key id at your provider. Until then, office-pc can still read and delete everything."), shown);
    assert.deepStrictEqual(JSON.parse(NodeFS.readFileSync(at("home/storage.json"), "utf8")), next);
    assert.deepStrictEqual(JSON.parse(invites()).storage, next);
  }),
);

it.live("a new workspace says where to sign in, unless this machine has API keys for the agents", () =>
  Effect.gen(function* () {
    services();
    stand.host = { start: () => Effect.succeed({ continuedFrom: null }), docker: () => Effect.succeed("on") };
    const hint = "\n\nThen sign in to your agents in T3 Code, under Settings → Providers.";
    assert.isTrue((yield* run(["create", "site"])).endsWith(hint));
    put("home/login.env", "# ANTHROPIC_API_KEY=\n");
    assert.isTrue((yield* run(["create", "site"])).endsWith(hint));
    put("home/login.env", "ANTHROPIC_API_KEY=key\n");
    const shown = yield* run(["create", "site"]);
    assert.include(shown, "✓ site is running here");
    assert.notInclude(shown, "sign in");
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

it.live("a machine without crun says so, and only who asks for Docker by name is refused", () =>
  Effect.gen(function* () {
    put("home/workspaces/demo/lease.json", JSON.stringify({
      ...{ id: "c", phase: "running", pending: [], saved: [RECORD.snapshot], kept: [], deleting: null },
      current: { claim: RECORD.claim, workspace: RECORD.workspace, state: "s", from: RECORD.snapshot, disk: true, docker: true },
    }));
    put("home/workspaces/demo/states/s/system/etc/hosts", "");
    put("home/workspaces/demo/states/s/state/work", "work");
    program("bin/podman", `case "$*" in ps*) printf 'roamspace-c\\trunning\\n' ;; info*) echo runc ;; esac`);
    for (const one of ["systemctl", "loginctl"]) program(`bin/${one}`, "");
    assert.match(yield* run(["start", "demo", "--docker"]), /^refused: .*sudo apt-get install crun/u);
    const shown = yield* run(["start", "demo", "--no-devices"]);
    assert.match(shown, /✓ demo is running here[^]*\nWarning: Docker does not work in it, and all else does\. .*sudo apt-get install crun/u);
    assert.isFalse(ran().some((line) => /^podman (?:run|rm|stop|build)/u.test(line)), "it goes on");
  }),
);

it.live("list shows a problem of Docker beside one of the saves", () =>
  Effect.gen(function* () {
    const docker = "Docker does not work in it. It needs crun.";
    put("home/workspaces/demo/problem.json", JSON.stringify({ detail: "No room.", docker }));
    assert.include(yield* run(["list"]), `\n  problem: No room.\n  problem: ${docker}`);
    // The service tried it, with nobody there. After another restart, it is over.
    for (const [epoch, isShown] of [[1, true], [0, false]] as const) {
      put("home/workspaces/demo/restart.json", JSON.stringify({ epoch, by: "agent", problem: "No such image." }));
      const text = "\n  problem: It did not restart by itself. No such image. Solve that, and run: roamspace restart demo --wait";
      assert.strictEqual((yield* run(["list"])).includes(text), isShown);
    }
  }),
);

/** The home of someone who did not run `setup` yet. Podman is there with crun, and btrfs is not. */
const newMachine = (sizes = "1 65536 / 1 65536", version = "4.9.3") => {
  NodeFS.rmSync(at("home"), { recursive: true });
  services();
  program("bin/podman", `case "$*" in *OCIRuntime*) echo "crun ${sizes} v${version}";; esac`);
  program("bin/mkfs.btrfs", "");
};
const BTRFS = 0x9123683e;
/** What the disk of the test says about itself. */
const onDisk = (is: { readonly type?: () => number; readonly free?: number }) => {
  const real = nodeFs.statfsSync;
  nodeFs.statfsSync = ((folder: string) => {
    const found = real(folder);
    return { ...found, type: is.type?.() ?? 0xef53, bavail: ((is.free ?? 500) * 1024 ** 3) / found.bsize };
  }) as typeof real;
  syncBuiltinESMExports();
  return Effect.addFinalizer(() => Effect.sync(() => {
    nodeFs.statfsSync = real;
    syncBuiltinESMExports();
  }));
};

it.live("the doctor says what a new machine needs, and setup refuses for the same reasons", () =>
  Effect.gen(function* () {
    newMachine("1 / 1");
    yield* onDisk({});
    const shown = yield* run(["doctor"]);
    assert.match(shown, /^FAIL {2}btrfs\n.*add `--disk 100G` to it/mu);
    const numbers = /^FAIL {2}users in a container\n +(.*usermod.*)$/mu.exec(shown)![1]!;
    assert.include(shown, "Do what it says above, and then run `roamspace setup`.");
    for (const more of [[], ["--disk", "100G", "--yes"]]) assert.include(yield* run(["setup", ...more]), numbers);
    // Such as in a shell from `su`.
    program("bin/systemctl", "exit 1");
    const session = /^FAIL {2}no systemd.*\n +(.*)$/mu.exec(yield* run(["doctor"]))![1]!;
    assert.include(yield* run(["setup"]), session);
    assert.isFalse(NodeFS.existsSync(at("home")), "all of this changes nothing");
    process.exitCode = 0;
  }).pipe(Effect.scoped),
);

it.live("an old Podman stops setup before anything changes", () =>
  Effect.gen(function* () {
    newMachine(undefined, "3.4.4");
    yield* onDisk({});
    const shown = yield* run(["doctor"]);
    const update = /^FAIL {2}Podman 3\.4\.4 is too old\n +(.*)$/mu.exec(shown)![1]!;
    assert.notInclude(shown, "ok    Podman");
    // `setup` shows only this line.
    assert.include(update, "needs Podman 4.3 or newer");
    for (const more of [[], ["--disk", "100G", "--yes"]]) assert.include(yield* run(["setup", ...more]), update);
    assert.isFalse(NodeFS.existsSync(at("home")));
    process.exitCode = 0;
  }).pipe(Effect.scoped),
);

it.live("programs that end at log-out are only a problem if setup cannot change that", () =>
  Effect.gen(function* () {
    newMachine();
    yield* onDisk({ free: 60 });
    program("bin/loginctl", '[ "$1" = show-user ] && echo no');
    program("bin/pkcheck", "exit 2");
    const shown = yield* run(["doctor"]);
    const turnOn = /^FAIL {2}this user's programs end at log-out\n +(.*)$/mu.exec(shown)![1]!;
    assert.include(turnOn, "when this user logs out");
    assert.include(shown, "add `--disk 45G` to it");
    for (const more of [[], ["--disk", "45G", "--yes"]]) assert.include(yield* run(["setup", ...more]), turnOn);
    program("bin/pkcheck", "");
    assert.match(yield* run(["doctor"]), /^WARN {2}this user's programs end at log-out$/mu);
    // It goes on to the question.
    assert.include(yield* run(["setup", "--disk", "45G"]), "Confirm with --yes.");
    assert.isFalse(NodeFS.existsSync(at("home")));
    process.exitCode = 0;
  }).pipe(Effect.scoped),
);

it.live("creating without a systemd session says what helps", () =>
  Effect.gen(function* () {
    program("bin/systemctl", "exit 1");
    const refused = yield* run(["create", "site"]);
    assert.match(refused, /^refused: .*no systemd/u);
    assert.notInclude(refused, "roamspace run");
  }),
);

it.live("a disk is only made after a question, and never in place of one that is there", () =>
  Effect.gen(function* () {
    newMachine();
    yield* onDisk({});
    const disk = (...more: string[]) => run(["setup", "--disk", "100G", ...more]);
    const unasked = yield* disk();
    // Exactly what will run.
    assert.include(unasked, `  fallocate -l 100G ${at("home/workspaces.btrfs")}\n  mkfs.btrfs -q ${at("home/workspaces.btrfs")}\n`);
    assert.include(unasked, "refused: Not a terminal, so nothing changed. Confirm with --yes.");
    terminal(true);
    assert.match(yield* run(["setup", "--disk", "100G"], { platform: Layer.mergeAll(NodeServices.layer, pressing()) }), /Left as is\.$/u);
    assert.isFalse(NodeFS.existsSync(at("home")));

    assert.include(yield* run(["setup", "--disk", "100"]), "100 is not a size");
    assert.include(yield* run(["setup", "--disk", "490G", "--yes"]), "Choose at most 485G");
    for (const name of ["workspaces.btrfs", "workspaces.old"]) {
      put(`home/${name}`, "work");
      assert.include(yield* disk("--yes"), `${at("home", name)} is there already`);
      NodeFS.rmSync(at("home", name));
    }
    put("home/workspaces/demo/lease.json", JSON.stringify({ phase: "running" }));
    assert.include(yield* disk("--yes"), "`roamspace release demo`");
    yield* onDisk({ type: () => BTRFS });
    assert.include(yield* disk("--yes"), "is on a disk with btrfs already. Leave out --disk.");
    assert.isFalse(ran().some((line) => /^(?:mkfs|podman (?!info))/u.test(line)));
  }).pipe(Effect.scoped),
);

it.live("setup makes the disk last, and says it if that fails", () =>
  Effect.gen(function* () {
    services();
    put(`home/restic-${RESTIC_VERSION}`, "#!/bin/sh\n", 0o755);
    put("home/workspaces/demo/lease.json", JSON.stringify({ phase: "released" }));
    program("bin/podman", `case "$*" in *OCIRuntime*) echo "crun 1 65536 / 1 65536";; esac`);
    program("bin/btrfs", `case "$2" in create) mkdir "$3";; delete) rmdir "$3";; esac`);
    program("bin/mkfs.btrfs", "");
    program("bin/fallocate", 'touch "$3"');
    program("bin/mountpoint", `[ -e "${at("mounted")}" ]`);
    program("bin/sudo", `case "$1" in mount) [ -e "${at("may-mount")}" ] && touch "${at("mounted")}";; chown) ;; tee) case "\${@: -1}" in /etc/fstab) cat > "${at("fstab")}";; *) cat > /dev/null;; esac;; udevadm | rm) ;; *) exec "$@";; esac`);
    yield* onDisk({ type: () => (NodeFS.existsSync(at("mounted")) ? BTRFS : 0xef53) });
    const disk = () => run(["setup", "--disk", "100G", "--yes"], { bucket: bucketOf(new Map()) });
    assert.match(yield* disk(), /✓ .* is set up\.[^]*\nrefused: The disk is not made\. .*Nothing of it is left\./u);
    assert.isTrue(NodeFS.existsSync(at("home/workspaces/demo/lease.json")));
    assert.isFalse(NodeFS.existsSync(at("home/workspaces.btrfs")));
    put("may-mount", "");
    const shown = yield* disk();
    assert.match(shown, /\nNow the disk:\n✓ .* is set up[^]*\n\nStart what you released:\n {2}roamspace start demo\n\nThe files of before are in .*workspaces\.old\./u);
    assert.include(NodeFS.readFileSync(at("fstab"), "utf8"), `${at("home/workspaces.btrfs")} ${at("home/workspaces")} btrfs loop,`);
    // The others hear from its service how this machine is.
    assert.strictEqual(ran().at(-1), "systemctl --user enable --now roamspace.service");
  }).pipe(Effect.scoped),
);

/** demo is on `machine`. This one is home, and it added server and office. All that runs is in `ran`, with the machine before it. */
const threeMachines = (machine: string, state = "active") => {
  services();
  put(`home/restic-${RESTIC_VERSION}`, "#!/bin/sh\n", 0o755);
  put("home/machines.json", JSON.stringify(Object.fromEntries(["server", "office"].map((name) => [name, { target: name, command: at("roamspace") }]))));
  process.env.FAKE_VERSION = version;
  put("bin/ssh", `#!/bin/bash\necho "$*" >> "${at("ssh")}"\nON=\${@: -2:1} exec sh -c "\${@: -1}"\n`, 0o755);
  put("roamspace", `#!/bin/bash
echo "$ON: $*" >> "${at("ran")}"
[ ! -e "${at("fails")}" ] || [ "$ON $1" != "$(cat "${at("fails")}")" ] || { echo "No, because." >&2; exit 1; }
case "$1" in
  --version) echo "roamspace v$FAKE_VERSION";;
  about) echo "Getting the save tool…"; cat "${at("reply")}";;
  start) printf 'Getting the save…\nGetting the save… 50%%\n✓ demo is running here, with T3 Code 9.0.0.\n';;
esac
`, 0o755);
  put("reply", '{"lacks":[]}');
  const here = (what: string) => Effect.sync(() => NodeFS.appendFileSync(at("ran"), `home: ${what}\n`));
  stand.host = {
    status: () => Effect.succeed({ name: "demo", owned: machine === "home", container: "running", record: { ...RECORD, machine, state } }),
    release: () => here("release"),
    mustBeChosen: () => Effect.void,
    prepareFor: () => here("prepare"),
    prepare: () => here("prepare"),
    start: () => Effect.as(here("start"), { continuedFrom: null }),
    docker: () => Effect.succeed("ready"),
    localFolder: () => Effect.succeed(undefined),
    local: Effect.succeed([]),
    weighMost: () => Effect.succeed(1),
    weigh: () => Effect.succeed(1),
  };
  /** What ran since the last time. */
  return () => {
    const all = ran();
    NodeFS.rmSync(at("ran"), { force: true });
    return all.filter((line) => /^(?:home|server|office): /u.test(line));
  };
};

it.live("a move first asks the other machine, and changes nothing if that misses something", () =>
  Effect.gen(function* () {
    const what = threeMachines("home");
    put("reply", JSON.stringify({ lacks: ["no Podman. Install it.", "disk at /, with workspaces: 3 GB free. Make room."] }));
    const refused = yield* run(["move", "demo", "server"]);
    assert.include(refused, "refused: Nothing changed, because server cannot run demo yet. For that:\n  - no Podman. Install it.\n  - disk at /, with workspaces: 3 GB free. Make room.\nThen try again.");
    assert.deepStrictEqual(what(), ["server: --version", "server: about --for demo"]);

    process.env.FAKE_VERSION = "0.1.0";
    assert.include(yield* run(["move", "demo", "server"]), `refused: Nothing changed, because server has roamspace 0.1.0, and this machine has ${version}. All your machines need the same version: roamspace update --all`);
    assert.deepStrictEqual(what(), ["server: --version"]);
    // The one that has it, too.
    threeMachines("office");
    process.env.FAKE_VERSION = "0.1.0";
    assert.include(yield* run(["move", "demo", "server"]), "refused: Nothing changed, because office has roamspace 0.1.0");
    assert.deepStrictEqual(what(), ["office: --version"]);
  }),
);

it.live("a move says each step, also those on the other machine", () =>
  Effect.gen(function* () {
    const what = threeMachines("home");
    const lines = (again = "") => [
      "Checking if server can run demo…",
      "  Getting the save tool…",
      "Getting server ready…",
      "✓ Saved.",
      "Starting demo on server…",
      "  Getting the save…",
      `${again}  Getting the save… 50%`,
      "✓ demo is running on server.",
    ].join("\n");
    assert.strictEqual(yield* run(["move", "demo", "server"]), lines());
    assert.deepStrictEqual(what(), ["server: --version", "server: about --for demo", "server: prepare own:1", "home: release", "server: start demo"]);
    terminal(true);
    assert.strictEqual(yield* run(["move", "demo", "server"]), lines("\u001b[1A\u001b[2K"));
    terminal(false);
    what();
    put("fails", "server start");
    assert.include(yield* run(["move", "demo", "server"]), "refused: server answered: No, because.");
    assert.deepStrictEqual(what().slice(-3), ["home: release", "server: start demo", "home: start"]);

    NodeFS.rmSync(at("fails"));
    Object.assign(stand.host!, { localFolder: () => Effect.succeed("/large"), measure: () => Effect.succeed(190e9) });
    assert.match(yield* run(["move", "demo", "server"]), /\n\/state\/local stays on this machine, and is in no save: 190\.0 GB in \/large\..*\n✓ Saved\./u);
  }),
);

it.live("Ctrl-C while the other machine starts it says where the workspace is", () =>
  Effect.gen(function* () {
    const what = threeMachines("home");
    program("roamspace", `echo "$ON: $*" >> "${at("ran")}"; case "$1" in --version) echo "roamspace v${version}";; about) echo '{"lacks":[]}';; start) exec sleep 60;; esac`);
    const said: string[] = [];
    const error = vi.spyOn(console, "error").mockImplementation((line) => void said.push(String(line)));
    const move = yield* Effect.forkChild(run(["move", "demo", "server"]));
    while (!ran().includes("server: start demo")) yield* Effect.sleep("50 millis");
    yield* Fiber.interrupt(move);
    error.mockRestore();
    assert.include(said.join("\n"), "demo is saved, and does not run where it was anymore. It can still start on server: look with `roamspace list`. If it does not, run this again.");
    // Not here again, because two machines would then start it.
    assert.strictEqual(what().at(-1), "server: start demo");
  }),
);

it.live("a move works from any machine that reaches both", () =>
  Effect.gen(function* () {
    const what = threeMachines("office");
    const move = (target: string, ...more: string[]) => run(["move", "demo", target, ...more]);
    const shown = yield* move("server", "--wait");
    assert.include(shown, "\nStopping demo on office…\nStarting demo on server…\n");
    assert.deepStrictEqual(what(), ["office: --version", "server: --version", "server: about --for demo", "server: prepare own:1", "office: release demo --wait", "server: start demo"]);
    put("fails", "office release");
    assert.include(yield* move("server"), "refused: demo did not move. Solve that, and run this again.");
    assert.strictEqual(what().at(-1), "office: release demo");
    put("fails", "server start");
    yield* move("server");
    assert.deepStrictEqual(what().slice(-2), ["server: start demo", "office: start demo"]);
    NodeFS.rmSync(at("fails"));

    assert.strictEqual(yield* move("office"), "demo is on office already.");
    // Only the machine that has it can know this one.
    assert.include(yield* move("attic"), "demo is on office, so this runs there.");
    assert.deepStrictEqual(what(), ["office: --version", "office: move demo attic"]);
    threeMachines("attic");
    assert.include(yield* move("server"), "refused: demo is on attic. Run this there.");
    assert.include(yield* move("nobody"), "refused: There is no machine named nobody. Known: server, office.");
    assert.deepStrictEqual(what(), []);
    // Nothing has to stop first, and nothing goes back if it does not start.
    threeMachines("attic", "saved");
    put("fails", "server start");
    yield* move("server");
    assert.deepStrictEqual(what().slice(-2), ["server: prepare own:1", "server: start demo"]);
  }),
);

it.live("a move can bring a workspace here, if this machine can run it", () =>
  Effect.gen(function* () {
    const what = threeMachines("office");
    program("bin/podman", `case "$*" in *OCIRuntime*) echo "crun 1 65536 / 1 65536";; esac`);
    program("bin/btrfs", `case "$2" in create) mkdir "$3";; delete) rmdir "$3";; esac`);
    program("bin/mkfs.btrfs", "");
    const bucket = bucketOf(new Map());
    const move = () => run(["move", "demo", "home"], { bucket });
    // The number of the top folder of a subvolume. That is how a start sees whether it may delete one.
    const real = nodeFs.lstatSync;
    nodeFs.lstatSync = ((file: string, options: object) => {
      const found = real(file, options);
      return found !== undefined && file.includes(".probe-") ? Object.assign(found, { ino: 256 }) : found;
    }) as typeof real;
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      nodeFs.lstatSync = real;
      syncBuiltinESMExports();
    }));
    yield* onDisk({ type: () => BTRFS, free: 5 });
    assert.match(yield* move(), /refused: Nothing changed, because home cannot run demo yet\. For that:\n {2}- disk at \S+, with workspaces.*: 5 GB free\. The workspace needs 1 GB, and 5 GB more has to stay free\. Make room\.\nThen try again\./u);
    assert.deepStrictEqual(what(), ["office: --version"]);
    // There is no room for all of it, but there is for what the old copy here does not have.
    Object.assign(stand.host!, { weighMost: () => Effect.succeed(2 ** 60) });
    yield* onDisk({ type: () => BTRFS });
    assert.match(yield* move(), /✓ demo is running on home\.$/u);
    assert.deepStrictEqual(what(), ["office: --version", "home: prepare", "office: release demo", "home: start"]);
  }).pipe(Effect.scoped),
);

it.live("save, restart and burst run on the machine that has the workspace", () =>
  Effect.gen(function* () {
    const what = threeMachines("server");
    const ssh = () => NodeFS.readFileSync(at("ssh"), "utf8").trim().split("\n").at(-1)!;
    for (const args of [["save", "demo"], ["restart", "demo", "--interrupt"], ["burst", "demo"], ["burst", "demo", "--on", "my big one", "--hours", "2"], ["burst", "demo", "--stop"]]) {
      assert.strictEqual(yield* run(args), "demo is on server, so this runs there.");
      assert.deepStrictEqual(what(), ["server: --version", `server: ${args.join(" ")}`]);
      assert.notInclude(ssh(), " -t ");
    }
    assert.include(ssh(), "'burst' 'demo' '--stop'");
    // It can ask something there, and hears Ctrl-C.
    terminal(true);
    yield* run(["restart", "demo"]);
    assert.include(ssh(), " -t ");
    terminal(false);
    put("fails", "server restart");
    process.exitCode = 0;
    yield* run(["restart", "demo"]);
    assert.strictEqual(process.exitCode, 1);
    what();

    process.env.FAKE_VERSION = "0.1.0";
    assert.include(yield* run(["save", "demo"]), "refused: demo is on server. Run this there. From here, it does not work: Nothing changed, because server has roamspace 0.1.0");
    // One that was not added here.
    threeMachines("attic");
    what();
    assert.include(yield* run(["save", "demo"]), "refused: demo is on attic. Run this there.");
    assert.include(yield* run(["burst", "demo"], { bucket: bucketOf(new Map()) }), "It is on attic. Run this there.");
    // This one has it.
    threeMachines("home");
    assert.include(yield* run(["restart", "demo"]), "✓ demo is running here");
    assert.deepStrictEqual(what(), ["home: start"]);
  }),
);

it.live("a copy says what it has and how to use it, and status says how it is, also without the storage", () =>
  Effect.gen(function* () {
    services();
    const objects = machines("/b/p");
    program("bin/podman", `case "$*" in ps*) printf 'roamspace-c\\trunning\\n' ;; esac`);
    objects.set("/b/p/workspaces/demo.json", JSON.stringify({ ...RECORD, machine: "home-pc", snapshot: null }));
    for (const name of ["lab", "archive"]) objects.delete(`/b/p/workspaces/${name}.json`);
    const bucket = bucketOf(objects);
    const storage = (...args: string[]) => run(["storage", ...args], { bucket });
    const status = () => run(["status"], { bucket });
    assert.notInclude(yield* status(), "cop");
    assert.match(yield* storage(), /^Storage b: in b at s3\.example\.com, with .*\nNo copies\. To make one: roamspace storage add <name> --to <folder>$/u);
    assert.include(yield* storage("add", "nas"), "refused: Say where, with --to <folder> or --storage <file>.");
    assert.include(yield* storage("add", "nas", "--to", at("a"), "--storage", at("b")), "refused: Say where");
    assert.include(yield* storage("add", "../nas", "--to", at("a")), "refused: ../nas is not a name for a copy.");
    put("storage.json", NodeFS.readFileSync(at("home/storage.json"), "utf8"));
    assert.include(yield* storage("add", "b", "--storage", at("storage.json")), "refused: b is the storage itself.");
    assert.include(yield* storage("add", "nas", "--storage", at("storage.json")), "refused: b at s3.example.com is the storage itself.");
    assert.include(yield* storage("copy", "nas"), "refused: There is no copy named nas. You have none.");
    assert.include(yield* storage("remove", "nas"), "refused: There is no copy named nas.");
    assert.include(yield* storage("remove", "b"), "refused: b is the storage itself, so it has to stay.");

    put("second.json", JSON.stringify({ ...JSON.parse(NodeFS.readFileSync(at("home/storage.json"), "utf8")), bucket: "second" }));
    const made = yield* storage("add", "nas", "--storage", at("second.json"));
    assert.match(made, /^Copying the storage…\n✓ second at s3\.example\.com has all saves of 1 workspace, until \d.*: 0 bytes, of which 0 bytes is new\.\nThis machine makes it each night now\. To change that: roamspace storage copy nas --every <hour\|night\|never>\nYou need the save key/mu);
    assert.isTrue(ran().some((line) => /enable --now roamspace\.service/u.test(line)), "the service has to run for that");
    // The same again, without a word about how it works.
    assert.strictEqual((yield* storage("copy", "nas")).split("\n").length, 2);
    saying(objects, { "my-server": {}, "office-pc": {} });
    assert.match(yield* status(), /^Copy nas: all until \d.*, each night, by home-pc in second at s3\.example\.com\n✓ All is well/mu);
    assert.include(yield* storage("copy", "nas", "--only", "dmeo"), "refused: There is no workspace named dmeo. You have: demo.");
    assert.match(yield* storage("copy", "nas", "--every", "hour", "--only", "demo"), /\nFrom now on: demo, each hour\.$/u);
    assert.match(yield* storage(), /\nCopy nas: demo until \d.*, each hour, by home-pc in second at s3\.example\.com$/u);
    assert.match(yield* storage("copy", "nas", "--every", "night", "--only", "all"), /\nFrom now on: all, each night\.$/u);

    const known = JSON.parse(unseal("key", objects.get("/b/p/settings/copies.json")!, "settings copies")!).nas;
    // Each workspace says until when the copies have its work. An older roamspace does not write that down.
    const withCopies = (all: Record<string, object>) => {
      objects.set("/b/p/settings/copies.json", copiesAs(Object.fromEntries(Object.entries(all).map(([name, more]) => [name, { ...known, saved: undefined, ...more }]))));
      return status();
    };
    const late = Date.parse("2026-12-31T02:56:00Z");
    assert.match(yield* withCopies({ nas: { saved: { demo: late } }, usb: { saved: {} }, old: {}, shop: { saved: {}, only: ["shop"] } }), /^demo: here .*\n {2}last save: .*\n {2}copies: nas until 31 Dec 2026, .*, not in usb yet$/mu);
    assert.match(yield* withCopies({ shop: { saved: {}, only: ["shop"] } }), /^ {2}copies: none$/mu);
    // Left out since less than a week.
    assert.match(yield* withCopies({ shop: { saved: { demo: late }, only: ["shop"] } }), /^ {2}copies: shop until 31 Dec 2026, /mu);
    assert.notInclude(yield* withCopies({ old: {} }), "  copies:");
    const day = 24 * 3_600_000;
    const shows = (more: object) => Effect.map(withCopies({ nas: more }), (text) => text.split("\n").find((line) => line.startsWith("Copy nas"))!);
    assert.strictEqual(yield* shows({ until: Date.now() - 5.5 * day, problem: "/mnt/disk is not there. Is its disk connected?" }), "Copy nas: 5 days old. home-pc: /mnt/disk is not there. Is its disk connected?");
    assert.strictEqual(yield* shows({ until: Date.now() - 2.5 * day }), "Copy nas: 2 days old. home-pc: It made no newer one. Is that machine on?");
    assert.include(yield* status(), "✗ Not all is well. Look above at: the copy nas.");
    assert.strictEqual(yield* shows({ until: null, problem: "No." }), "Copy nas: not complete yet. home-pc: No.");
    assert.strictEqual(yield* shows({ until: null }), "Copy nas: not complete yet. home-pc: It still has to make the first one. Is that machine on?");
    assert.strictEqual(yield* shows({ until: Date.now() - 1.5 * day, every: "hour" }), "Copy nas: 1 day old. home-pc: It made no newer one. Is that machine on?");
    // Whoever makes one by hand decides when.
    assert.match(yield* shows({ until: Date.now() - 9 * day, every: "never" }), /^Copy nas: all until .*, only when you ask, /u);

    const silent = yield* run(["status"]);
    assert.match(silent, /\nThe copy nas has all until \d.*\. It is in second at s3\.example\.com\.\nIs the storage gone\? This says how to use a copy:\n {2}https:.*what-broke\.md#the-storage-is-lost$/u);
    assert.strictEqual(yield* storage("remove", "nas"), "✓ This machine does not make the copy nas anymore. Its files stay in second at s3.example.com.");
    assert.notInclude(yield* status(), "cop");
    assert.include(yield* run(["status"]), "Run `roamspace status` on the machine that makes that.");
  }),
);

it.live("secret keeps a login that someone typed, and never shows its password", () =>
  Effect.gen(function* () {
    const objects = new Map([["/b/p/workspaces/demo.json", JSON.stringify(RECORD)]]);
    const shown: string[] = [];
    const secret = (args: string[], answers: string[] = []) => run(["secret", ...args], { bucket: bucketOf(objects), platform: Layer.mergeAll(NodeServices.layer, typing(answers, shown)) });
    const add = ["add", "shop", "--site", "https://shop.example/login", "--for", "demo"];
    assert.include(yield* secret(["list"]), "Nothing is saved. Add a login for a website, or a key for commands:");
    // An agent that runs this gets no question that it could answer.
    assert.include(yield* secret(add), "refused: Run this in a terminal of your own");
    terminal(true);
    assert.include(yield* secret(["add", "shop", "--site", "shop", "--for", "demo"]), "refused: shop is not a site. Use a name such as github.com.");
    assert.include(yield* secret(["add", "shop", "--site", "shop.example", "--for", "other"]), "refused: There is no workspace other.");
    assert.include(yield* secret(add, ["robin", "p@ß w0rd", "123456"]), "refused: Codes cannot be made from that");
    assert.include(yield* secret(add, ["robin"]), "refused: Nothing is saved.");
    assert.include(yield* secret(["list"]), "Nothing is saved.");
    assert.strictEqual(yield* secret(add, ["robin", "p@ß w0rd", "gezd gnbv gy3t qojq"]), "✓ Agents in demo can sign in to shop.example.");
    assert.strictEqual(yield* secret(["list"]), "shop  shop.example  robin  for demo  with codes, never used");
    assert.include(yield* secret(add), "refused: There is a secret shop already.");
    assert.strictEqual(yield* secret(["change", "shop", "--ask"]), "✓ shop is changed.");
    assert.strictEqual(yield* secret(["list"]), "shop  shop.example  robin  for demo  with codes, asks you each time, never used");
    // Only a new password.
    assert.strictEqual(yield* secret(["change", "shop"], ["", "n3w", ""]), "✓ shop is changed.");
    const kept = JSON.parse(unseal("key", objects.get("/b/p/secrets.json")!)!).secrets[0];
    // A passkey goes alone. What else there is stays.
    assert.include(yield* secret(["change", "shop", "--no-passkey"]), "refused: shop has no passkey.");
    objects.set("/b/p/secrets.json", seal("key", JSON.stringify({ secrets: [{ ...kept, passkey: { id: "a", key: "b", rp: "shop.example", user: "c" } }] })));
    assert.include(yield* secret(["list"]), "with a passkey");
    assert.include(yield* secret(["change", "shop", "--no-passkey"]), "✓ shop has no passkey anymore. Delete it at shop.example too");
    assert.deepStrictEqual(JSON.parse(unseal("key", objects.get("/b/p/secrets.json")!)!).secrets, [kept]);
    assert.deepInclude(kept, { user: "robin", password: "n3w", code: "GEZDGNBVGY3TQOJQ", ask: true, sites: ["shop.example"], for: [{ name: "demo", workspace: RECORD.workspace }] });
    for (const text of ["w0rd", "n3w", "gezd"]) assert.notInclude(shown.join(""), text);
    // A key for commands, typed or from a file.
    assert.include(yield* secret(["add", "stripe", "--for", "demo"]), "refused: Say for which website, with --site, or in which variable");
    assert.include(yield* secret(["add", "stripe", "--env", "MY KEY", "--for", "demo"]), "refused: MY KEY is not the name of a variable.");
    assert.strictEqual(yield* secret(["add", "stripe", "--env", "STRIPE_API_KEY", "--for", "demo"], ["sk_test_made_up"]), "✓ Agents in demo can give it to a command: workspace-secret stripe -- <command>");
    put("sa.json", '{"private_key": "made up"}\n');
    assert.include(yield* secret(["add", "cloud", "--env", "GOOGLE_APPLICATION_CREDENTIALS", "--file", at("sa.json"), "--for", "demo"]), "✓ Agents in demo");
    assert.strictEqual(yield* secret(["change", "stripe"], ["sk_test_newer"]), "✓ stripe is changed.");
    assert.include(yield* secret(["change", "stripe", "--ask"]), "refused: stripe is for commands.");
    // What someone types does not take the place of a file.
    assert.include(yield* secret(["change", "cloud"], ["key.json"]), "refused: cloud is a file. Name the new one:");
    put("sa.json", '{"private_key": "newer"}\n');
    assert.strictEqual(yield* secret(["change", "cloud", "--file", at("sa.json")]), "✓ cloud is changed.");
    assert.include(yield* secret(["change", "shop", "--env", "SHOP"]), "refused: shop is a login.");
    const rows = (yield* secret(["list"])).split("\n").map((row) => row.split(/ {2,}/u));
    assert.deepStrictEqual(rows, [["cloud", "GOOGLE_APPLICATION_CREDENTIALS", "a file", "for demo", "never used"], ["shop", "shop.example", "robin", "for demo", "with codes, asks you each time, never used"], ["stripe", "STRIPE_API_KEY", "a key", "for demo", "never used"]]);
    const [cloud, , stripe] = JSON.parse(unseal("key", objects.get("/b/p/secrets.json")!)!).secrets;
    assert.deepInclude(stripe, { kind: "value", env: "STRIPE_API_KEY", value: "sk_test_newer", file: false });
    assert.deepInclude(cloud, { value: '{"private_key": "newer"}\n', file: true });
    assert.notInclude(shown.join(""), "sk_test");
    for (const name of ["stripe", "cloud"]) assert.include(yield* secret(["remove", name]), "Someone who has the key can still use it.");
    assert.include(yield* secret(["remove", "shp"]), "refused: There is no secret shp.");
    assert.include(yield* secret(["remove", "shop"]), "✓ shop is gone. Agents that are signed in to shop.example stay so.");
    assert.include(yield* secret(["list"]), "Nothing is saved.");
  }),
);
