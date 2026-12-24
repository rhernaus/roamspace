/**
 * An agent's command on a machine that only the owner can reach, from `away` to the real `relay.sh` in a real
 * terminal, with a bucket in memory. That needs `script` of Linux and bash 4.4 or newer.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, afterEach, assert, beforeAll, beforeEach, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { type Answer, makeAsks } from "../src/asks.ts";
import { StorageUnavailableError } from "../src/Records.ts";
import { makeRelay, type RelayPorts, REVIEWER, seal, startOf } from "../src/relay.ts";

const RELAY_SH = path.resolve("relay.sh");
const AWAY = path.resolve("image/away.mjs");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => Math.floor(Date.now() / 1000);

const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-"));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const verdict = (risk: string, fits: string, reason: string) => JSON.stringify({ structured_output: { risk, fits, reason } });
const LOW = verdict("low", "yes", "Reads only.");
const objects = new Map<string, string>();
const seen: string[] = [];
let origin = "https://127.0.0.1:1";
let [down, cut] = [false, false];
let review: (input: string) => Effect.Effect<string, { readonly message: string }>;
let running: string | undefined;
let isOld: boolean;
/** How long the bucket takes to read and to write. */
let slow = 0;
/** Whether it goes down at the next write. */
let breaks = false;
let relay: ReturnType<typeof makeRelay>;
let home: string;
let root: string;
let count = 0;

const reach = <A>(what: () => A) =>
  Effect.suspend(() =>
    down
      ? Effect.fail(new StorageUnavailableError({ detail: "no answer", rejected: false }))
      : Effect.sync(what),
  );
const bucketPorts: RelayPorts["objects"] = {
  link: (method, key) => Effect.succeed(`${origin}/b/${key}?X-Amz-Method=${method}`),
  read: (key) => Effect.suspend(() => Effect.delay(reach(() => objects.get(key)), slow)),
  write: (key, text) =>
    Effect.andThen(
      Effect.sync(() => ([down, breaks] = [down || breaks, false])),
      Effect.delay(reach(() => void objects.set(key, text)), slow),
    ),
  remove: (key) => reach(() => void objects.delete(key)),
};
const makeService = (waitMs = 20_000) =>
  makeRelay({
    root,
    waitMs,
    objects: bucketPorts,
    workspace: () => (down ? startOf({ record: undefined, owned: false }) : Effect.succeed(running)),
    check: () => (isOld ? Effect.fail({ message: "still runs an older version" }) : Effect.void),
    review: (_, input) => review(input),
  });
const start = async (request = "find out why the disk is full") => {
  const { paste, unknown } = await Effect.runPromise(relay.start("demo", request));
  return { paste, unknown };
};
const session = () => {
  const id = fs.readFileSync(path.join(root, "demo/current"), "utf8");
  const folder = path.join(root, "demo", id);
  return { id, folder, secret: fs.readFileSync(path.join(folder, "secret"), "utf8") };
};

beforeEach(() => {
  objects.clear();
  seen.length = 0;
  [down, cut, isOld] = [false, false, false];
  running = "w1";
  [slow, breaks] = [0, false];
  review = () => Effect.succeed(LOW);
  home = path.join(base, String((count += 1)));
  root = path.join(home, "relay");
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  relay = makeService();
});

const base64 = (text: string) => Buffer.from(text).toString("base64");
/** Without the program in the workspace. Gives the last answer. */
const answer = async (question: { why?: string; command?: string }) => {
  let last: Answer | undefined;
  await Effect.runPromise(relay.answer("demo", question, (one) => Effect.sync(() => void (last = one))));
  return last!;
};

it("starts only for a workspace that runs here, and keeps the secret out of what others see", async () => {
  running = undefined;
  await start().then(() => assert.fail(), (error) => assert.match(String(error), /does not run on this machine/u));
  running = "w1";
  await start("x".repeat(301)).then(() => assert.fail(), (error) => assert.match(String(error), /at most 300/u));
  assert.match((await answer({ command: "id", why: "x" })).text!, /There is no session\. Only the user can start one/u);
  // Before the owner logs in elsewhere for nothing.
  isOld = true;
  await start().then(() => assert.fail(), (error) => assert.match(String(error), /older version/u));
  isOld = false;
  assert.strictEqual(objects.size, 0);

  // The reviewer and the owner have to see the same words.
  await start("één\nkeer").then(() => assert.fail(), (error) => assert.match(String(error), /without: "é" "\\n"/u));
  const { paste } = await start("one time");
  assert.isTrue(paste.endsWith(".") && paste.split("\n").every((line) => line.length <= 100));
  const { id, folder, secret } = session();
  const lines = Buffer.from(paste.replaceAll("\n", "").slice(0, -1), "base64").toString().split("\n");
  assert.deepStrictEqual(lines, [id, secret, lines[2], `${origin}/b/relay/${id}/in?X-Amz-Method=GET`, `${origin}/b/relay/${id}/out?X-Amz-Method=PUT`, "one time", ""]);
  assert.closeTo(Number(lines[2]), now() + 8 * 3600, 5);
  assert.strictEqual(fs.statSync(path.join(folder, "secret")).mode & 0o077, 0);
  assert.isFalse(JSON.stringify(await Effect.runPromise(relay.history("demo"))).includes(secret));
  assert.match((await answer({ command: "id", why: "x" })).text!, /The user is not there yet/u);
  assert.match((await answer({})).text!, /Nothing was asked/u);

  // Another workspace that got the same name later.
  running = "w2";
  assert.match((await answer({ command: "id", why: "x" })).text!, /There is no session/u);
});

const tidy = () => Effect.runPromise(relay.tidy);

