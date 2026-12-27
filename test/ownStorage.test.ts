/**
 * The storage that roamspace runs itself. With OWN_STORAGE_REAL=docker, or a folder with the programs `versitygw` and
 * `restic`, the first test uses the real server. test/compat.sh does that.
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as NodeCryptoCore from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, beforeEach, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import { vi } from "vitest";

import * as WorkspaceMachine from "../src/Machine.ts";
import { isOnInternet, readServe } from "../src/ownStorage.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import { layer as recordsOf, WorkspaceRecords, WorkspaceStorage } from "../src/Records.ts";

const REAL = process.env.OWN_STORAGE_REAL;
const HOME = process.env.HOME;
let folder: string;
let children: ChildProcess[] = [];
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "own-storage-"));
});
afterEach(async () => {
  process.env.HOME = HOME;
  for (const child of children) {
    const ended = new Promise((resolve) => child.once("exit", resolve));
    if (child.kill()) await ended;
  }
  children = [];
  fs.rmSync(folder, { recursive: true, force: true });
});

/** What systemd does with the lines that matter here. */
const startUnit = (unit: string) => {
  const text = fs.readFileSync(unit, "utf8");
  const [program, ...args] = [.../^ExecStart=(.*)$/mu.exec(text)![1]!.matchAll(/"([^"]*)"/gu)].map(([, one]) => one!);
  const settings = fs.readFileSync(/^EnvironmentFile=(.*)$/mu.exec(text)![1]!, "utf8");
  const env = Object.fromEntries(settings.trim().split("\n").map((line) => line.split("=") as [string, string]));
  children.push(spawn(program!, args, { env, stdio: "ignore" }));
};

type Store = { isOn: boolean; port?: string; readonly objects: Map<string, { text: string; etag: string }> };

