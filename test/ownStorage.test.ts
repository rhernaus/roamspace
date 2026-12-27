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
import { AwsV4Signer } from "aws4fetch";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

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

type Store = { isOn: boolean; port?: string; secret?: string; readonly objects: Map<string, { text: string; etag: string }> };

/** Whether a request has the signature that this secret gives. */
const isSigned = async (url: string, method: string, headers: Readonly<Record<string, string>>, secretAccessKey: string) => {
  const [, accessKeyId, names] = /Credential=(\w+)\/.*SignedHeaders=([^,]+)/u.exec(headers.authorization ?? "") ?? [];
  if (accessKeyId === undefined) return false;
  const signed = Object.fromEntries(names!.split(";").flatMap((name) => (name === "host" ? [] : [[name, headers[name]!]])));
  const again = await new AwsV4Signer({ url, method, headers: signed, accessKeyId, secretAccessKey, service: "s3", region: "us-east-1", datetime: headers["x-amz-date"]! }).sign();
  return again.headers.get("authorization") === headers.authorization;
};

/** All machines of one owner, with one tailnet. The storage behind each address is that of the machine that has it. */
const world = () => {
  const tailnet = new Map<string, Store>();
  const httpOf = (mine: Store) => HttpClient.make((asked) =>
    Effect.promise(async () => {
      const url = new URL(asked.url);
      const reply = (status: number, text = "", etag = "") =>
        HttpClientResponse.fromWeb(asked, new Response([204, 304].includes(status) ? null : text, { status, headers: { etag } }));
      const at = url.hostname === "127.0.0.1" ? (url.port === mine.port ? mine : undefined) : tailnet.get(url.origin);
      if (at?.isOn !== true) return reply(503);
      if (!(await isSigned(asked.url, asked.method, asked.headers, at.secret!))) return reply(403);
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
    const engines = { hasPodman: false, inDocker: "" };
    let served: { at: number; to: string } | undefined;
    const run = (input: ProcessRunner.ProcessInput) => {
      const line = [input.command, ...input.args].join(" ");
      ran.push(line);
      const done = (code: number, stdout = "") => Effect.succeed({ code, stdout, stderr: "" });
      if (input.command === "podman" && !engines.hasPodman) return done(127);
      // What `setup` asks before it changes the engine, with a shell that looks at the answer.
      if (input.command === "sh" && input.args.includes("label=roamspace")) return done(engines.inDocker === "" ? 0 : 1);
      if (input.command === "docker" && input.args[0] === "create") return done(0, "id");
      if (input.command === "docker" && input.args[0] === "cp") {
        const [from, to] = [path.basename(input.args[1]!), input.args[2]!];
        if (REAL === undefined) fs.writeFileSync(to, from);
        else fs.copyFileSync(path.join(REAL, from), to);
      }
      if (/^systemctl --user (?:restart|enable --now) roamspace-storage\.service$/u.test(line)) {
        mine.port = /127\.0\.0\.1:(\d+)/u.exec(fs.readFileSync(unit, "utf8"))![1]!;
        mine.secret = /ROOT_SECRET_KEY=(.*)/u.exec(fs.readFileSync(path.join(home, "storage/server.env"), "utf8"))![1]!;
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
    return { web, home, unit, ran, engines, use, setup, read, mine, isServed: () => served !== undefined };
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

it.live.skipIf(REAL !== undefined)("only a new setup begins with a choice of old saves to delete", () =>
  Effect.gen(function* () {
    const { machine } = world();
    const [one, two] = [machine("one"), machine("two")];
    const keep = one.use((it) => Effect.flatMap(it.policy, ({ read }) => read));
    const { saveKey } = yield* one.setup(null);
    assert.deepStrictEqual(yield* keep, { days: 2, daily: 30, monthly: 12 });
    // As if it was set up with an older version, which left no choice.
    const [choice] = [...one.mine.objects.keys()].filter((key) => key.endsWith("/keep.json"));
    assert.isTrue(one.mine.objects.delete(choice!));
    yield* one.setup(null);
    const invite = yield* one.use((it) => it.invite("two", false));
    yield* two.setup(invite.storage, saveKey);
    assert.isNull(yield* keep);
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
    fs.writeFileSync(path.join(path.dirname(one.unit), "roamspace.service"), "");
    yield* one.use((it) => it.refresh);
    assert.strictEqual(restarts().at(-1), "systemctl --user restart roamspace.service");
    // A machine that is not set up has nothing to change.
    yield* world().machine("new").use((it) => it.refresh);
  }),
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

it.live.skipIf(REAL !== undefined)("on a new machine, a copy of the storage only opens with its own save key", () =>
  Effect.gen(function* () {
    const { machine } = world();
    const [one, two] = [machine("one"), machine("two")];
    const { saveKey } = yield* one.setup(null);
    fs.cpSync(path.join(one.home, "storage"), path.join(two.home, "storage"), { recursive: true });
    const key = path.join(two.home, "save.key");
    assert.include((yield* Effect.flip(two.setup(null))).message, "--save-key <file>");
    assert.isFalse(fs.existsSync(key), "a new key would be in the way of the right one");
    // As setup left it before 0.20. The storage is the only copy, so nobody may be told to remove its folder.
    fs.writeFileSync(key, "another");
    assert.include((yield* Effect.flip(two.setup(null, saveKey))).message, `${key} holds another save key.`);
    fs.rmSync(key);
    assert.strictEqual((yield* two.setup(null, saveKey)).keeps, path.join(two.home, "storage"));
    assert.strictEqual((yield* two.setup(null)).saveKey, saveKey);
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

it.live.skipIf(REAL !== undefined)("a removed machine has no access anymore, and the others do as soon as they have the new key", () =>
  Effect.gen(function* () {
    const { machine } = world();
    const [one, two, off, gone] = [machine("one"), machine("two"), machine("off"), machine("gone")];
    yield* one.setup(null);
    const add = (other: typeof two) =>
      Effect.flatMap(one.use((it) => it.invite("other", false)), ({ storage, saveKey }) => other.setup(storage, saveKey));
    for (const other of [two, off, gone]) yield* add(other);
    yield* one.use((it) => it.addPeer("gone", { target: "gone", command: "roamspace" }));
    /** Whether it can write in the storage, with what it has. */
    const canSave = (other: typeof two) =>
      WorkspaceRecords.pipe(
        Effect.flatMap(({ objects }) => objects.write("a", "b")),
        Effect.provide(recordsOf(other.read("storage.json")).pipe(Layer.provide(Layer.mergeAll(NodeCrypto.layer, other.web)))),
        Effect.match({ onSuccess: () => true, onFailure: (error) => (error.rejected ? false : assert.fail(error.message)) }),
      );
    const all = Effect.forEach([one, two, off, gone], canSave);
    assert.deepStrictEqual(yield* all, [true, true, true, true]);
    const { address } = one.read("storage.json");

    yield* one.use((it) => it.replaceKey(null));
    yield* one.use((it) => it.forgetMachine("gone"));
    assert.deepStrictEqual(yield* all, [true, false, false, false]);
    assert.deepStrictEqual(one.read("machines.json"), {});
    assert.strictEqual(one.read("storage.json").address, address);
    yield* add(two);
    assert.deepStrictEqual(yield* all, [true, true, false, false]);
    // It was off, and its owner adds it later.
    yield* add(off);
    assert.deepStrictEqual(yield* all, [true, true, true, false]);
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