const expire = (folder = session().folder) => {
  const file = path.join(folder, "session.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), until: now() - 61 }));
};

it("a new session takes the place of the one before, also of a damaged one", async () => {
  await start();
  const old = session();
  assert.deepStrictEqual([...objects.keys()], [`relay/${old.id}/in`]);
  await start();
  assert.notStrictEqual(session().id, old.id);
  assert.deepStrictEqual([...objects.keys()], [`relay/${session().id}/in`]);
  assert.isFalse(fs.existsSync(path.join(old.folder, "secret")));
  // Its link still works, so something can come later.
  await tidy();
  objects.set(`relay/${old.id}/out`, "late");
  await tidy();
  assert.isTrue(fs.existsSync(old.folder));
  expire(old.folder);
  await tidy();
  assert.isFalse(fs.existsSync(old.folder) || objects.has(`relay/${old.id}/out`));
  assert.isTrue(fs.existsSync(session().folder));
  // After a power cut.
  const { id, folder } = session();
  fs.writeFileSync(path.join(folder, "1.asked.json"), "");
  await tidy();
  assert.match((await answer({})).text!, /could not answer/u);
  await Effect.runPromise(relay.history("demo")).then(() => assert.fail(), (error) => assert.match(String(error), /cannot be read/u));
  assert.isUndefined((await start()).unknown);
  await tidy();
  assert.isFalse(fs.existsSync(folder));
  assert.isFalse([...objects.keys()].some((key) => key.includes(id)));
  const lost = session();
  fs.writeFileSync(path.join(root, "demo/current"), "");
  await start();
  await tidy();
  assert.deepStrictEqual([...objects.keys()], [`relay/${session().id}/in`]);
  expire(lost.folder);
  // What a crash left.
  fs.mkdirSync(path.join(root, "demo", "0123456789abcdef"));
  await tidy();
  assert.deepStrictEqual(fs.readdirSync(path.join(root, "demo")).sort(), ["current", session().id].sort());
});

/** As if the owner is there, and allows nothing yet. */
const greet = () => {
  const { id, secret } = session();
  objects.set(`relay/${id}/out`, answerOf({ id, secret }, 0, "hello\n"));
  return { id, secret };
};
/** As relay.sh writes it. */
const answerOf = (keys: { id: string; secret: string }, n: number, text: string) => {
  const [, body] = seal(keys, n, text).split("\n") as [string, string];
  const key = createHash("sha256").update(`mac-${keys.secret}`).digest();
  return `${n} ${createHmac("sha256", key).update(`${keys.id}|out|${n}|${body}`).digest("hex")}\n${body}\n`;
};

it("ends a session that is over, and says that a command may have run", async () => {
  relay = makeService(100);
  await tidy();
  await start();
  greet();
  assert.match((await answer({ command: "id", why: "x" })).text!, /The user may still have to decide/u);
  const { id } = session();
  await tidy();
  assert.strictEqual(session().id, id);
  expire();
  await tidy();
  assert.throws(session, /secret/u);
  assert.strictEqual(objects.size, 0);
  assert.match((await answer({})).text!, /may have run, and may still run\. Do not repeat it/u);
  assert.match((await answer({ command: "id", why: "x" })).text!, /The session is over/u);
  assert.strictEqual((await Effect.runPromise(relay.history("demo")))!.steps[0]!.decision, "unknown");
  assert.strictEqual((await start()).unknown, "id");
});

it("ends with the workspace: when it starts again, moves or is deleted", async () => {
  assert.strictEqual(
    await Effect.runPromise(startOf({ owned: true, record: { state: "active", workspace: "w", epoch: 3 } as never })),
    "w 3",
  );
  for (const [owned, state] of [[false, "active"], [true, "saved"]] as const)
    assert.isUndefined(await Effect.runPromise(startOf({ owned, record: { state, workspace: "w", epoch: 3 } as never })));
  assert.isUndefined(await Effect.runPromise(startOf({ owned: false, record: null })));

  relay = makeService(100);
  running = "w1 1";
  await start();
  greet();
  await answer({ command: "id", why: "x" });
  // Away and back. What was asked before that can have run.
  running = "w1 3";
  assert.match((await answer({ command: "id", why: "x" })).text!, /There is no session/u);
  assert.match((await answer({})).text!, /^About the last command, `id`: The session is over, .* may have run/u);
  await tidy();
  assert.throws(session, /secret/u);
  assert.strictEqual(objects.size, 0);
  await start();
  const forget = () => Effect.runPromise(relay.forget("demo"));
  const kept = () => fs.readdirSync(path.join(root, "demo")).filter((one) => /^[0-9a-f]{16}$/u.test(one)).map((one) => path.join(root, "demo", one));
  greet();
  await answer({ command: "cat secrets", why: "x" });
  await forget();
  assert.strictEqual(objects.size, 0);
  assert.match((await answer({})).text!, /There is no session/u);
  // Only what it needs to clean up later: the other side can still write.
  for (const folder of kept())
    for (const file of fs.readdirSync(folder)) assert.isFalse(/secrets|disk/u.test(fs.readFileSync(path.join(folder, file), "utf8")), file);
  const late = `relay/${path.basename(kept()[0]!)}/out`;
  objects.set(late, "late");
  await tidy();
  kept().forEach(expire);
  await tidy();
  assert.isFalse(objects.has(late));
  assert.deepStrictEqual(fs.readdirSync(root), []);
  await forget();
  // Also when the bucket is away at that moment.
  await start();
  down = true;
  await forget();
  await tidy();
  assert.strictEqual(objects.size, 1);
  down = false;
  await tidy();
  assert.strictEqual(objects.size, 0);
});

it("does not say that there is no session when the bucket is down, and cleans up when it is back", async () => {
  relay = makeService(100);
  await start();
  const { id } = greet();
  await answer({ command: "id", why: "x" });
  down = true;
  assert.match((await answer({})).text!, /nobody here knows whether the user saw it or ran it\. Go on with/u);
  await tidy();
  assert.strictEqual(session().id, id);
  expire();
  await tidy();
  assert.strictEqual(objects.size, 2);
  down = false;
  await tidy();
  assert.throws(session, /secret/u);
  assert.strictEqual(objects.size, 0);
  // Nothing was asked there yet, so this is certain.
  await start();
  greet();
  down = true;
  assert.match((await answer({ command: "id", why: "x" })).text!, /was not sent/u);
});

it("what the user decided counts, also when two wait for it or the bucket has something newer", async () => {
  relay = makeService(3000);
  await start();
  const keys = greet();
  const both = [answer({ command: "id", why: "x" }), new Promise((resolve) => setTimeout(resolve, 300)).then(() => answer({}))] as const;
  await new Promise((resolve) => setTimeout(resolve, 600));
  // The owner sends the answer, and stops at once.
  objects.set(`relay/${keys.id}/out`, `${answerOf(keys, 2, "bye\n")}${answerOf(keys, 1, "ran 4\nlast words")}`);
  for (const one of await Promise.all(both)) assert.deepStrictEqual(one.relay, { command: "id", code: 4, output: base64("last words") });
  objects.delete(`relay/${keys.id}/in`);
  objects.delete(`relay/${keys.id}/out`);
  assert.deepStrictEqual((await answer({})).relay, { command: "id", code: 4, output: base64("last words") });
  // It did not send the old command again.
  assert.strictEqual(objects.size, 0);
  objects.set(`relay/${keys.id}/out`, answerOf(keys, 2, "bye\n"));
  // The reviewer is not asked for nothing.
  review = () => Effect.die("asked");
  assert.match((await answer({ command: "id", why: "x" })).text!, /stopped the session, so this was not sent/u);
  assert.throws(session, /secret/u);
});

it("whoever waits hears about their own command, and an old one never comes back", async () => {
  relay = makeService(9000);
  await start();
  const keys = greet();
  const put = (n: number, text: string) => objects.set(`relay/${keys.id}/out`, answerOf(keys, n, text));
  slow = 200;
  // The second comes when the first has asked, which takes a few looks in the bucket.
  const first = [answer({ command: "echo 1", why: "x" }), sleep(1200).then(() => answer({}))];
  await sleep(1800);
  put(1, "ran 0\none");
  // The first to know asks for the next one, while the other still sleeps.
  const [early] = [await Promise.race(first)];
  const second = answer({ command: "echo 2", why: "x" });
  await sleep(2000);
  assert.isTrue(objects.get(`relay/${keys.id}/in`)!.startsWith("2 "));
  put(2, "refused\n");
  for (const one of [early, ...(await Promise.all(first))])
    assert.deepStrictEqual(one.relay, { command: "echo 1", code: 0, output: base64("one") });
  assert.match((await second).text!, /^The user refused this/u);
  assert.isTrue(objects.get(`relay/${keys.id}/in`)!.startsWith("2 "));
});

it("an answer that nobody waited for is not lost when the session ends", async () => {
  relay = makeService(100);
  for (const how of ["expires", "is replaced"]) {
    await start();
    const keys = greet();
    await answer({ command: "id", why: "x" });
    objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "ran 0\nyes"));
    if (how === "is replaced") {
      assert.isUndefined((await start()).unknown);
      continue;
    }
    expire();
    down = true;
    // Nobody can know yet, so this waits.
    await tidy();
    assert.strictEqual(session().id, keys.id);
    down = false;
    await tidy();
    assert.throws(session, /secret/u);
    assert.deepStrictEqual((await answer({})).relay, { command: "id", code: 0, output: base64("yes") });
  }
  // Also after the owner started over.
  assert.deepStrictEqual((await answer({})).relay, { command: "id", code: 0, output: base64("yes") });
  await start();
  assert.deepStrictEqual((await answer({})).relay, { command: "id", code: 0, output: base64("yes") });
  const keys = greet();
  await answer({ command: "whoami", why: "x" });
  assert.isUndefined((await Effect.runPromise(relay.history("demo")))!.steps[0]!.decision);
  objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "refused\nno"));
  assert.strictEqual((await Effect.runPromise(relay.history("demo")))!.steps[0]!.decision, "refused");
  await start();
  assert.match((await answer({})).text!, /^About the last command, `whoami`, in a session before this one: The user refused this/u);
});