/** All machines of one owner, with one tailnet. The storage behind each address is that of the machine that has it. */
const world = () => {
  const tailnet = new Map<string, Store>();
  const httpOf = (mine: Store) => HttpClient.make((asked) =>
    Effect.sync(() => {
      const url = new URL(asked.url);
      const reply = (status: number, text = "", etag = "") =>
        HttpClientResponse.fromWeb(asked, new Response([204, 304].includes(status) ? null : text, { status, headers: { etag } }));
      const at = url.hostname === "127.0.0.1" ? (url.port === mine.port ? mine : undefined) : tailnet.get(url.origin);
      if (at?.isOn !== true) return reply(503);
      const store = at.objects;
      const now = store.get(url.pathname);
      if (asked.method === "GET") return now ? reply(200, now.text, now.etag) : reply(404);
      if (asked.method === "DELETE") return store.delete(url.pathname), reply(204);
      const { "if-match": match, "if-none-match": none } = asked.headers;
      if ((none === "*" && now) || (match !== undefined && match !== now?.etag)) return reply(412);
      const text = asked.body._tag === "Uint8Array" ? new TextDecoder().decode(asked.body.body) : "";
      store.set(url.pathname, { text, etag: `"${NodeCryptoCore.randomUUID()}"` });
      return reply(200);
    }),
  );
  const machine = (name: string, tailscale: { mayServe: boolean; taken?: number[] } | null = { mayServe: true }) => {
    const user = path.join(folder, name);
    const home = path.join(user, ".roamspace");
    fs.mkdirSync(user, { recursive: true });
    const unit = path.join(user, ".config/systemd/user/roamspace-storage.service");
    const ran: string[] = [];
    const mine: Store = { isOn: false, objects: new Map() };
    /** This machine has Docker, and in one test Podman later. */
    const engines = { hasPodman: false, inDocker: "", images: "" };
    /** What systemd has. `says` is its answer for each service, in place of the real one. `breaks` is a command that fails once, or at which this program is stopped. */
    const systemd = { enabled: new Set<string>(), says: undefined as string | undefined, breaks: undefined as { at: string; how: "fails" | "stops" } | undefined };
    let served: { at: number; to: string } | undefined;
    const run = (input: ProcessRunner.ProcessInput) => {
      const line = [input.command, ...input.args].join(" ");
      ran.push(line);
      const done = (code: number, stdout = "") => Effect.succeed({ code, stdout, stderr: "" });
      if (input.command === "podman" && !engines.hasPodman) return done(127);
      // What `setup` asks before it changes the engine, with a shell that looks at the answer.
      if (input.command === "sh" && input.args.includes("label=roamspace")) return done(engines.inDocker === "" ? 0 : 1);
      if (systemd.breaks !== undefined && line.includes(systemd.breaks.at)) {
        const { how } = systemd.breaks;
        systemd.breaks = undefined;
        return how === "fails" ? done(1) : Effect.interrupt;
      }
      const [, what, service] = /^systemctl --user (is-enabled|enable --now|disable --now) (\S+)$/u.exec(line) ?? [];
      if (what === "is-enabled") {
        if (systemd.says !== undefined) return done(1, systemd.says);
        if (!fs.existsSync(path.join(path.dirname(unit), service!))) return done(4, "not-found\n");
        return systemd.enabled.has(service!) ? done(0, "enabled\n") : done(1, "disabled\n");
      }
      if (what === "enable --now") systemd.enabled.add(service!);
      if (what === "disable --now") systemd.enabled.delete(service!);
      if (input.command === "docker" && input.args[0] === "info") return done(0, engines.images);
      if (input.command === "docker" && input.args[0] === "create") return done(0, "id");
      if (input.command === "docker" && input.args[0] === "cp") {
        const [from, to] = [path.basename(input.args[1]!), input.args[2]!];
        if (REAL === undefined) fs.writeFileSync(to, from);
        else fs.copyFileSync(path.join(REAL, from), to);
      }
      if (/^systemctl --user (?:restart|enable --now) roamspace-storage\.service$/u.test(line)) {
        mine.port = /127\.0\.0\.1:(\d+)/u.exec(fs.readFileSync(unit, "utf8"))![1]!;
        mine.isOn = true;
        if (REAL !== undefined && children.length === 0) startUnit(unit);
      }
      if (line === "systemctl --user disable --now roamspace-storage.service") mine.isOn = false;
      if (line === "systemctl --user is-active roamspace-storage.service") return done(mine.isOn ? 0 : 3);
      if (input.command === "tailscale") {
        if (tailscale === null) return Effect.fail(new ProcessRunner.ProcessError({ command: "tailscale", detail: "is not there" }));
        if (input.args[1] === "status") {
          const host = `${name}.example.ts.net`;
          const web = (tailscale.taken ?? []).map((port) => [`${host}:${port}`, { Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } } }]);
          if (served) web.push([`${host}:${served.at}`, { Handlers: { "/": { Proxy: served.to } } }]);
          return done(0, JSON.stringify({ TCP: Object.fromEntries(web.map(([at]) => [String(at).split(":")[1], { HTTPS: true }])), Web: Object.fromEntries(web) }));
        }
        if (!tailscale.mayServe) return done(1);
        if (input.args.at(-1) === "off") {
          served = undefined;
          return done(0);
        }
        served = { at: Number(/--https=(\d+)/u.exec(line)![1]), to: input.args.at(-1)! };
        tailnet.set(`https://${name}.example.ts.net:${served.at}`, mine);
      }
      return done(0, line.includes("Linger") ? "yes" : "");
    };
    const runner = Layer.effect(
      ProcessRunner.ProcessRunner,
      Effect.map(ProcessRunner.ProcessRunner, (real) => ({
        run: (input: ProcessRunner.ProcessInput) =>
          REAL !== undefined && (input.command.endsWith("/restic") || (REAL === "docker" && input.command === "docker"))
            ? real.run(input)
            : Effect.suspend(() => run(input)),
        show: () => Effect.die("not used"),
      })),
    ).pipe(Layer.provide(ProcessRunner.layer), Layer.provide(NodeServices.layer));
    const web = REAL === undefined ? Layer.succeed(HttpClient.HttpClient, httpOf(mine)) : NodeHttpClient.layerFetch;
    const use = <A, E>(what: (one: WorkspaceMachine.WorkspaceMachine["Service"]) => Effect.Effect<A, E>) =>
      Effect.suspend(() => {
        process.env.HOME = user;
        return WorkspaceMachine.WorkspaceMachine.pipe(
          Effect.flatMap(what),
          Effect.provide(
            WorkspaceMachine.layer({ home }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, web, runner))),
          ),
        );
      });
    const setup = (storage: typeof WorkspaceStorage.Type | null, saveKey: string | null = null) =>
      use((one) => one.setup({ storage, saveKey, login: "", dns: [], taken: [] }));
    const read = (file: string) => JSON.parse(fs.readFileSync(path.join(home, file), "utf8"));
    return { web, home, unit, ran, engines, systemd, use, setup, read, mine, isServed: () => served !== undefined };
  };
  return { machine };
};

