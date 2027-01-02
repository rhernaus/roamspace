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
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import { acquireLock } from "../src/lock.ts";
import * as WorkspaceMachine from "../src/Machine.ts";
import { isOnInternet, readServe } from "../src/ownStorage.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import { layer as recordsOf, WorkspaceRecords, WorkspaceStorage } from "../src/Records.ts";
import { bytesOf, inFolder, textIn } from "./storage.ts";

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

/** `data` is a folder with a folder for each bucket, as versitygw has it. */
type Store = { isOn: boolean; port?: string; secret?: string; data: string };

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
  /** After this many requests, all machines have no access to any storage, as if the one who asks was killed there. */
  const cut = { left: Infinity };
  const tailnet = new Map<string, Store>();
  /** One of a provider. */
  const bucketAt = (name: string) => {
    const data = path.join(folder, name);
    fs.mkdirSync(path.join(data, "b"), { recursive: true });
    tailnet.set(`https://${name}.example.com`, { isOn: true, secret: "s", data });
    return { endpoint: `https://${name}.example.com`, bucket: "b", prefix: "home", region: "us-east-1", accessKeyId: "id", secretAccessKey: "s" };
  };
  const httpOf = (mine: Store, copies: ReadonlyArray<Store>) => HttpClient.make((asked) => {
    const url = new URL(asked.url);
    // Nothing listens there.
    if (url.hostname === "127.0.0.1" && ![mine, ...copies].some((one) => one.port === url.port))
      return Effect.fail(new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request: asked }) }));
    return Effect.promise(async () => {
      const reply = (status: number, text = "", etag = "") =>
        HttpClientResponse.fromWeb(asked, new Response([204, 304].includes(status) ? null : text, { status, headers: { etag } }));
      const at = url.hostname === "127.0.0.1" ? [...copies, mine].find((one) => one.isOn && one.port === url.port) : tailnet.get(url.origin);
      if ((cut.left -= 1) < 0) return reply(403);
      if (at?.isOn !== true) return reply(503);
      if (!(await isSigned(asked.url, asked.method, asked.headers, at.secret!))) return reply(403);
      const [, bucket, key] = /^\/([^/]+)\/?(.*)$/u.exec(decodeURIComponent(url.pathname))!;
      const root = path.join(at.data, bucket!);
      if (!fs.existsSync(root)) return reply(404);
      const store = inFolder(root);
      if (url.searchParams.has("list-type")) {
        const [prefix, isFlat] = [url.searchParams.get("prefix")!, url.searchParams.has("delimiter")];
        const all = [...store.keys()].filter((one) => one.startsWith(prefix));
        const folderOf = (one: string) => (isFlat && one.includes("/", prefix.length) ? one.slice(0, one.indexOf("/", prefix.length) + 1) : undefined);
        const files = all.filter((one) => folderOf(one) === undefined).map((one) => `<Contents><Key>${one}</Key><Size>${store.get(one)!.length}</Size></Contents>`);
        return reply(200, [...files, ...[...new Set(all.flatMap((one) => folderOf(one) ?? []))].map((one) => `<CommonPrefixes><Prefix>${one}</Prefix></CommonPrefixes>`)].join(""));
      }
      const now = store.get(key!);
      const etag = now && `"${NodeCryptoCore.createHash("md5").update(now).digest("hex")}"`;
      if (asked.method === "GET") return now ? HttpClientResponse.fromWeb(asked, new Response(new Uint8Array(now), { headers: { etag: etag! } })) : reply(404);
      if (asked.method === "DELETE") return store.delete(key!), reply(204);
      const { "if-match": match, "if-none-match": none } = asked.headers;
      if ((none === "*" && now) || (match !== undefined && match !== etag)) return reply(412);
      store.set(key!, asked.body._tag === "Uint8Array" ? asked.body.body : new Uint8Array());
      return reply(200);
    });
  });
  const machine = (name: string, tailscale: { mayServe: boolean; taken?: number[] } | null = { mayServe: true }) => {
    const user = path.join(folder, name);
    const home = path.join(user, ".roamspace");
    fs.mkdirSync(user, { recursive: true });
    const unit = path.join(user, ".config/systemd/user/roamspace-storage.service");
    const ran: string[] = [];
    const mine: Store = { isOn: false, data: path.join(home, "storage/data") };
    /** The servers that run while a second copy is made. */
    const copies: Store[] = [];
    /** This machine has Docker, and in one test Podman later. */
    const engines = { hasPodman: false, inDocker: "" };
    /** Whether the service runs what runs now. Then its restart ends that. */
    const service = { isIt: false };
    let isStarted = false;
    let served: { at: number; to: string } | undefined;
    const run = (input: ProcessRunner.ProcessInput) => {
      const line = [input.command, ...input.args].join(" ");
      ran.push(line);
      const done = (code: number, stdout = "") => Effect.succeed({ code, stdout, stderr: "" });
      if (input.command === "podman" && !engines.hasPodman) return done(127);
      // What `setup` asks before it changes the engine, with a shell that looks at the answer.
      if (input.command === "sh" && input.args.includes("label=roamspace")) return done(engines.inDocker === "" ? 0 : 1);
      if (input.command.includes("versitygw-")) {
        const [data, copy] = [input.args.at(-1)!, { isOn: true, port: /127\.0\.0\.1:(\d+)/u.exec(line)![1]!, secret: input.env!.ROOT_SECRET_KEY! }];
        if (data.includes("/usb/")) return Effect.succeed({ code: 1, stdout: "", stderr: "xattrs are not supported on this filesystem" });
        const store = { ...copy, data };
        return Effect.andThen(Effect.sync(() => copies.push(store)), Effect.never).pipe(Effect.onInterrupt(() => Effect.sync(() => void (store.isOn = false))));
      }
      // The saves that are there, the oldest first.
      if (input.command.includes("restic-") && input.args.includes("snapshots")) {
        const [, origin, at] = /^s3:(https:\/\/[^/]+)\/(.*)$/u.exec(input.env!.RESTIC_REPOSITORY!)!;
        const its = path.join(tailnet.get(origin!)!.data, at!, "snapshots");
        const times = fs.existsSync(its) ? fs.readdirSync(its).map((id) => ({ id, time: fs.readFileSync(path.join(its, id), "utf8").split(" ")[0] })) : [];
        return done(0, JSON.stringify(times.sort((a, b) => a.time!.localeCompare(b.time!))));
      }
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
        if (REAL !== undefined && !isStarted) startUnit(unit);
        isStarted = true;
      }
      if (line === "systemctl --user disable --now roamspace-storage.service") mine.isOn = false;
      if (line === "systemctl --user restart roamspace.service" && service.isIt) return Effect.interrupt;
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
          REAL !== undefined && (/\/(?:restic|versitygw)-[\d.]+$/u.test(input.command) || (REAL === "docker" && input.command === "docker"))
            ? real.run(input)
            : Effect.suspend(() => run(input)),
        show: () => Effect.die("not used"),
      })),
    ).pipe(Layer.provide(ProcessRunner.layer), Layer.provide(NodeServices.layer));
    const web = REAL === undefined ? Layer.succeed(HttpClient.HttpClient, httpOf(mine, copies)) : NodeHttpClient.layerFetch;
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
    const setup = (storage: typeof WorkspaceStorage.Type | null, saveKey: string | null = null, folder?: string) =>
      use((one) => one.setup({ storage, saveKey, login: "", dns: [], taken: [], ...(folder === undefined ? {} : { folder }) }));
    const read = (file: string) => JSON.parse(fs.readFileSync(path.join(home, file), "utf8"));
    /** The objects in its storage. */
    const objects = () => inFolder(path.join(mine.data, read("storage/keys.json").bucket));
    return { web, home, unit, ran, engines, service, use, setup, read, mine, objects, isServed: () => served !== undefined };
  };
  return { machine, bucketAt, cut, tailnet };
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
    const objects = one.objects();
    assert.isDefined(objects.get("home/settings/keep.json"));
    objects.delete("home/settings/keep.json");
    yield* one.setup(null);
    const invite = yield* one.use((it) => it.invite("two", false));
    yield* two.setup(invite.storage, saveKey);
    assert.isNull(yield* keep);
  }),
);