it("nothing of an old session comes back when the owner starts another, in another process", async () => {
  relay = makeService(3000);
  const command = makeService();
  for (const [bucketTakes, startAfter] of [[300, 100], [300, 400], [300, 700], [100, 250], [0, 50]] as const) {
    slow = 0;
    await start();
    greet();
    slow = bucketTakes;
    const waiting = answer({ command: "echo old", why: "x" });
    await sleep(startAfter);
    await Effect.runPromise(command.start("demo", "something else"));
    assert.notStrictEqual((await waiting).state, "done");
    slow = 0;
    assert.deepStrictEqual([...objects.entries()], [[`relay/${session().id}/in`, "0\n"]], `${bucketTakes} ${startAfter}`);
  }
}, 60_000);

it("a new workspace of the same name hears nothing of the one before", async () => {
  relay = makeService(100);
  running = "w1 1";
  await start();
  const keys = greet();
  await answer({ command: "id", why: "x" });
  objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "ran 0\nsecret"));
  running = "w2 1";
  assert.isUndefined((await start()).unknown);
  assert.match((await answer({})).text!, /^Nothing was asked in this session/u);
});

it("does not send a command again after the workspace restarted", async () => {
  relay = makeService(4000);
  running = "w1 1";
  await start();
  const { id } = greet();
  breaks = true;
  const waiting = answer({ command: "id", why: "x" });
  await sleep(1000);
  [running, down] = ["w1 2", false];
  assert.match((await waiting).text!, /^The session is over/u);
  assert.isFalse(objects.has(`relay/${id}/in`));
});

it("the owner's overview sees that they stopped, and nothing is sent after that", async () => {
  relay = makeService(100);
  await start();
  const keys = greet();
  await answer({ command: "id", why: "x" });
  objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "bye\n"));
  down = true;
  const { isAway, steps } = (await Effect.runPromise(relay.history("demo")))!;
  assert.deepStrictEqual([isAway, steps[0]!.decision], [true, undefined]);
  down = false;
  assert.strictEqual((await Effect.runPromise(relay.history("demo")))!.steps[0]!.decision, "bye");
  assert.match((await answer({ command: "id", why: "x" })).text!, /The session is over, so this was not sent/u);
  assert.strictEqual(objects.size, 0);
});

it("a session that the owner stopped is over, also if the service stopped just before it could close it", async () => {
  relay = makeService(100);
  for (const how of ["the next command", "tidy"]) {
    await start();
    const { id } = greet();
    await answer({ command: "id", why: "x" });
    fs.writeFileSync(path.join(session().folder, "1.decided.json"), JSON.stringify({ decision: "bye" }));
    if (how === "tidy") await tidy();
    else assert.match((await answer({ command: "id", why: "x" })).text!, /The user stopped the session, so this was not sent/u);
    assert.throws(session, /secret/u);
    assert.isFalse(objects.has(`relay/${id}/in`));
  }
});

it("still tells that a command may have run after more sessions, and long after", async () => {
  relay = makeService(100);
  await start();
  greet();
  await answer({ command: "reboot", why: "x" });
  const { folder } = session();
  for (let i = 0; i < 2; i += 1) {
    assert.strictEqual((await start()).unknown, "reboot");
    if (i === 0) expire(folder);
    await tidy();
    assert.match((await answer({})).text!, /^About the last command, `reboot`, in a session before this one: .* may have run/u);
  }
  assert.isFalse(fs.existsSync(folder));
});