it.live("setup changes from Docker to Podman, but not while a workspace runs with Docker", () =>
  Effect.gen(function* () {
    const one = world().machine("one");
    const engine = Effect.map(one.setup(null), () => one.read("machine.json").engine);
    assert.deepStrictEqual(yield* engine, ["docker"]);
    one.engines.hasPodman = true;
    // A second copy of it could start with Podman.
    one.engines.inDocker = "a container";
    assert.deepStrictEqual(yield* engine, ["docker"]);
    one.engines.inDocker = "";
    assert.deepStrictEqual(yield* engine, ["podman"]);
    one.engines.inDocker = "a container";
    assert.deepStrictEqual(yield* engine, ["podman"], "it never goes back");
  }),
);

it.live("without a bucket, the first machine keeps the storage itself, and only it can reach that", () =>
  Effect.gen(function* () {
    const { machine } = world();
    const one = machine("one");
    const first = yield* one.setup(null);
    assert.strictEqual(first.keeps, path.join(one.home, "storage"));
    const [storage, keys] = [one.read("storage.json"), one.read("storage/keys.json")];
    assert.match(storage.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/u);
    assert.include(storage, { own: true, bucket: keys.bucket, secretAccessKey: keys.secretAccessKey });
    const unit = fs.readFileSync(one.unit, "utf8");
    assert.include(unit, `"127.0.0.1:${keys.port}"`);
    assert.include(unit, '"--fsync"');
    assert.notInclude(unit, keys.secretAccessKey);
    for (const file of ["storage/keys.json", "storage/server.env"])
      assert.strictEqual(fs.statSync(path.join(one.home, file)).mode & 0o077, 0, file);

    // A key for saves that are elsewhere.
    const lost = machine("lost");
    assert.include((yield* Effect.flip(lost.setup(null, "k"))).message, "add --storage");
    assert.deepStrictEqual(fs.readdirSync(path.dirname(lost.home)), []);
    // Again, such as for other API keys: nothing changes.
    const again = yield* one.setup(null);
    assert.deepStrictEqual([again.first, again.saveKey], [false, first.saveKey]);
    assert.deepStrictEqual([one.read("storage.json"), one.read("storage/keys.json")], [storage, keys]);
    // Of many that saw the same version, one wins. That keeps a workspace from running twice.
    // Each writes something new, as a claim does: the ETag of the same text is the same again.
    const { records } = yield* Effect.gen(function* () {
      return { records: yield* WorkspaceRecords };
    }).pipe(
      Effect.provide(
        recordsOf(storage).pipe(
          Layer.provide(Layer.mergeAll(NodeCrypto.layer, REAL === undefined ? one.web : NodeHttpClient.layerFetch)),
        ),
      ),
    );
    for (let round = 0; round < 10; round += 1) {
      const race = (etag: string | null) =>
        Effect.map(
          Effect.all(Array.from({ length: 20 }, (_, i) => records.writeShared(`race-${round}`, `${i} after ${etag}`, etag)), { concurrency: "unbounded" }),
          (won) => won.filter(Boolean).length,
        );
      assert.strictEqual(yield* race(null), 1);
      assert.strictEqual(yield* race((yield* records.readShared(`race-${round}`))!.etag), 1);
    }

    // Who has a link can do that one thing. With an address, it is for others.
    if (REAL !== undefined)
      yield* Effect.promise(async () => {
        const [put, get] = await Effect.runPromise(Effect.all([records.objects.link("PUT", "a", 60), records.objects.link("GET", "a", 60)]));
        assert.strictEqual((await fetch(put, { method: "PUT", body: "hello" })).status, 200);
        assert.strictEqual(await (await fetch(get)).text(), "hello");
        assert.strictEqual((await fetch(get.replace("/a?", "/race-0.json?"))).status, 403);
        assert.strictEqual((await fetch(get.split("?")[0]!)).status, 403);
      });

    // After a theft, the server has to take the new key.
    const secretAccessKey = "ab".repeat(32);
    fs.writeFileSync(path.join(one.home, "storage/keys.json"), JSON.stringify({ ...keys, secretAccessKey }));
    if (REAL === undefined) {
      one.ran.length = 0;
      yield* one.setup(null);
      assert.include(one.ran, "systemctl --user restart roamspace-storage.service");
      assert.strictEqual(one.read("storage.json").secretAccessKey, secretAccessKey);
    }

    // It does not change to a bucket, where the ownership records are not.
    const bucket = { ...storage, endpoint: "https://s3.example.com", bucket: "b" };
    delete bucket.own;
    assert.include((yield* Effect.flip(one.setup(bucket))).message, "Changing the storage is not supported");
  }),
);