it.live.skipIf(REAL !== undefined)("roamspace doctor looks at the disk of the storage, where that is, and a provider cannot be used while nobody outside reaches it", () =>
  Effect.gen(function* () {
    const { machine } = world();
    const [one, two] = [machine("one"), machine("two")];
    const { saveKey } = yield* one.setup(null);
    yield* two.setup((yield* one.use((it) => it.invite("two", false))).storage, saveKey);
    const has = (it: typeof one) => Effect.map(it.use(({ facts }) => facts), ({ disks }) => disks.flatMap((disk) => disk.has));
    assert.include(yield* has(one), "storage");
    assert.notInclude(yield* has(two), "storage");

    fs.writeFileSync(path.join(one.home, "clouds.json"), JSON.stringify({ hetzner: { key: "k", region: "fsn1" } }));
    const asked = { name: "demo", cloud: "hetzner", size: "cx22", hours: 1, idleMinutes: 15, tell: () => Effect.void };
    assert.match(
      (yield* Effect.flip(one.use((it) => it.burst(asked)))).message,
      /^A rented machine has to report to your storage\. Your storage cannot be reached from the internet\. To change that, run this on \S+:\n {2}sudo tailscale funnel --bg --https=\d+ http:\/\/127\.0\.0\.1:\d+$/u,
    );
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
    assert.include((yield* Effect.flip(one.setup(bucket))).message, "Nothing changed.");
    assert.strictEqual(one.read("storage.json").bucket, storage.bucket);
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
    // Before 0.27.0, a machine that only keeps the storage had no other service. It needs one to say to the others how it is.
    yield* one.use((it) => it.refresh);
    assert.isTrue(fs.existsSync(path.join(path.dirname(one.unit), "roamspace.service")));
    assert.strictEqual(fs.readFileSync(one.unit, "utf8"), now);
    const restarts = () => one.ran.filter((line) => line.includes(" restart "));
    const both = ["roamspace-storage", "roamspace"].map((name) => `systemctl --user restart ${name}.service`);
    assert.deepStrictEqual(restarts(), both);
    // The storage does not change, so saves do not wait for it again.
    yield* one.use((it) => it.refresh);
    assert.deepStrictEqual(restarts(), [...both, both[1]]);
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
    const mine = path.join(two.home, "storage");
    assert.include((yield* Effect.flip(two.setup(null, null, mine))).message, "is not complete");
    // A copy of the folder is all it takes.
    fs.cpSync(path.join(one.home, "storage"), mine, { recursive: true });
    assert.isNull((yield* two.setup(null)).keeps, "only if someone names the folder");
    assert.strictEqual((yield* two.setup(null, null, mine)).keeps, mine);
    assert.match(two.read("storage.json").endpoint, /^http:\/\/127/u);

    const back = yield* two.use((it) => it.invite("one", false));
    assert.strictEqual(back.storage.endpoint, "https://two.example.ts.net:8443");
    // Not before it reaches the new one.
    yield* Effect.flip(one.setup({ ...back.storage, endpoint: "https://nowhere.example.ts.net" }, saveKey));
    assert.isTrue(fs.existsSync(path.join(one.home, "storage")));
    assert.isNull((yield* one.setup(back.storage, saveKey)).keeps);
    yield* one.use((it) => it.follow);
    assert.include(textIn(one.objects(), "home/moved.json"), "sealed");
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

    const said = { at: 1, version: "0.27.0", problems: [], waits: [] };
    one.objects().set("home/machines.json", bytesOf(JSON.stringify({ gone: said, two: said })));
    yield* one.use((it) => it.replaceKey(null));
    yield* one.use((it) => it.forgetMachine("gone"));
    assert.deepStrictEqual(yield* one.use((it) => it.said), { two: said });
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
    const { saveKey } = yield* one.setup(null);
    const { storage } = yield* one.use((it) => it.invite("two", false));
    const { own, ...bucket } = storage;
    yield* two.setup(bucket, saveKey);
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

type Machine = ReturnType<ReturnType<typeof world>["machine"]>;
const recordsAt = (one: Machine) =>
  WorkspaceRecords.pipe(Effect.provide(recordsOf(one.read("storage.json")).pipe(Layer.provide(Layer.mergeAll(NodeCrypto.layer, one.web)))));
/** A workspace with one save. Not written in the folder itself: the server keeps more of each file. */
const makeWorkspace = Effect.fnUntraced(function* (one: Machine, name: string) {
  const { write } = (yield* recordsAt(one)).files;
  const text = `${name} ${NodeCryptoCore.randomUUID()}`;
  const [id, workspace] = [NodeCryptoCore.createHash("sha256").update(text).digest("hex"), NodeCryptoCore.randomUUID()];
  yield* write(`saves-${workspace}/config`, bytesOf("config"));
  yield* write(`saves-${workspace}/snapshots/${id}`, bytesOf(text));
  yield* write(`workspaces/${name}.json`, bytesOf(JSON.stringify({ version: 2, workspace, epoch: 1, claim: "c", machine: "m", image: "i:1", state: "saved", snapshot: id, savedAt: null })));
});

it.live("a second copy in a folder is made with a key of its own, and gets only what is new", () =>
  Effect.gen(function* () {
    const one = world().machine("one");
    yield* one.setup(null);
    yield* makeWorkspace(one, "demo");
    const to = { folder: path.join(folder, "disk", "roamspace") };
    const copy = (every?: "hour" | "night") => one.use((it) => it.copy("usb", { to, ...(every === undefined ? {} : { every }) }));
    assert.include((yield* Effect.flip(copy())).message, `There is no folder ${path.join(folder, "disk")}. Is its disk connected?`);
    fs.mkdirSync(path.join(folder, "disk"));
    fs.writeFileSync(path.join(folder, "disk", "photo"), "");
    assert.include((yield* Effect.flip(one.use((it) => it.copy("second", { to: { folder: path.join(folder, "disk") }, every: "never" })))).message, "has other files. Name a new folder in it.");
    const link = path.join(folder, "link");
    fs.symlinkSync(path.join(one.home, "storage"), link);
    const keys = one.read("storage/keys.json");
    assert.include((yield* Effect.flip(one.use((it) => it.copy("second", { to: { folder: link }, every: "never" })))).message, "is the storage itself");
    assert.deepStrictEqual(one.read("storage/keys.json"), keys);
    assert.deepStrictEqual(yield* one.use((it) => it.ownCopies), {});

    const first = yield* copy();
    assert.deepInclude(first, { workspaces: 1, problem: null, every: "night", by: os.hostname(), place: to.folder });
    const theirs = () => JSON.parse(fs.readFileSync(path.join(to.folder, "keys.json"), "utf8"));
    const before = theirs();
    assert.strictEqual(before.bucket, keys.bucket);
    assert.notStrictEqual(before.secretAccessKey, keys.secretAccessKey);
    assert.notStrictEqual(before.port, keys.port);
    const [source, target] = [one.objects(), inFolder(path.join(to.folder, "data", keys.bucket))];
    for (const key of source.keys()) if (!key.endsWith("/copies.json")) assert.deepStrictEqual(target.get(key), source.get(key), key);
    yield* makeWorkspace(one, "site");
    const next = yield* copy("hour");
    assert.deepInclude(next, { workspaces: 2, every: "hour" });
    assert.isBelow(next.added, next.size);
    assert.notStrictEqual(theirs().secretAccessKey, before.secretAccessKey);
    // All machines know of it. By its name, it goes there again, and each hour still.
    assert.deepStrictEqual(yield* one.use((it) => it.copies), { usb: { place: to.folder, every: "hour", by: os.hostname(), until: next.until, problem: null, saved: next.saved } });
    assert.strictEqual((yield* one.use((it) => it.copy("usb"))).every, "hour");

    // Its disk is away. That fills no other disk.
    fs.renameSync(to.folder, `${to.folder}-away`);
    assert.include((yield* Effect.flip(one.use((it) => it.copy("usb")))).message, `${to.folder} is not there. Is its disk connected?`);
    assert.isFalse(fs.existsSync(to.folder));
    const { problem, until } = (yield* one.use((it) => it.copies)).usb!;
    assert.include(problem, "Is its disk connected?");
    assert.isAbove(until!, next.until);
    // `machine remove` makes new keys, and says nothing about that disk.
    if (REAL === undefined) yield* one.use((it) => it.replaceKey(null));
    assert.strictEqual((yield* one.use((it) => it.ownCopies)).usb!.every, "hour");
    assert.strictEqual(yield* one.use((it) => it.removeCopy("usb")), to.folder);
    assert.deepStrictEqual(yield* one.use((it) => it.copies), {});
    assert.deepStrictEqual(yield* one.use((it) => it.ownCopies), {});
  }),
);

it.live.skipIf(REAL !== undefined)("each copy has its own place, time and workspaces, and another machine can take one over", () =>
  Effect.gen(function* () {
    const { machine, bucketAt } = world();
    const [one, two] = [machine("one"), machine("two")];
    const { saveKey } = yield* one.setup(null);
    yield* two.setup((yield* one.use((it) => it.invite("two", false))).storage, saveKey);
    for (const name of ["demo", "site"]) yield* makeWorkspace(one, name);
    // In this test, both have the name of this computer.
    fs.writeFileSync(path.join(two.home, "machine.json"), JSON.stringify({ ...two.read("machine.json"), name: "two" }));
    const [nas, usb] = [{ storage: bucketAt("nas") }, { folder: path.join(folder, "disk") }];
    const failure = (by: Machine, ...asked: Parameters<WorkspaceMachine.WorkspaceMachine["Service"]["copy"]>) => Effect.map(Effect.flip(by.use((it) => it.copy(...asked))), ({ message }) => message);
    assert.strictEqual(yield* failure(one, "nas"), "There is no copy named nas. You have none.");
    assert.strictEqual(yield* failure(one, "nas", { to: nas, only: ["demo", "dmeo"] }), "There is no workspace named dmeo. You have: demo, site.");
    yield* one.use((it) => it.copy("nas", { to: nas, every: "hour", only: ["demo"] }));
    yield* one.use((it) => it.copy("usb", { to: usb }));
    const inNas = inFolder(path.join(folder, "nas/b/home"));
    assert.deepStrictEqual([textIn(inNas, "workspaces/demo.json") !== undefined, textIn(inNas, "workspaces/site.json")], [true, undefined]);
    const about = Effect.map(one.use((it) => it.copies), (all) => Object.entries(all).map(([name, { by, every, only }]) => [name, by === "two" ? by : "one", every, only]));
    assert.deepStrictEqual(yield* about, [["nas", "one", "hour", ["demo"]], ["usb", "one", "night", undefined]]);
    // One change leaves the other choices as they are, and also counts if the copy fails.
    yield* one.use((it) => it.copy("usb", { every: "never" }));
    yield* one.use((it) => it.copy("nas", { only: null }));
    assert.deepStrictEqual(yield* about, [["nas", "one", "hour", undefined], ["usb", "one", "never", undefined]]);

    // While it is being made, a change is kept too.
    const done = yield* Effect.promise(() => acquireLock(path.join(one.home, "copies/nas.json")));
    assert.strictEqual(yield* failure(one, "nas"), "This machine makes that copy now already. Try again when it is done.");
    assert.include(yield* failure(one, "nas", { only: ["site"] }), "Your change is kept");
    done();
    assert.deepInclude(yield* one.use((it) => it.copy("nas")), { workspaces: 1, problem: null, only: ["site"] });
    yield* one.use((it) => it.copy("nas", { only: null }));
    // A name or a place that is in use already.
    assert.include(yield* failure(one, "usb", { to: { folder: path.join(folder, "other") } }), `usb is the copy in ${usb.folder} already`);
    assert.include(yield* failure(one, "again", { to: nas }), "b at nas.example.com has the copy nas already.");
    assert.include(yield* failure(two, "nas"), "makes the copy nas. Run this there.");
    assert.include((yield* Effect.flip(two.use((it) => it.removeCopy("nas")))).message, "makes the copy nas. Run this there.");
    // The disk now hangs on the other machine.
    yield* one.use((it) => it.copy("usb", { every: "hour" }));
    yield* two.use((it) => it.copy("usb", { to: usb }));
    assert.deepStrictEqual(yield* about, [["nas", "one", "hour", undefined], ["usb", "two", "hour", undefined]]);
    assert.strictEqual(yield* failure(one, "usb"), "two makes the copy usb. Run this there.");
    assert.deepStrictEqual(Object.keys(yield* one.use((it) => it.ownCopies)), ["nas"]);
    yield* one.use((it) => it.forgetMachine("two"));
    assert.deepStrictEqual(Object.keys(yield* one.use((it) => it.copies)), ["nas"]);

    // Whoever can only write in the storage cannot end a copy, also not by making the list unreadable.
    const list = Object.fromEntries(Object.entries(yield* one.use((it) => it.copies)).map(([name, state]) => [name, { ...state, by: "two" }]));
    const { files } = yield* recordsAt(one);
    yield* files.write("settings/copies.json", bytesOf(JSON.stringify(list)));
    assert.isNull((yield* one.use((it) => it.copy("nas"))).problem);
    yield* files.remove("settings/copies.json");
    yield* one.use((it) => it.copy("nas"));
    assert.deepStrictEqual(yield* about, [["nas", "one", "hour", undefined]]);
  }),
);

it.live.skipIf(REAL !== undefined)("a disk that cannot keep a storage is refused, with what it needs", () =>
  Effect.gen(function* () {
    const one = world().machine("one");
    yield* one.setup(null);
    fs.mkdirSync(path.join(folder, "usb"));
    const { message } = yield* Effect.flip(one.use((it) => it.copy("second", { to: { folder: path.join(folder, "usb", "roamspace") } })));
    assert.include(message, "as with exFAT and FAT. Use one with ext4 or btrfs.");
    assert.deepStrictEqual(yield* one.use((it) => it.ownCopies), {});
  }),
);

it.live.skipIf(REAL !== undefined)("after a loss, the copy in a folder becomes the storage where it is, and the machine that is back hears of it", () =>
  Effect.gen(function* () {
    const { machine } = world();
    const [one, two] = [machine("one"), machine("two")];
    const { saveKey } = yield* one.setup(null);
    yield* makeWorkspace(one, "demo");
    yield* two.setup((yield* one.use((it) => it.invite("two", false))).storage, saveKey);
    const place = path.join(folder, "roamspace");
    yield* two.use((it) => it.copy("nas", { to: { folder: place } }));
    yield* makeWorkspace(one, "late");
    // While the storage works, nothing takes its place by accident.
    assert.include((yield* Effect.flip(two.use((it) => it.afterLoss("nas")))).message, "still works, so nothing changed. To use nas from now on, without losing anything: roamspace storage primary nas");
    for (const act of [two.use((it) => it.replaceLost("nas")), two.setup(null, null, place)] as ReadonlyArray<Effect.Effect<unknown, Error>>)
      assert.include((yield* Effect.flip(act)).message, "still works, so this copy cannot take its place");
    assert.isFalse(fs.existsSync(path.join(two.home, "storage")));
    assert.include((yield* Effect.flip(two.setup(null, null, path.join(folder, "other")))).message, "There is no storage in");

    one.mine.isOn = false;
    assert.deepStrictEqual(Object.keys((yield* two.use((it) => it.afterLoss("nas"))).saved ?? {}), []);
    assert.isNull(yield* two.use((it) => it.replaceLost("nas")));
    assert.strictEqual(fs.realpathSync(path.join(two.home, "storage")), place);
    assert.deepStrictEqual(yield* two.use((it) => it.main), { name: "nas", place });
    assert.deepStrictEqual(yield* two.use((it) => it.ownCopies), {});
    assert.deepStrictEqual(yield* two.use((it) => it.copies), {});
    assert.deepStrictEqual(yield* (yield* recordsAt(two)).names, ["demo"]);
    assert.include((yield* Effect.flip(two.use((it) => it.copy("again", { to: { folder: place }, every: "never" })))).message, "is the storage itself");
    // The one before does not answer yet.
    yield* two.use((it) => it.follow);
    assert.property(two.read("left.json"), "one");

    // It is back, with its old storage, and nobody told that machine.
    one.mine.isOn = true;
    yield* one.use((it) => it.follow);
    assert.isTrue(one.read("storage.json").endpoint.startsWith("http://127.0.0.1"));
    yield* two.use((it) => it.follow);
    assert.deepStrictEqual(two.read("left.json"), {});
    yield* one.use((it) => it.follow);
    assert.deepStrictEqual(one.read("storage.json").endpoint, "https://two.example.ts.net:8443");
    assert.deepStrictEqual(yield* one.use((it) => it.main), { name: "nas", place: "a folder on two" });
    // What it kept is a copy now, and gets all that it lacks. Until that is done, nobody says that it has all.
    yield* one.use((it) => it.follow);
    assert.deepInclude((yield* one.use((it) => it.ownCopies))[os.hostname()], { every: "night", until: null });
    assert.isNull((yield* one.use((it) => it.copy(os.hostname()))).problem);
    assert.deepStrictEqual(yield* (yield* recordsAt(one)).names, ["demo"]);
  }),
);

it.live.skipIf(REAL !== undefined)("after the disk with the storage broke, the copy on the same machine takes its place, and the others notice nothing", () =>
  Effect.gen(function* () {
    const { machine } = world();
    const [one, two] = [machine("one"), machine("two")];
    const { saveKey } = yield* one.setup(null);
    yield* makeWorkspace(one, "demo");
    yield* two.setup((yield* one.use((it) => it.invite("two", false))).storage, saveKey);
    const place = path.join(folder, "nas");
    yield* one.use((it) => it.copy("nas", { to: { folder: place } }));
    const before = one.read("storage.json");
    fs.rmSync(path.join(one.home, "storage"), { recursive: true });
    fs.mkdirSync(path.join(one.home, "storage"));
    assert.include(yield* one.use((it) => it.replaceLost("nas")), "storage-until-");
    assert.deepStrictEqual(one.read("storage.json"), { ...before, name: "nas" });
    yield* two.use((it) => it.follow);
    assert.deepStrictEqual(yield* (yield* recordsAt(two)).names, ["demo"]);
    // A new machine, with only the disk and the save key.
    fs.rmSync(one.home, { recursive: true });
    const next = machine("next");
    assert.include((yield* Effect.flip(next.setup(null, null, place))).message, `The saves in ${place} only open with their own save key.`);
    assert.strictEqual((yield* next.setup(null, saveKey, place)).keeps, path.join(next.home, "storage"));
    assert.deepStrictEqual(yield* (yield* recordsAt(next)).names, ["demo"]);
  }),
);

for (const how of ["deleted", "emptied"]) it.live.skipIf(REAL !== undefined)(`after a bucket is ${how}, its copy becomes the storage`, () =>
  Effect.gen(function* () {
    const { machine, bucketAt } = world();
    const [one, bucket, copy] = [machine("one"), bucketAt("s3"), bucketAt("copy")];
    yield* one.setup(bucket);
    yield* makeWorkspace(one, "demo");
    yield* one.use((it) => it.copy("second", { to: { storage: copy }, every: "never" }));
    assert.include((yield* Effect.flip(one.setup(copy))).message, "still works");
    fs.rmSync(path.join(folder, "s3/b"), { recursive: true });
    if (how === "emptied") fs.mkdirSync(path.join(folder, "s3/b"));
    yield* one.setup(copy);
    assert.deepStrictEqual(yield* (yield* recordsAt(one)).names, ["demo"]);
  }),
);

it.live.skipIf(REAL !== undefined)("after a loss, a bucket with the copy becomes the storage on each machine, and nobody copies over it anymore", () =>
  Effect.gen(function* () {
    const { machine, bucketAt } = world();
    const [one, two, three] = [machine("one"), machine("two"), machine("three")];
    const { saveKey } = yield* one.setup(null);
    yield* makeWorkspace(one, "demo");
    const invite = yield* one.use((it) => it.invite("two", false));
    for (const other of [two, three]) yield* other.setup(invite.storage, saveKey);
    const bucket = bucketAt("s3");
    yield* two.use((it) => it.copy("second", { to: { storage: bucket } }));
    yield* three.use((it) => it.copy("third", { to: { folder: path.join(folder, "roamspace") }, every: "never" }));
    assert.include((yield* Effect.flip(three.setup(bucket))).message, "still works");
    assert.include((yield* Effect.flip(three.setup(bucketAt("other")))).message, "is not a copy of it. Nothing changed.");

    one.mine.isOn = false;
    assert.isFalse((yield* three.setup(bucket)).wasCopy);
    // Its own one is another copy, so that goes on.
    assert.deepStrictEqual(Object.values(yield* three.use((it) => it.copies)).map(({ place }) => place), [path.join(folder, "roamspace")]);
    // Nobody told this one, and the old storage is back. Its nightly copy would bring back older records.
    one.mine.isOn = true;
    const records = yield* recordsAt(three);
    const { record, etag } = (yield* records.read("demo"))!;
    assert.isTrue(yield* records.write("demo", { ...record, epoch: 7 }, etag));
    assert.include((yield* Effect.flip(two.use((it) => it.copy("second")))).message, "or is one that is in use");
    assert.strictEqual((yield* records.read("demo"))!.record.epoch, 7);
    const told = yield* two.setup(bucket);
    assert.isTrue(told.wasCopy);
    assert.deepStrictEqual(yield* two.use((it) => it.ownCopies), {});
    // The first one gets the bucket, and its own storage is a copy from then on.
    yield* one.setup(bucket);
    yield* one.use((it) => it.follow);
    assert.property(yield* one.use((it) => it.ownCopies), os.hostname());
    // From a bucket to a folder is the same.
    yield* three.use((it) => it.copy("second", { to: { folder: path.join(folder, "next") }, every: "never" }));
    assert.include(textIn(inFolder(path.join(folder, "next")), "keys.json"), "roamspace-");
  }),
);

it.live.skipIf(REAL !== undefined)("a copy that was never complete does not become the storage", () =>
  Effect.gen(function* () {
    const { machine, bucketAt } = world();
    const bucket = bucketAt("s3");
    fs.mkdirSync(path.join(folder, "s3/b/home"));
    fs.writeFileSync(path.join(folder, "s3/b/home/places.json"), JSON.stringify({ from: ["roamspace-0123456789abcdef"], copy: { until: null } }));
    assert.include((yield* Effect.flip(machine("one").setup(bucket, "key"))).message, "was never complete");
  }),
);

const start = (one: Machine, input: object = {}) => one.use((it) => Effect.flatMap(it.host, (host) => host.start({ name: "demo", ...input })));
const primary = (one: Machine, name: string) => one.use((it) => it.makePrimary(name));
const statesAt = (by: Machine) =>
  Effect.flatMap(recordsAt(by), ({ names, read }) => Effect.flatMap(names, (all) => Effect.forEach(all, (name) => Effect.map(read(name), (stored) => `${name} ${stored!.record.state}`))));
/** As the service does, which a switch can restart. */
const follow = (...all: ReadonlyArray<Machine>) =>
  Effect.forEach(all, (one) =>
    Effect.suspend(() => {
      one.service.isIt = true;
      return one.use((it) => it.follow);
    }).pipe(
      Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.failCause(cause))),
      Effect.ensuring(Effect.sync(() => void (one.service.isIt = false))),
    ),
  );
/** Changes a record as another machine would. */
const change = Effect.fnUntraced(function* (one: Machine, name: string, to: object) {
  const records = yield* recordsAt(one);
  const { record, etag } = (yield* records.read(name))!;
  assert.isTrue(yield* records.write(name, { ...record, ...to }, etag));
});

it.live.skipIf(REAL !== undefined)("the storage goes to a bucket, to another machine and back, while workspaces run, and each machine follows, also one that was off", () =>
  Effect.gen(function* () {
    const { machine, bucketAt } = world();
    const [one, two, off] = [machine("one"), machine("two"), machine("off")];
    const { saveKey } = yield* one.setup(null);
    for (const other of [two, off]) yield* other.setup((yield* one.use((it) => it.invite("other", false))).storage, saveKey);
    for (const name of ["demo", "site", "gone"]) yield* makeWorkspace(one, name);
    yield* change(one, "demo", { state: "active" });
    const bucket = bucketAt("s3");
    const second = path.join(folder, "second");
    // One copy is made by another machine than the one that switches.
    yield* two.use((it) => it.copy("second", { to: { folder: second } }));
    yield* one.use((it) => it.copy("r2", { to: { storage: bucket } }));
    // Since that copy. The copy itself would only believe the deletion after a week.
    yield* change(one, "gone", { state: "deleted", snapshot: null });
    const all = ["demo active", "gone deleted", "site saved"];
    const own = os.hostname();

    yield* primary(one, "r2");
    assert.deepStrictEqual([one.read("storage.json").endpoint, one.read("storage.json").name, yield* statesAt(one)], [bucket.endpoint, "r2", all]);
    assert.deepStrictEqual(Object.keys(yield* one.use((it) => it.ownCopies)), [own]);
    // Nobody starts or copies anything in the old place, which still answers.
    const acts: ReadonlyArray<Effect.Effect<unknown, Error>> = [start(two), start(two, { create: { image: "i:1" } }), two.use((it) => it.copy("second"))];
    for (const act of acts) assert.include((yield* Effect.flip(act)).message, "Your storage goes to another place, or did.");
    yield* follow(two);
    assert.deepStrictEqual([two.read("storage.json").endpoint, yield* statesAt(two)], [bucket.endpoint, all]);
    assert.deepStrictEqual(Object.entries(yield* two.use((it) => it.copies)).map(([name, { by: _, place }]) => [name, place]), [["second", second], [own, path.join(one.home, "storage")]]);
    for (const [by, name] of [[two, "second"], [one, own]] as const) assert.isNull((yield* by.use((it) => it.copy(name))).problem);

    // To a folder on a machine that never had it. What was the bucket is a copy, of which all machines had the key.
    yield* two.use((it) => it.copy("second", { every: "hour" }));
    yield* primary(two, "second");
    assert.deepStrictEqual([two.mine.isOn, two.isServed(), yield* statesAt(two)], [true, true, all]);
    assert.deepInclude((yield* two.use((it) => it.copies)).r2, { every: "night", wasMain: true });
    yield* follow(one);
    assert.strictEqual(one.read("storage.json").endpoint, "https://two.example.ts.net:8443");
    yield* change(one, "demo", { saves: 7 });
    // This one missed all of it, and goes on with the newest.
    yield* follow(off);
    assert.strictEqual(off.read("storage.json").endpoint, "https://two.example.ts.net:8443");
    assert.strictEqual((yield* (yield* recordsAt(off)).read("demo"))!.record.saves, 7);

    // And back to where it was.
    yield* primary(one, own);
    yield* follow(two, off, two);
    for (const by of [one, two, off]) {
      assert.deepStrictEqual(yield* statesAt(by), all);
      assert.strictEqual((yield* (yield* recordsAt(by)).read("demo"))!.record.saves, 7);
      assert.strictEqual((yield* by.use((it) => it.main)).name, own);
    }
    assert.sameMembers(Object.keys(yield* off.use((it) => it.copies)), ["r2", "second"]);
    // A new key for the bucket, which a removed machine does not know.
    yield* two.use((it) => it.copy("r2", { to: { storage: bucket } }));
    assert.notProperty((yield* off.use((it) => it.copies)).r2, "wasMain");
  }),
);

it.live.skipIf(REAL !== undefined)("the storage goes to another disk of the same machine, and the others notice nothing", () =>
  Effect.gen(function* () {
    const { machine, bucketAt } = world();
    const [one, two] = [machine("one"), machine("two")];
    const { saveKey } = yield* one.setup(null);
    yield* makeWorkspace(one, "demo");
    yield* two.setup((yield* one.use((it) => it.invite("two", false))).storage, saveKey);
    const [before, theirs] = [one.read("storage.json"), two.read("storage.json")];
    const place = path.join(folder, "nas");
    yield* one.use((it) => it.copy("nas", { to: { folder: place } }));
    yield* makeWorkspace(one, "late");
    yield* primary(one, "nas");
    assert.deepStrictEqual(one.read("storage.json"), { ...before, name: "nas" });
    yield* follow(two);
    assert.deepStrictEqual([two.read("storage.json"), yield* statesAt(two)], [theirs, ["demo saved", "late saved"]]);
    assert.strictEqual((yield* two.use((it) => it.main)).name, "nas");
    const copies = yield* two.use((it) => it.copies);
    assert.deepStrictEqual(Object.keys(copies), [os.hostname()]);
    assert.include(copies[os.hostname()]!.place, "storage-until-");
    assert.isNull((yield* one.use((it) => it.copy(os.hostname()))).problem);
    // And from there to a bucket: nothing is set aside, because the folder on the other disk stays where it is.
    yield* one.use((it) => it.copy("s3", { to: { storage: bucketAt("s3") } }));
    yield* primary(one, "s3");
    yield* follow(two);
    assert.deepStrictEqual(yield* statesAt(two), ["demo saved", "late saved"]);
    assert.sameMembers(Object.keys(yield* two.use((it) => it.copies)), [os.hostname(), "nas"]);
    assert.isNull((yield* one.use((it) => it.copy("nas"))).problem);
  }),
);

it.live.skipIf(REAL !== undefined)("one machine without Tailscale goes from a bucket to a folder and back", () =>
  Effect.gen(function* () {
    const { machine, bucketAt } = world();
    const [one, bucket] = [machine("one", null), bucketAt("s3")];
    yield* one.setup(bucket);
    yield* makeWorkspace(one, "demo");
    yield* change(one, "demo", { machine: os.hostname() });
    yield* one.use((it) => it.copy("nas", { to: { folder: path.join(folder, "nas") } }));
    yield* primary(one, "nas");
    assert.deepStrictEqual(Object.keys(yield* one.use((it) => it.copies)), ["b"]);
    yield* makeWorkspace(one, "late");
    yield* change(one, "late", { machine: os.hostname() });
    yield* primary(one, "b");
    assert.deepStrictEqual([one.read("storage.json").endpoint, yield* statesAt(one)], [bucket.endpoint, ["demo saved", "late saved"]]);
    assert.deepStrictEqual(Object.keys(yield* one.use((it) => it.copies)), ["nas"]);
  }),
);

for (const from of ["a folder", "a bucket"])
  it.live.skipIf(REAL !== undefined)(`from ${from} to a folder on a machine that never added another one, the one that added it follows`, () =>
    Effect.gen(function* () {
      const { machine, bucketAt } = world();
      const [one, two] = [machine("one"), machine("two")];
      const { saveKey } = yield* one.setup(from === "a folder" ? null : bucketAt("s3"));
      yield* makeWorkspace(one, "demo");
      yield* change(one, "demo", { machine: os.hostname() });
      yield* two.setup((yield* one.use((it) => it.invite("two", false))).storage, saveKey);
      // Here, all machines have the same name.
      yield* (yield* recordsAt(one)).files.write("machines.json", bytesOf(JSON.stringify({ one: { at: 1, version: "1.0.0", problems: [], waits: [] } })));
      yield* two.use((it) => it.copy("nas", { to: { folder: path.join(folder, "nas") } }));
      yield* primary(two, "nas");
      yield* follow(one);
      assert.deepStrictEqual([one.read("storage.json").endpoint, yield* statesAt(one)], ["https://two.example.ts.net:8443", ["demo saved"]]);
    }),
  );

it.live.skipIf(REAL !== undefined)("a switch that cannot be done changes nothing", () =>
  Effect.gen(function* () {
    const { machine, bucketAt } = world();
    const [one, two] = [machine("one"), machine("two", null)];
    const { saveKey } = yield* one.setup(null);
    for (const name of ["demo", "site"]) yield* makeWorkspace(one, name);
    yield* one.use((it) => it.copy("r2", { to: { storage: bucketAt("s3") } }));
    const before = one.read("storage.json");
    const asItWas = Effect.gen(function* () {
      assert.deepStrictEqual(one.read("storage.json"), before);
      assert.isUndefined(textIn(one.objects(), "home/moved.json"));
      assert.notProperty(one.read("copies/r2.json"), "becomesPrimary");
      yield* follow(one);
      assert.deepStrictEqual(one.read("storage.json"), before);
    });
    const failure = Effect.map(Effect.flip(primary(one, "r2")), ({ message }) => message);
    yield* change(one, "site", { state: "deleting" });
    assert.match(yield* failure, /^Nothing changed\. The deletion of site is not done\..* roamspace delete site$/u);
    yield* asItWas;
    yield* change(one, "site", { state: "saved" });
    const { record } = (yield* (yield* recordsAt(one)).read("demo"))!;
    const damaged = `saves-${record.workspace}/data/ab/${"ab".repeat(32)}`;
    yield* (yield* recordsAt(one)).files.write(damaged, bytesOf("x"));
    assert.match(yield* failure, /^Nothing changed\. demo: .* is damaged in the storage\./u);
    yield* asItWas;
    assert.include((yield* Effect.flip(primary(one, "usb"))).message, "There is no copy named usb. You have: r2.");

    // Others could not reach it there.
    yield* two.setup((yield* one.use((it) => it.invite("two", false))).storage, saveKey);
    yield* (yield* recordsAt(one)).files.remove(damaged);
    yield* two.use((it) => it.copy("nas", { to: { folder: path.join(folder, "nas") } }));
    assert.include((yield* Effect.flip(primary(two, "nas"))).message, "over Tailscale, which does not work here");
    yield* follow(two);
    assert.strictEqual(two.read("storage.json").endpoint, "https://one.example.ts.net:8443");
  }),
);

for (const to of ["a bucket", "another disk here", "a folder on another machine"])
  it.live.skipIf(REAL !== undefined)(`a switch to ${to} that is killed at any moment is done by the service, or was never there`, () =>
    Effect.gen(function* () {
      let [done, undone] = [0, 0];
      for (let at = 1; ; at += 3) {
        const { machine, bucketAt, cut } = world();
        const [one, two] = [machine(`one-${at}`), machine(`two-${at}`)];
        const { saveKey } = yield* one.setup(null);
        yield* makeWorkspace(one, "demo");
        yield* change(one, "demo", { state: "active" });
        yield* two.setup((yield* one.use((it) => it.invite("two", false))).storage, saveKey);
        const by = to === "a folder on another machine" ? two : one;
        yield* by.use((it) => it.copy("next", { to: to === "a bucket" ? { storage: bucketAt(`s3-${at}`) } : { folder: path.join(folder, `next-${at}`) } }));
        const before = by.read("storage.json");
        cut.left = at;
        const exit = yield* Effect.exit(primary(by, "next"));
        const wasCut = cut.left < 0;
        cut.left = Infinity;
        yield* follow(by, one, two, one, two);
        const isNext = (yield* by.use((it) => it.main)).name === "next";
        if (isNext) done += 1;
        else {
          undone += 1;
          assert.deepStrictEqual(by.read("storage.json"), before);
          assert.strictEqual(exit._tag, "Failure");
        }
        for (const each of [one, two]) assert.deepStrictEqual(Object.keys(yield* each.use((it) => it.copies)), [isNext ? os.hostname() : "next"], `at ${at}`);
        // Each machine has the same, in a storage that is in use, and nothing waits for anything anymore.
        for (const each of [one, two]) {
          assert.deepStrictEqual(yield* statesAt(each), ["demo active"], `at ${at}`);
          const records = yield* recordsAt(each);
          assert.isUndefined(yield* records.readShared("moved"), `at ${at}`);
          assert.notMatch(new TextDecoder().decode((yield* records.files.read("places.json")) ?? new Uint8Array()), /until/u);
          yield* records.write("demo", { ...(yield* records.read("demo"))!.record, epoch: each === one ? 8 : 9 }, (yield* records.read("demo"))!.etag);
          assert.strictEqual((yield* (yield* recordsAt(one)).read("demo"))!.record.epoch, each === one ? 8 : 9);
        }
        for (const child of [`one-${at}`, `two-${at}`]) fs.rmSync(path.join(folder, child), { recursive: true });
        if (!wasCut) break;
      }
      assert.isAbove(done, 1);
      assert.isAbove(undone, 1);
    }),
  );

/** One more save of this workspace, in the place where its record says that they are. */
const saveAgain = Effect.fnUntraced(function* (one: Machine, name: string, time: string) {
  const records = yield* recordsAt(one);
  const { record, etag } = (yield* records.read(name))!;
  const text = `${time} ${NodeCryptoCore.randomUUID()}`;
  const id = NodeCryptoCore.createHash("sha256").update(text).digest("hex");
  const place = record.storage === undefined ? one.read("storage.json") : one.read(`copies/${record.storage}.json`).to.storage;
  const { files } = yield* WorkspaceRecords.pipe(Effect.provide(recordsOf(place).pipe(Layer.provide(Layer.mergeAll(NodeCrypto.layer, one.web)))));
  yield* files.write(`saves-${record.workspace}/snapshots/${id}`, bytesOf(text));
  assert.isTrue(yield* records.write(name, { ...record, snapshot: id, savedAt: time, saves: (record.saves ?? 0) + 1 }, etag));
  return id;
});
const [FIRST, SECOND, THIRD] = ["2027-01-01T10:00:00.000Z", "2027-01-01T11:00:00.000Z", "2027-01-01T12:00:00.000Z"];

it.live.skipIf(REAL !== undefined)("one workspace has its saves in another bucket than the others, goes back, and goes on if that bucket is lost", () =>
  Effect.gen(function* () {
    const { machine, bucketAt, tailnet } = world();
    const [one, two, main, bucket] = [machine("one"), machine("two"), bucketAt("main"), bucketAt("nas")];
    const { saveKey } = yield* one.setup(main);
    yield* two.setup((yield* one.use((it) => it.invite("two", false))).storage, saveKey);
    for (const name of ["demo", "site"]) yield* makeWorkspace(one, name);
    const first = yield* saveAgain(one, "demo", FIRST!);
    const recordOf = (name: string) => Effect.flatMap(recordsAt(one), ({ read }) => Effect.map(read(name), (stored) => stored!.record));

    // Only a bucket that this machine copies to.
    yield* one.use((it) => it.copy("usb", { to: { folder: path.join(folder, "usb-disk") }, every: "never" }));
    yield* one.use((it) => it.copy("nas", { to: { storage: bucket }, only: ["site"] }));
    assert.deepStrictEqual(yield* two.use((it) => it.primaries), {});
    assert.include((yield* Effect.flip(one.use((it) => it.moveSaves("usb", "demo")))).message, "only a bucket can have the saves of one workspace");
    assert.include((yield* Effect.flip(two.use((it) => it.moveSaves("nas", "demo")))).message, "makes the copy nas. Run this there.");
    assert.include((yield* Effect.flip(one.use((it) => it.moveSaves("nas", "none")))).message, "There is no workspace named none.");

    yield* one.use((it) => it.moveSaves("nas", "demo"));
    assert.deepInclude(yield* recordOf("demo"), { storage: "nas", version: 3, snapshot: first });
    assert.notProperty(yield* recordOf("site"), "storage");
    // All machines can read the key now, and none has it in a file.
    assert.deepStrictEqual(Object.keys(yield* two.use((it) => it.primaries)), ["nas"]);
    for (const file of fs.readdirSync(two.home, { recursive: true, withFileTypes: true })) if (file.isFile()) assert.notInclude(fs.readFileSync(path.join(file.parentPath, file.name), "utf8"), "nas.example.com", file.name);
    const second = yield* saveAgain(one, "demo", SECOND!);
    const made = yield* one.use((it) => it.copy("nas"));
    assert.deepStrictEqual([made.problem, made.only, made.back], [null, ["site", "demo"], { demo: Date.parse(SECOND!) }]);
    assert.deepStrictEqual((yield* two.use((it) => it.copies)).nas!.back, { demo: Date.parse(SECOND!) });
    // Left out, the storage of all has no copy of it that counts.
    assert.deepStrictEqual((yield* one.use((it) => it.copy("nas", { only: ["site"] }))).back, {});
    assert.deepStrictEqual((yield* two.use((it) => it.copies)).nas!.back, {});
    yield* one.use((it) => it.copy("nas", { only: ["site", "demo"] }));
    assert.isNull((yield* one.use((it) => it.copy("usb"))).problem);
    assert.include((yield* Effect.flip(one.use((it) => it.removeCopy("nas")))).message, "nas has the saves of demo, so it has to stay. To give it another place first: roamspace storage primary b demo");

    // A new key for either of the two reaches the other machine.
    tailnet.get(bucket.endpoint)!.secret = "new";
    yield* one.use((it) => it.copy("nas", { to: { storage: { ...bucket, secretAccessKey: "new" } } }));
    tailnet.get(main.endpoint)!.secret = "newer";
    yield* one.use((it) => it.replaceKey({ ...main, secretAccessKey: "newer" }));
    yield* two.setup({ ...main, secretAccessKey: "newer" }, saveKey);
    for (const by of [one, two]) assert.deepStrictEqual(Object.keys(yield* by.use((it) => it.primaries)), ["nas"]);

    // While it works, nothing goes back to older work.
    const refused = yield* Effect.flip(two.use((it) => it.goOnIn("b", "demo")));
    assert.include(refused.message, "nas works, and has the last save of demo.");
    const third = yield* saveAgain(one, "demo", THIRD!);
    tailnet.get(bucket.endpoint)!.isOn = false;
    assert.strictEqual(yield* two.use((it) => it.lastSaveIn("b", "demo")), Date.parse(SECOND!));
    const { saves } = yield* recordOf("demo");
    // Any machine can do it, because the storage of all has the copy.
    yield* two.use((it) => it.goOnIn("b", "demo"));
    assert.deepInclude(yield* recordOf("demo"), { version: 2, snapshot: second, savedAt: SECOND!, saves: saves! - 1 });
    assert.notProperty(yield* recordOf("demo"), "storage");
    assert.include((yield* Effect.flip(two.use((it) => it.goOnIn("b", "demo")))).message, "demo has its saves in b already.");

    // It works again, and is a copy like any other. There and back without a loss.
    tailnet.get(bucket.endpoint)!.isOn = true;
    yield* one.use((it) => it.moveSaves("nas", "demo"));
    const last = yield* saveAgain(one, "demo", "2027-01-01T13:00:00.000Z");
    yield* two.use((it) => it.moveSaves("b", "demo"));
    assert.deepInclude(yield* recordOf("demo"), { version: 2, snapshot: last });
    assert.isTrue(fs.existsSync(path.join(folder, "main/b/home", `saves-${(yield* recordOf("demo")).workspace}`, "snapshots", last)));
    yield* one.use((it) => it.removeCopy("nas"));
    assert.deepStrictEqual(yield* two.use((it) => it.primaries), {});
    assert.notStrictEqual(third, last);
  }),
);

it.live.skipIf(REAL !== undefined)("the storage of all goes to a bucket that has a workspace for itself, also after a loss, and a third place stays what it is", () =>
  Effect.gen(function* () {
    for (const isLost of [false, true]) {
      const { machine, bucketAt, tailnet } = world();
      const at = (name: string) => `${name}-${isLost}`;
      const [one, two, main, nas, third] = [machine(at("one")), machine(at("two")), bucketAt(at("main")), bucketAt(at("nas")), bucketAt(at("third"))];
      const { saveKey } = yield* one.setup({ ...main, name: "r2" });
      yield* two.setup((yield* one.use((it) => it.invite("two", false))).storage, saveKey);
      for (const name of ["demo", "shop", "site"]) {
        yield* makeWorkspace(one, name);
        yield* saveAgain(one, name, FIRST!);
      }
      for (const [name, storage] of [["nas", nas], ["third", third]] as const) yield* one.use((it) => it.copy(name, { to: { storage } }));
      yield* one.use((it) => it.moveSaves("nas", "demo"));
      yield* one.use((it) => it.moveSaves("third", "shop"));
      yield* saveAgain(one, "demo", SECOND!);
      yield* saveAgain(one, "shop", SECOND!);
      assert.isNull((yield* one.use((it) => it.copy("nas"))).problem);
      if (isLost) {
        tailnet.get(main.endpoint)!.isOn = false;
        yield* one.use((it) => it.replaceLost("nas"));
        yield* two.setup(one.read("storage.json"), saveKey);
      } else {
        yield* primary(one, "nas");
        yield* follow(two);
      }
      for (const by of [one, two]) {
        const records = yield* recordsAt(by);
        assert.strictEqual(by.read("storage.json").endpoint, nas.endpoint);
        for (const [name, storage] of [["demo", undefined], ["site", undefined], ["shop", "third"]] as const) {
          const { record } = (yield* records.read(name))!;
          assert.strictEqual(record.storage, storage, name);
          const bucket = storage === undefined ? at("nas") : at("third");
          assert.isTrue(fs.existsSync(path.join(folder, bucket, "b/home", `saves-${record.workspace}`, "snapshots", record.snapshot!)), name);
        }
        assert.include(Object.keys(yield* by.use((it) => it.primaries)), "third");
      }
      assert.isNull((yield* one.use((it) => it.copy("third"))).problem);
    }
  }),
);