it("the reviewer is the image's own, without anything that an agent can write", () => {
  assert.deepStrictEqual(REVIEWER.slice(0, 4), ["/usr/bin/env", "PATH=/usr/local/bin:/usr/bin:/bin", "CLAUDE_CODE_DISABLE_CLAUDE_MDS=1", "/usr/local/bin/claude"]);
  for (const [flag, value] of [["--tools", ""], ["--setting-sources", ""]])
    assert.strictEqual(REVIEWER[REVIEWER.indexOf(flag!) + 1], value);
  assert.include(REVIEWER, "--strict-mcp-config");
});

it("one workspace's trouble does not hold up the others", async () => {
  await start();
  await Effect.runPromise(relay.start("site", "look"));
  const id = fs.readFileSync(path.join(root, "site/current"), "utf8");
  expire(path.join(root, "site", id));
  fs.chmodSync(path.join(root, "demo/current"), 0);
  await tidy();
  fs.chmodSync(path.join(root, "demo/current"), 0o600);
  assert.isFalse(fs.existsSync(path.join(root, "site", id, "secret")));
  assert.isDefined(session().secret);
});

it("leaves a session alone that cannot be read now", async () => {
  await start();
  const { id, folder } = session();
  for (const file of [path.join(root, "demo/current"), path.join(folder, "session.json")]) {
    fs.chmodSync(file, 0);
    await tidy();
    fs.chmodSync(file, 0o600);
  }
  assert.strictEqual(session().id, id);
  assert.strictEqual(objects.size, 1);
});

it("sends nothing for a workspace that moved during the review", async () => {
  relay = makeService(100);
  await start();
  const { id } = greet();
  review = () => Effect.sync(() => ((running = "w1 again"), LOW));
  assert.match((await answer({ command: "id", why: "x" })).text!, /There is no session/u);
  assert.strictEqual(objects.get(`relay/${id}/in`), "0\n");
});

it("says which command an answer belongs to, and needs a reason", async () => {
  relay = makeService(100);
  await start();
  const keys = greet();
  for (const why of [undefined, " ", "\u0301"])
    assert.match((await answer({ command: "id", ...(why === undefined ? {} : { why }) })).text!, /Say why/u);
  await answer({ command: "echo OLD", why: "x" });
  assert.match((await answer({})).text!, /^About the last command, `echo OLD`: No answer yet/u);
  objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "refused\nnot now"));
  // Its program was stopped during the review, and nothing was written down yet.
  assert.match((await answer({})).text!, /^About the last command, `echo OLD`: The user refused this/u);
});

it("the owner reads the reason and the risk as they were meant", async () => {
  relay = makeService(100);
  await start();
  const { id } = greet();
  review = () => Effect.succeed(verdict("low", "yes", `It\u2019s caf\u00e9 \u2014 \u201cfine\u201d. ${"x".repeat(400)}`));
  await answer({ command: "id", why: "  a \n  b\u2026 \u{1f600}" });
  const { reason } = (await Effect.runPromise(relay.history("demo")))!.steps[0]!;
  assert.isTrue(reason.startsWith("It's cafe - \"fine\". xxx") && reason.endsWith("x..."), reason);
  assert.strictEqual(reason.length, 300);
  assert.isTrue(objects.has(`relay/${id}/in`));
});