it.live.skipIf(REAL !== undefined)("after an update, the storage goes on with the server of the new version", () =>
  Effect.gen(function* () {
    const one = world().machine("one");
    yield* one.setup(null);
    const now = fs.readFileSync(one.unit, "utf8");
    const old = now.replace(/versitygw-[\d.]+/u, "versitygw-0.0.1");
    assert.notStrictEqual(old, now);
    fs.writeFileSync(one.unit, old);
    one.ran.length = 0;
    // This machine has no workspaces, and so no other service.
    yield* one.use((it) => it.refresh);
    assert.strictEqual(fs.readFileSync(one.unit, "utf8"), now);
    const restarts = () => one.ran.filter((line) => line.includes(" restart "));
    assert.deepStrictEqual(restarts(), ["systemctl --user restart roamspace-storage.service"]);
    // Nothing changes, so saves do not wait for it again.
    yield* one.use((it) => it.refresh);
    assert.lengthOf(restarts(), 1);
    // The service saves everything as soon as it starts, so the storage goes first.
    fs.writeFileSync(path.join(path.dirname(one.unit), "roamspace.service"), "");
    one.systemd.enabled.add("roamspace.service");
    fs.writeFileSync(one.unit, old);
    one.ran.length = 0;
    yield* one.use((it) => it.refresh);
    assert.deepStrictEqual(restarts(), ["systemctl --user restart roamspace-storage.service", "systemctl --user restart roamspace.service"]);
    // A machine that is not set up has nothing to change.
    yield* world().machine("new").use((it) => it.refresh);
  }),
);

it.live.skipIf(REAL !== undefined)("an update leaves off what the owner switched off, such as on a lost machine that came back", () =>
  Effect.gen(function* () {
    const one = world().machine("one");
    yield* one.setup(null);
    const old = fs.readFileSync(one.unit, "utf8").replace(/versitygw-[\d.]+/u, "versitygw-0.0.1");
    fs.writeFileSync(one.unit, old);
    fs.writeFileSync(path.join(path.dirname(one.unit), "roamspace.service"), "");
    const both = ["roamspace-storage.service", "roamspace.service"];
    for (const on of [[], ["roamspace.service"], ["roamspace-storage.service"]]) {
      one.systemd.enabled = new Set(on);
      one.mine.isOn = false;
      one.ran.length = 0;
      const told = yield* one.use((it) => it.refresh);
      const off = both.filter((name) => !on.includes(name));
      assert.deepStrictEqual(one.ran.filter((line) => / (?:restart|start|enable)\b/u.test(line) && off.some((name) => line.endsWith(` ${name}`))), []);
      assert.strictEqual(one.mine.isOn, on.includes("roamspace-storage.service"));
      assert.deepStrictEqual(told, off);
    }
    const starts = () => one.ran.filter((line) => / (?:restart|start|enable)\b/u.test(line));
    one.systemd.says = "masked-runtime\n";
    one.ran.length = 0;
    assert.deepStrictEqual([yield* one.use((it) => it.refresh), starts()], [both, []]);
    // Who does not know it starts nothing: no answer, an error, or something new.
    one.systemd.enabled = new Set(both);
    for (const [says, breaks] of [["", undefined], ["static\n", undefined], ["not-found\n", undefined], [undefined, "is-enabled roamspace-storage"], [undefined, "is-enabled roamspace.service"]] as const) {
      one.systemd.says = says;
      if (breaks !== undefined) one.systemd.breaks = { at: breaks, how: "fails" };
      one.ran.length = 0;
      const { message } = yield* Effect.flip(one.use((it) => it.refresh));
      assert.match(message, /^Could not find out if roamspace(-storage)?\.service is switched off here, so nothing was started\./u);
      assert.deepStrictEqual(starts(), []);
    }
    one.systemd.says = undefined;
    // Setting it up again switches it on.
    one.systemd.enabled.clear();
    yield* one.setup(null);
    assert.isTrue(one.systemd.enabled.has("roamspace-storage.service"));
  }),
);

it.live.skipIf(REAL !== undefined)("an update installs the storage again if 0.18.1 removed its unit, which it did if that did not restart", () =>
  Effect.gen(function* () {
    const one = world().machine("one");
    yield* one.setup(null);
    const now = fs.readFileSync(one.unit, "utf8");
    // Before version 253, systemd has no word for it.
    for (const says of [undefined, ""]) {
      fs.rmSync(one.unit);
      one.systemd.enabled.clear();
      one.systemd.says = says;
      one.mine.isOn = false;
      assert.deepStrictEqual(yield* one.use((it) => it.refresh), []);
      assert.isTrue(one.mine.isOn);
      assert.strictEqual(fs.readFileSync(one.unit, "utf8"), now);
    }
  }),
);

it.live.skipIf(REAL !== undefined)("an update of the storage that broke off is finished by the next one", () =>
  Effect.gen(function* () {
    const one = world().machine("one");
    yield* one.setup(null);
    const now = fs.readFileSync(one.unit, "utf8");
    const settings = path.join(one.home, "storage/server.env");
    const restart = "systemctl --user restart roamspace-storage.service";
    const changes = {
      "a new server": () => fs.writeFileSync(one.unit, now.replace(/versitygw-[\d.]+/u, "versitygw-0.0.1")),
      "new settings": () => fs.writeFileSync(settings, "old"),
    };
    for (const [what, change] of Object.entries(changes))
      for (const [at, how] of [["daemon-reload", "stops"], ["daemon-reload", "fails"], [restart, "fails"], [restart, "stops"]] as const) {
        change();
        one.systemd.breaks = { at, how };
        yield* Effect.exit(one.use((it) => it.refresh));
        assert.isUndefined(one.systemd.breaks, "it got that far");
        one.ran.length = 0;
        yield* one.use((it) => it.refresh);
        assert.include(one.ran, restart, `${what}, and ${at} ${how}`);
        assert.strictEqual(fs.readFileSync(one.unit, "utf8"), now);
        one.ran.length = 0;
        yield* one.use((it) => it.refresh);
        assert.notInclude(one.ran, restart, "that was enough");
      }
  }),
);

it.live.skipIf(REAL !== undefined)("roamspace doctor looks at each disk for what this machine has on it", () =>
  Effect.gen(function* () {
    // It asks for the time.
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const one = world().machine("one");
    yield* one.setup(null);
    const look = Effect.map(one.use((it) => it.facts), ({ disks, unseen }) => ({ has: disks.map(({ has }) => has), at: disks.map(({ at }) => at), unseen }));
    // The engine does not answer, which is a finding of its own.
    assert.deepInclude(yield* look, { has: [["workspaces", "saves", "settings"]], unseen: [] });
    one.engines.images = folder;
    assert.deepStrictEqual((yield* look).has, [["workspaces", "saves", "images", "settings"]]);
    // Its data on another disk.
    fs.rmSync(path.join(one.home, "storage/data"), { recursive: true });
    fs.symlinkSync("/proc", path.join(one.home, "storage/data"));
    one.engines.images = path.join(folder, "gone");
    const seen = yield* look;
    assert.deepStrictEqual(seen.has, [["workspaces", "settings"], ["saves"]]);
    assert.strictEqual(seen.at[1], "/proc");
    assert.strictEqual(seen.unseen[0]!.has, "images");
    assert.include(seen.unseen[0]!.why, one.engines.images);
    // It only lends, so no workspace needs room.
    fs.writeFileSync(path.join(one.home, "lending.json"), JSON.stringify({ address: "100.64.0.1" }));
    assert.deepStrictEqual((yield* look).has, [["saves"], ["settings"]]);
  }).pipe(Effect.scoped),
);