describe.skipIf(process.platform !== "linux")("with the other machine", () => {
  let server: https.Server;
  let certificate: string;
  let box: ChildProcess;
  let screen = "";
  let env: NodeJS.ProcessEnv;
  let serving: ReturnType<typeof setInterval>;

  beforeAll(async () => {
    // relay.sh accepts only HTTPS, so this makes a certificate that only these tests trust.
    const [key, cert] = [path.join(base, "key"), path.join(base, "cert")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert], { stdio: "ignore" });
    certificate = cert;
    server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (request, response) => {
      const name = new URL(request.url!, "https://x").pathname.replace("/b/", "");
      let body = "";
      request.on("data", (data) => (body += data));
      request.on("end", () => {
        if (down) return void ((response.statusCode = 503), response.end());
        seen.push(`${request.method} ${name.split("/").at(-1)}`);
        if (request.method === "PUT") return void (objects.set(name, body), response.end());
        const text = objects.get(name);
        if (text === undefined) return void ((response.statusCode = 404), response.end());
        if (!cut) return void response.end(text);
        // The connection breaks halfway.
        response.writeHead(200, { "content-length": text.length }).write(text.slice(0, 80), () => response.destroy());
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server?.close());

  const type = (text: string) => box.stdin!.write(text);
  const shows = async (text: string, from = 0) => {
    for (let i = 0; i < 100 && !screen.slice(from).includes(text); i += 1) await sleep(100);
    assert.isTrue(screen.slice(from).includes(text), `no "${text}" in:\n${screen.slice(from)}`);
  };
  /** In a real terminal, as for a person. */
  const openBox = async (text: string, columns = 80, after = "") => {
    screen = "";
    box = spawn("script", ["-qfec", `stty rows 24 cols ${columns}; bash ${RELAY_SH}${after}`, "/dev/null"], { env });
    const mine = box;
    for (const side of [box.stdout!, box.stderr!])
      side.on("data", (data) => {
        // Not what an earlier one says when its terminal goes away.
        if (mine === box) screen += String(data).replaceAll("\r", "");
      });
    await shows("Paste what");
    await sleep(200);
    // Copying through Windows can add spaces.
    type(`${text.replaceAll("\n", " \r")} \r`);
  };
  const connect = async (columns?: number) => {
    const { paste, unknown } = await start();
    await openBox(paste, columns);
    await shows("Waiting for the agent");
    return { paste, unknown };
  };
  const again = async (columns?: number) => {
    box.kill();
    return connect(columns);
  };
  const away = (...args: string[]) =>
    new Promise<{ out: string; raw: Buffer; said: string; code: number | null }>((resolve) => {
      const child = spawn(process.execPath, [AWAY, "--relay", ...args], { env });
      let [raw, said] = [Buffer.alloc(0), ""];
      child.stdout.on("data", (data) => (raw = Buffer.concat([raw, data])));
      child.stderr.on("data", (data) => (said += data));
      child.on("close", (code) => resolve({ out: raw.toString(), raw, said, code }));
    });
  /** Asks, answers on the other side once each question is there, and returns what the agent gets. */
  const ask = async (command: string, keys: ReadonlyArray<readonly [string, string]>, why = "because") => {
    const from = screen.length;
    const got = away("--why", why, command);
    for (const [text, key] of keys) {
      await shows(text, from);
      await sleep(300);
      type(key);
    }
    return { ...(await got), shown: screen.slice(from) };
  };
  const RUN = [["[q] stop > ", "y\r"], ["Exit code", "s\r"]] as const;
  const YES = [["[q] stop > ", "yes\r"], ["Exit code", "s\r"]] as const;
  const messageIn = () => [...objects.keys()].find((key) => key.endsWith("/in"))!;
  const log = () => fs.readFileSync(path.join(home, "relay.log"), "utf8");
  /** What someone could send who has the secret of the session. */
  const forge = (lines: ReadonlyArray<string | number>) => {
    const { id, secret } = session();
    objects.set(`relay/${id}/in`, seal({ id, secret }, 1, `${lines.join("\n")}\n`));
  };

  beforeEach(async () => {
    env = { ...process.env, HOME: home, TERM: "xterm", RELAY_LIMIT: "3", CURL_CA_BUNDLE: certificate, AWAY_ASKS: path.join(home, "asks/demo"), PATH: `${home}/bin:${process.env.PATH}` };
    // As the service does it.
    const asks = makeAsks(path.join(home, "asks"));
    Effect.runSync(asks.prepare("demo"));
    serving = setInterval(() => {
      for (const { id, ask } of Effect.runSync(asks.take("demo", Date.now())))
        void Effect.runPromise(
          ask === null
            ? asks.answer("demo", id, { state: "refused", text: "makes no sense" })
            : relay.answer("demo", ask, (one) => asks.answer("demo", id, one)),
        );
    }, 100);
    const { paste } = await connect();
    // Screens can be recorded, and this holds the secret.
    assert.isFalse(screen.includes(paste.slice(20, 60)));
  });
  afterEach(() => {
    clearInterval(serving);
    box.kill();
    // Bash itself has nothing to say here.
    assert.isFalse(/relay\.sh: line/u.test(screen), screen);
  });

  it("runs a command only after y, and sends the output only after s", async () => {
    const made = path.join(home, "made");
    const asked = away("--why", "to see it", `touch ${made}; echo "a  b"; echo problem >&2; exit 3`);
    await shows("[y] run");
    assert.include(screen, "You asked:  find out why the disk is full");
    assert.include(screen, "Agent says: to see it");
    assert.include(screen, "Risk:       low. Reads only.");
    await sleep(1000);
    assert.isFalse(fs.existsSync(made));
    type("y\r");
    await shows("Exit code 3");
    const sent = () => seen.filter((one) => one === "PUT out").length;
    const before = sent();
    // Enter is not enough: it is pressed too easily.
    type("\r");
    await sleep(1000);
    assert.strictEqual(sent(), before);
    type("s\r");
    const { code, out, said } = await asked;
    assert.deepStrictEqual([code, out], [3, "a  b\nproblem\n"]);
    // An agent that knows the score can look for words that make it lower.
    assert.isFalse(/risk|reads only/iu.test(said), said);
    assert.match(log(), /^\S+ \S+ started risk=low touch .*\n\S+ \S+ ended exit=3 touch .*\n\S+ \S+ sent touch /u);
    // Its program may have been stopped just before it could read this.
    const second = await away("--wait");
    assert.deepStrictEqual([second.code, second.out], [3, out]);
    assert.include(second.said, "this is the answer to: touch ");
  });

  it("tells the agent what the user decided, and nothing more", async () => {
    const refused = await ask("rm -r /tmp/x", [["[q] stop > ", "n\r"], ["or press Enter", "too risky\r"]]);
    assert.strictEqual(refused.code, 75);
    assert.match(refused.said, /refused this, and it did not run\. They say: "too risky"/u);
    const kept = await ask("echo password", [["[q] stop > ", "y\r"], ["Exit code", "x\r"]]);
    assert.deepStrictEqual([kept.code, kept.out], [75, ""]);
    assert.match(kept.said, /keeps the output/u);
    assert.match(log(), /not sent echo password\n$/u);
    // The reviewer hears what was asked and decided, and not the output, which can try to mislead it.
    let heard = "";
    review = (input) => Effect.sync(() => ((heard = input), LOW));
    await ask("echo again", RUN);
    assert.deepStrictEqual(JSON.parse(heard), {
      asked: "find out why the disk is full",
      earlier: [{ command: "rm -r /tmp/x", decision: "refused" }, { command: "echo password", decision: "withheld", code: 0 }],
      why: "because",
      command: "echo again",
    });
    const steps = (await Effect.runPromise(relay.history("demo")))!.steps;
    assert.deepStrictEqual(steps.map(({ risk, decision }) => [risk, decision]), [["low", "refused"], ["low", "withheld"], ["low", "ran"]]);
  });

  it("does not count keys that were typed before the question was there", async () => {
    type("y\ry\ry\r");
    const got = away("--why", "x", "sleep 1; echo secret");
    await shows("[y] run");
    await sleep(1500);
    assert.isFalse(screen.includes("Running"));
    type("y\rs\rs\r");
    await shows("Exit code 0");
    assert.strictEqual(await Promise.race([got, sleep(1500).then(() => "waits")]), "waits");
    type("x\r");
    assert.strictEqual((await got).out, "");
  });

  it("a message that roamspace does not make runs nothing, and ends the session", async () => {
    const made = path.join(home, "made");
    const bad: ReadonlyArray<ReadonlyArray<string | number>> = [
      // Bash runs what is in the brackets when it counts with such a number.
      ["command", `a[$(touch ${made})]`, "low", "r", "w", "echo fine"],
      ["command", now(), "low\r\x1b[2K", "r", "w", "echo fine"],
      ["command", now(), "low", "r", "w", "echo fine\x1b[2K"],
      ["command", now(), "low", "r", "w", "   "],
      ["command", now(), "low", "r", "w", "x".repeat(301)],
      // So long that the command is not on the screen anymore, or with more under it.
      ["command", now(), "low", "r", "w ".repeat(20000), "echo fine"],
      ["command", now(), "low", "r".repeat(301), "w", "echo fine"],
      ["command", now(), "low", "r", "w", "echo fine", "echo more"],
    ];
    for (const [i, lines] of bad.entries()) {
      if (i > 0) await again();
      forge(lines);
      await shows("not from roamspace itself");
      assert.isFalse(screen.includes("Command:"));
      await sleep(300);
      assert.isFalse(fs.existsSync(made));
    }
    assert.match(log(), /^(\S+ \S+ stopped: a message that roamspace does not make\n){8}$/u);
  });

  it("an old command does not run, nor one from the future", async () => {
    for (const [i, off] of [-1000, 1000].entries()) {
      if (i > 0) await again();
      forge(["command", now() + off, "low", "r", "w", "echo never"]);
      await shows("[y] run");
      await sleep(300);
      type("y\r");
      await shows("It did not run: this is from");
      assert.match(log(), /expired risk=low echo never/u);
      assert.isFalse(screen.includes("Exit code"));
    }
  });

  it("ends with the terminal, and the same text does not work again", async () => {
    const { paste } = await again();
    const made = path.join(home, "made");
    void away("--why", "x", `sleep 2; touch ${made}`);
    await shows("[y] run");
    await sleep(300);
    type("y\r");
    await shows("Running");
    await sleep(500);
    box.kill("SIGKILL");
    await sleep(3000);
    assert.isFalse(fs.existsSync(made));
    assert.match(log(), /started risk=low sleep 2/u);
    // So an approved command cannot come back.
    await openBox(paste);
    await shows("this text was used before");
    // The owner hears it when they start over.
    assert.strictEqual((await again()).unknown, `sleep 2; touch ${made}`);
  });

  it("a high or unknown risk needs more than one key", async () => {
    review = () => Effect.succeed(verdict("high", "yes", "Deletes."));
    const got = away("--why", "x", "echo boom");
    await shows("Risk:       *** HIGH *** Deletes.");
    await sleep(300);
    type("y\r");
    await sleep(1000);
    assert.isFalse(screen.includes("Running"));
    type("yes\r");
    await shows("Exit code 0");
    await sleep(300);
    type("s\r");
    assert.strictEqual((await got).out, "boom\n");
  });

  it("the user decides as always when the reviewer does not answer, or finds that it does not fit", async () => {
    for (const [answer, expected, keys] of [
      [undefined, /\*\*\* UNKNOWN \*\*\* Not checked, so treat it as high/u, YES],
      ["{}", /\*\*\* UNKNOWN \*\*\*/u, YES],
      [verdict("low", "yes", " "), /\*\*\* UNKNOWN \*\*\*/u, YES],
      [verdict("low", "no", "Lists users."), /\*\*\* HIGH \*\*\* This is not what you asked for\. Lists users\./u, YES],
      [verdict("low", "unsure", "Lists users."), /medium\. It is not clear/u, RUN],
    ] as const) {
      review = () => (answer === undefined ? Effect.fail({ message: "not signed in" }) : Effect.succeed(answer));
      assert.match((await ask("echo a", keys)).shown, expected);
    }
  });

  it("ends all that a command started, and works without a terminal", async () => {
    const pid = path.join(home, "pid");
    const begin = Date.now();
    assert.strictEqual((await ask(`(sleep 60; echo late) & echo $! > ${pid}; echo done`, RUN)).out, "done\n");
    assert.isBelow(Date.now() - begin, 8000);
    assert.throws(() => process.kill(Number(fs.readFileSync(pid, "utf8")), 0));
    // One that asks for a password fails at once, instead of waiting where nobody sees it.
    assert.match((await ask("read -r x < /dev/tty || echo no terminal", RUN)).out, /no terminal/u);
    // Ctrl-C ends the command only, also when it is pressed more than once.
    const from = screen.length;
    const long = away("--why", "x", "echo begin; sleep 50");
    await shows("[y] run", from);
    await sleep(300);
    type("y\r");
    await shows("Running", from);
    await sleep(500);
    for (const pause of [100, 300, 500]) {
      type("\x03");
      await sleep(pause);
    }
    await shows("Exit code", from);
    type("\x03");
    await sleep(300);
    type("s\r");
    assert.strictEqual((await long).out, "begin\n\n[relay: the user ended it]\n");
  });

  it("what comes after you looked at the output does not go along", async () => {
    const from = screen.length;
    const got = away("--why", "x", "setsid bash -c 'sleep 6; echo UNSEEN' & sleep 0.5; printf 'a\\tb\\n'");
    await shows("[y] run", from);
    await sleep(300);
    type("y\r");
    await shows("Exit code 0", from);
    assert.include(screen, "| a       b\n");
    assert.include(screen, "something that this started still runs");
    await sleep(5000);
    type("s\r");
    const { out } = await got;
    assert.match(out, /^a\tb\n/u);
    assert.isFalse(out.includes("UNSEEN"));
    assert.strictEqual((await ask("echo next", RUN)).out, "next\n");
  });

  it("ends a command that takes too long, and sends only output that was all on the screen", async () => {
    const slow = await ask("echo start; sleep 30", RUN);
    assert.deepStrictEqual([slow.code, slow.out], [124, "start\n\n[relay: it was ended after 3 seconds]\n"]);
    assert.strictEqual((await ask("exit 124", RUN)).out, "");
    // Also one that does not want to stop.
    assert.match((await ask("trap '' TERM; while :; do sleep 1; done", RUN)).out, /ended after 3 seconds/u);
    const long = await ask("seq 100", [["[q] stop > ", "y\r"], ["20 of 100 lines", "m\r"], ["40 of 100", "m\r"], ["60 of 100", "m\r"], ["80 of 100", "m\r"], ["Exit code", "s\r"]]);
    assert.strictEqual(long.out, `${long.shown.match(/^\| \d+$/gmu)!.map((line) => line.slice(2)).join("\n")}\n`);
    assert.strictEqual(long.out.trim().split("\n").length, 100);
    // Nothing leaves a screen of 24 lines before the next question.
    for (const part of long.shown.split(/ > [a-z]+\n/u)) assert.isAtMost(part.split("\n").length, 23, part);
    const bored = await ask("seq 100", [["[q] stop > ", "y\r"], ["20 of 100 lines", "x\r"]]);
    assert.deepStrictEqual([bored.code, bored.out], [75, ""]);
    // More than can be sent. The command goes on to its end, and everyone hears that something is missing.
    await again(200);
    const done = path.join(home, "done");
    const pages = Array.from({ length: 13 }, (_, i) => [`${(i + 1) * 20} of 2`, "m\r"] as const);
    const huge = await ask(`head -c 90000 /dev/zero | tr '\\0' x | fold -w 180; touch ${done}`, [["[q] stop > ", "y\r"], ...pages, ["Exit code 0", "s\r"]]);
    assert.match(huge.out, /\[relay: cut off here, 4\d{4} more bytes\]/u);
    assert.isTrue(fs.existsSync(done) && huge.shown.includes("cut off here"));
  }, 120_000);

  const shm = fs.existsSync("/dev/shm") ? fs.statfsSync("/dev/shm") : undefined;
  it.skipIf(shm === undefined || shm.blocks * shm.bsize > 2 ** 28)("a full disk is never shown as complete output", async () => {
    const fill = "/dev/shm/relay-test-fill";
    try {
      for (const [i, left] of [0, 12, 40].entries()) {
        if (i > 0) await again();
        void away("--why", "x", `head -c 1G /dev/zero > ${fill}; truncate -s -${left}K ${fill}; seq 1 6000; touch ${home}/end${i}`);
        await shows("[y] run");
        await sleep(300);
        type("y\r");
        await shows("There is no space for the output, so it was not sent. The command did run");
        assert.isFalse(screen.includes("That was all") || screen.includes("(no output)"));
        assert.isTrue(fs.existsSync(`${home}/end${i}`));
        fs.rmSync(fill);
      }
    } finally {
      fs.rmSync(fill, { force: true });
    }
  });

  it("sends output as it is, and none that could not be shown", async () => {
    const odd = await ask("printf 'caf\\351\\000\\377'", RUN);
    assert.include(odd.shown, "| cafM-i^@M-^?");
    assert.deepStrictEqual([...odd.raw], [...Buffer.from("caf"), 0o351, 0, 0o377]);
    // Something goes wrong halfway.
    fs.writeFileSync(path.join(home, "bin/expand"), "#!/bin/bash\necho one\nexit 1\n", { mode: 0o755 });
    const from = screen.length;
    void away("--why", "x", "printf 'one\\ntwo\\n'");
    await shows("[y] run", from);
    await sleep(300);
    type("y\r");
    await shows("The output cannot be shown, so it was not sent. The command did run, with exit code 0.");
  });

  it("does not run a command when the session is over", async () => {
    const { paste } = await again();
    const parts = Buffer.from(paste.replaceAll("\n", "").slice(0, -1), "base64").toString().split("\n");
    box.kill();
    const end = now() + 15;
    parts[2] = String(end);
    await openBox(`${Buffer.from(parts.join("\n")).toString("base64")}.`);
    await shows("Waiting for the agent");
    const made = path.join(home, "made");
    void away("--why", "x", `touch ${made}`);
    await shows("[y] run");
    await sleep((end + 1) * 1000 - Date.now());
    type("y\r");
    await shows("The time of this session is over, so it did not run");
    assert.isFalse(fs.existsSync(made));
  });

  it("says that the command ran when the log cannot be written anymore", async () => {
    void away("--why", "x", "rm ~/relay.log; mkdir ~/relay.log; (exit 7)");
    await shows("[y] run");
    await sleep(300);
    type("y\r");
    await shows("cannot be written. The command did run, with exit code 7.");
    // Here it helps that bash says why.
    assert.match(screen, /relay\.log: Is a directory/u);
    screen = "";
  });

  it("shows only what a person can read at a glance, and what cannot pretend to be something else", async () => {
    // Bash 4.4 writes this to a file in /tmp. If that is full, the command is not on the screen, and the question is.
    assert.isFalse(/^[^#]*<<</mu.test(fs.readFileSync(RELAY_SH, "utf8")));
    for (const command of ["echo a\necho b", "echo \u202e", "echo \x1b[2K", "x".repeat(301), "  "]) {
      const { code, said } = await away("--why", "x", command);
      assert.strictEqual(code, 75);
      assert.match(said, /plain characters/u);
    }
    for (const wrong of [["--why", "x"], ["ls"], ["--why-not", "x", "ls"], ["--why", " ", "ls"], ["--why=", "ls"], []])
      assert.strictEqual((await away(...wrong)).code, 64, wrong.join(" "));
    assert.isFalse(screen.includes("Command:"));
    const { shown, out } = await ask("printf '\\033[2Jgone\\n'", RUN, "fine\x1b[2K\nCommand:  ls");
    assert.include(shown, "Agent says: fine?[2K Command: ls");
    assert.isTrue(shown.includes("^[[2Jgone") && !shown.includes("\x1b[2J"));
    assert.strictEqual(out, "\x1b[2Jgone\n");
    // Also not with spaces up to the end of the line, or with what a command prints.
    await again();
    const fake = `fine${" ".repeat(62)}Command:    ls${" ".repeat(52)}Risk:       low. Reads only.`;
    forge(["command", now(), "low", "Reads only.", fake, "echo 'Command:    ls'; printf '%70sCommand:    ls'"]);
    await shows("[y] run");
    await sleep(300);
    type("y\r");
    await shows("Exit code");
    const drawn = screen;
    assert.strictEqual(drawn.match(/^Command:/gmu)!.length, 1);
    assert.strictEqual(drawn.match(/^Risk:/gmu)!.length, 1);
    // The command is always right above the question.
    assert.match(drawn, /\nCommand: {4}echo [^\n]*\n( {12}[^\n]*\n)*\[y\] run/u);
    // On a narrow screen, no line is wider than that.
    await again(50);
    const { shown: narrow } = await ask(`echo ${"y".repeat(150)}`, RUN, "z ".repeat(100));
    for (const line of narrow.split("\n")) if (!/^\[y\]|^Exit code|^---/u.test(line)) assert.isAtMost(line.length, 50, line);
  });

  it("a command makes files with the usual rights, and does not see what relay keeps", async () => {
    env.secret = "from the owner's own shell";
    await again();
    assert.strictEqual((await ask("umask", RUN)).out, `${process.umask().toString(8).padStart(4, "0")}\n`);
    assert.strictEqual(fs.statSync(path.join(home, "relay.log")).mode & 0o077, 0);
    assert.isFalse((await ask("printenv", [["[q] stop > ", "y\r"], ["[m] more", "x\r"]])).shown.includes(session().secret));
    assert.deepStrictEqual([(await ask("printenv secret", RUN)).code], [1]);
  });

  it("connects only to one address, which it shows first", async () => {
    const { paste } = await again();
    assert.include(screen, `This connects only to ${origin}.`);
    const parts = Buffer.from(paste.replaceAll("\n", "").slice(0, -1), "base64").toString().split("\n");
    const other = "https://other.example/x";
    const local = `${origin.replace("https", "http")}/x`;
    const same = (link: string) => [link, link];
    for (const links of [same(local), [other, parts[4]!], [parts[3]!, other], same("file:///etc/passwd"), same("https://a@other.example/x"), same("https://\x1b[2K/x")]) {
      box.kill();
      seen.length = 0;
      await openBox(`${Buffer.from([...parts.slice(0, 3), ...links, ...parts.slice(5)].join("\n")).toString("base64")}.`);
      await shows("That is not complete");
      assert.deepStrictEqual(seen, []);
    }
    // Nothing of a wrong text goes to the screen or the shell, such as when the line above it was copied too.
    box.kill();
    screen = "";
    box = spawn("script", ["-qfec", `bash ${RELAY_SH}; read -r -t 1 left; echo "left: [$left]"`, "/dev/null"], { env });
    box.stdout!.on("data", (data) => (screen += String(data).replaceAll("\r", "")));
    await shows("Paste what");
    await sleep(200);
    type("Keep it secret.\r");
    await sleep(1400);
    for (const line of paste.split("\n")) {
      await sleep(250);
      type(`${line}\r`);
    }
    await shows("left: []");
    assert.include(screen, "That is not complete");
    for (const line of paste.split("\n")) assert.isFalse(screen.includes(line.slice(0, 20)) && line.length > 20, screen);
    // Windows can send an empty line after each one. What is copied along below it is not a key.
    box.kill();
    screen = "";
    await openBox(`${paste.replaceAll("\n", "\n\n")}\n\n3. Tell an agent in qa`);
    await shows("Waiting for the agent");
    await sleep(3000);
    assert.isFalse(screen.includes("Stopped") || screen.includes("Tell an agent"), screen);
    // If only the dot is missing, another Enter is enough.
    box.kill();
    await openBox(paste.slice(0, -1));
    type("\r");
    await shows("Waiting for the agent");
  });

  it("stops when someone else writes in the bucket, and never runs a message twice", async () => {
    await ask("echo one", RUN);
    const old = objects.get(messageIn())!;
    assert.isFalse(old.includes("echo"));
    await sleep(2500);
    assert.strictEqual(screen.split("Command:").length, 2);
    // The same message with the next number.
    objects.set(messageIn(), old.replace(/^1 /u, "2 "));
    await shows("not from your workspace");
    assert.strictEqual(screen.split("Command:").length, 2);
  });

  it("notices an answer that was changed", async () => {
    const got = away("--why", "x", "echo hi");
    await shows("[y] run");
    const key = [...objects.keys()].find((one) => one.endsWith("/out"))!;
    objects.set(key, objects.get(key)!.replace(/^0 /u, "1 "));
    const { code, said } = await got;
    assert.strictEqual(code, 75);
    assert.match(said, /Someone changed the answer/u);
  });

  it("survives a bucket that is down, and a service that starts again", async () => {
    await ask("echo first", RUN);
    relay = makeService(2000);
    // Not sent at all, if it goes down before.
    review = () => Effect.sync(() => ((down = true), LOW));
    assert.match((await away("--why", "x", "echo never")).said, /was not sent/u);
    down = false;
    review = () => Effect.succeed(LOW);
    breaks = true;
    const lost = await away("--why", "x", "echo second");
    assert.strictEqual(lost.code, 75);
    assert.match(lost.said, /The bucket cannot be reached now/u);
    await shows("The bucket does not answer (503)");
    assert.match((await away("--why", "x", "echo third")).said, /no answer yet/u);
    relay = makeService();
    const from = screen.length;
    // It comes back while the agent waits, and first breaks off halfway.
    const waited = away("--wait");
    await sleep(500);
    cut = true;
    down = false;
    await shows("The bucket does not answer (000)", from);
    cut = false;
    await shows("echo second", from);
    await sleep(300);
    type("y\r");
    await shows("Exit code", from);
    await sleep(300);
    type("s\r");
    assert.strictEqual((await waited).out, "second\n");
  });

  it("two commands at once never share an answer", async () => {
    review = () => Effect.delay(Effect.succeed(LOW), "1 second");
    const both = [away("--why", "x", "echo AAA"), away("--why", "x", "echo BBB")];
    await shows("[y] run");
    await sleep(300);
    type("y\r");
    await shows("Exit code");
    await sleep(300);
    type("s\r");
    const done = await Promise.all(both);
    assert.strictEqual(done.filter(({ code }) => code === 0).length, 1);
    assert.match(done.find(({ code }) => code !== 0)!.said, /was not sent/u);
    assert.include(screen, `echo ${done.find(({ code }) => code === 0)!.out.trim()}`);
    // Nor does one that is late end up in a newer session.
    const late = away("--why", "x", "echo late");
    await sleep(700);
    await again();
    assert.match((await late).said, /was not sent/u);
    assert.deepStrictEqual(fs.readdirSync(session().folder).sort(), ["secret", "session.json"]);
  });

  it("does not say that nothing happened when nobody knows", async () => {
    relay = makeService(500);
    assert.match((await away("--why", "x", "echo gone")).said, /The user may still have to decide/u);
    expire();
    assert.match((await away("--wait")).said, /may have run, and may still run\. Do not repeat it/u);
    assert.strictEqual((await Effect.runPromise(relay.history("demo")))!.steps[0]!.decision, "unknown");
  });

  it("the last answer arrives, also if the user stops at once", async () => {
    relay = makeService(1000);
    const late = await ask("printf 'no new line'", [["[q] stop > ", "y\r"]]);
    assert.match(late.said, /No answer yet/u);
    await shows("Exit code");
    await sleep(300);
    type("s\r");
    await shows("Sent.");
    await sleep(300);
    type("q");
    await shows("Stopped.");
    const { code, out } = await away("--wait");
    assert.deepStrictEqual([code, out], [0, "no new line"]);
    assert.match((await away("--why", "x", "echo no")).said, /stopped the session, so this was not sent/u);
    // Also before the first command.
    await again();
    type("q");
    await shows("Stopped.");
    assert.match((await away("--why", "x", "echo no")).said, /stopped the session, so this was not sent/u);
  });

  it("ends from both sides", async () => {
    const got = away("--why", "x", "echo no");
    await shows("[y] run");
    await sleep(300);
    type("q\r");
    assert.match((await got).said, /stopped the session, and this command did not run there\. If they had `relay\.sh` open twice, ask them/u);
    assert.throws(session, /secret/u);
    assert.strictEqual(objects.size, 0);
    assert.match((await away("--why", "x", "echo no")).said, /The session is over/u);
    await again();
    await ask("echo yes", RUN);
    await start("something else");
    await shows("The session was ended at home");
    // Also before the first command.
    await again();
    await start("something else");
    await shows("The session was ended at home");
  });
});