it.live.skipIf(REAL !== undefined)("other machines get an address on the tailnet, which takes nobody's place", () =>
  Effect.gen(function* () {
    const { machine } = world();
    const [one, two] = [machine("one", { mayServe: true, taken: [443, 8443] }), machine("two")];
    yield* one.setup(null);
    const invite = yield* one.use((it) => it.invite("two", false));
    assert.strictEqual(invite.storage.endpoint, "https://one.example.ts.net:10000");
    assert.isTrue(invite.storage.own);
    assert.isUndefined(invite.storage.address);
    // It keeps its own way, so its saves do not need Tailscale. What it gives to others has the address.
    assert.match(one.read("storage.json").endpoint, /^http:\/\/127/u);
    assert.strictEqual(one.read("storage.json").address, invite.storage.endpoint);
    const { objects } = yield* WorkspaceRecords.pipe(
      Effect.provide(recordsOf(one.read("storage.json")).pipe(Layer.provide(Layer.mergeAll(NodeCrypto.layer, one.web)))),
    );
    assert.isTrue((yield* objects.link("PUT", "a", 60)).startsWith(`${invite.storage.endpoint}/`));
    yield* one.use((it) => it.invite("two", false));
    assert.lengthOf(one.ran.filter((line) => line.startsWith("tailscale serve --bg")), 1);

    assert.isNull((yield* two.setup(invite.storage, invite.saveKey)).keeps);
    assert.strictEqual(two.read("storage.json").endpoint, invite.storage.endpoint);
    assert.isFalse(fs.existsSync(two.unit));
    // Without a bucket, a machine that was added stays with what it has.
    assert.isNull((yield* two.setup(null)).keeps);
    assert.isFalse(fs.existsSync(path.join(two.home, "storage")));
  }),
);

it.live.skipIf(REAL !== undefined)("if Tailscale is missing or refuses, it says what to do", () =>
  Effect.gen(function* () {
    const { machine } = world();
    for (const [name, tailscale, why] of [
      ["none", null, "which does not work here"],
      ["refuses", { mayServe: false }, "sudo tailscale serve --bg --https=8443 http://127.0.0.1:"],
      ["full", { mayServe: true, taken: [8443, 10000, 8444, 8445, 8446] }, "already serves something else"],
    ] as const) {
      const one = machine(name, tailscale === null ? null : { ...tailscale, taken: [...("taken" in tailscale ? tailscale.taken : [])] });
      yield* one.setup(null);
      assert.include((yield* Effect.flip(one.use((it) => it.invite("two", false)))).message, why);
    }
  }),
);

it.live.skipIf(REAL !== undefined)("the storage can move, and the machine that had it never decides with its old copy", () =>
  Effect.gen(function* () {
    const { machine } = world();
    const [one, two] = [machine("one"), machine("two")];
    const { saveKey } = yield* one.setup(null);
    const invite = yield* one.use((it) => it.invite("two", false));
    yield* two.setup(invite.storage, saveKey);
    // Whoever tries before the copy is whole gets no empty storage in its place.
    fs.cpSync(path.join(one.home, "storage/keys.json"), path.join(two.home, "storage/keys.json"));
    assert.include((yield* Effect.flip(two.setup(null))).message, "is not complete");
    // A copy of the folder is all it takes.
    fs.cpSync(path.join(one.home, "storage"), path.join(two.home, "storage"), { recursive: true });
    assert.strictEqual((yield* two.setup(null)).keeps, path.join(two.home, "storage"));
    assert.match(two.read("storage.json").endpoint, /^http:\/\/127/u);

    const back = yield* two.use((it) => it.invite("one", false));
    assert.strictEqual(back.storage.endpoint, "https://two.example.ts.net:8443");
    // Not before it reaches the new one.
    yield* Effect.flip(one.setup({ ...back.storage, endpoint: "https://nowhere.example.ts.net" }, saveKey));
    assert.isTrue(fs.existsSync(path.join(one.home, "storage")));
    assert.isNull((yield* one.setup(back.storage, saveKey)).keeps);
    assert.include(one.ran, "systemctl --user disable --now roamspace-storage.service");
    assert.isFalse(fs.existsSync(path.join(one.home, "storage")));
    assert.deepStrictEqual([one.mine.isOn, one.isServed()], [false, false]);
    assert.lengthOf(fs.readdirSync(one.home).filter((name) => name.startsWith("storage-until-")), 1);
    assert.isNull((yield* one.setup(null)).keeps);
    assert.strictEqual(one.read("storage.json").endpoint, back.storage.endpoint);
  }),
);

it.live.skipIf(REAL !== undefined)("the machine with the storage keeps it when another one adds it", () =>
  Effect.gen(function* () {
    const { machine } = world();
    const [one, two] = [machine("one"), machine("two")];
    yield* one.setup(null);
    const invite = yield* one.use((it) => it.invite("two", false));
    yield* two.setup(invite.storage, invite.saveKey);
    const before = one.read("storage.json");
    const back = yield* two.use((it) => it.invite("one", false));
    assert.strictEqual((yield* one.setup(back.storage, back.saveKey)).keeps, path.join(one.home, "storage"));
    assert.deepStrictEqual(one.read("storage.json"), before);
    assert.isTrue(one.mine.isOn);
  }),
);

it.live.skipIf(REAL !== undefined)("whoever has a bucket keeps it, also without naming it again", () =>
  Effect.gen(function* () {
    const { machine } = world();
    const [one, two] = [machine("one"), machine("two")];
    yield* one.setup(null);
    const { storage } = yield* one.use((it) => it.invite("two", false));
    const { own, ...bucket } = storage;
    yield* two.setup(bucket);
    assert.isNull((yield* two.setup(null)).keeps);
    assert.deepStrictEqual(two.read("storage.json"), bucket);
    assert.isNull(yield* two.use((it) => it.notPublic));
    assert.lengthOf(two.ran.filter((line) => line.startsWith("tailscale")), 0);
    assert.isFalse(fs.existsSync(two.unit));
  }),
);

it("reads what Tailscale serves", () => {
  assert.deepStrictEqual(readServe("", 7171), { address: undefined, isFunnel: false, free: 8443 });
  const web = (host: string, Proxy: string) => ({ [host]: { Handlers: { "/": { Proxy } } } });
  const status = { TCP: { "443": { HTTPS: true }, "8443": {} }, Web: web("a.b.ts.net:443", "http://127.0.0.1:7171") };
  assert.deepStrictEqual(readServe(JSON.stringify(status), 7171), { address: "https://a.b.ts.net", isFunnel: false, free: 10000 });
  assert.isUndefined(readServe(JSON.stringify(status), 7172).address);
  // For another port of the same name, it says nothing about this one.
  const on = (at: string) => readServe(JSON.stringify({ ...status, AllowFunnel: { [at]: true } }), 7171).isFunnel;
  assert.deepStrictEqual([on("a.b.ts.net:443"), on("a.b.ts.net:8443")], [true, false]);
});

it("is on the internet as soon as one public address answers as the storage does", async () => {
  const none = () => Promise.reject(new Error("ENOTFOUND"));
  const some = async () => ["1", "2", "3"];
  const ask = (answers: Record<string, number>) => async (host: string) => answers[host];
  const is = (lookups: ReadonlyArray<() => Promise<string[]>>, answers: Record<string, number>) =>
    isOnInternet("https://a.b.ts.net:8443", { lookups, ask: ask(answers) });
  // What was seen in the first minutes after Funnel was turned on.
  assert.isTrue(await is([none, some], { "2": 403 }));
  assert.isFalse(await is([none, none], { "2": 403 }));
  assert.isFalse(await is([some, some], {}));
  assert.isFalse(await is([some, some], { "1": 200 }));
});
