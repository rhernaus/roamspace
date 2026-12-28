/**
 * An agent's command on a machine that only the owner can reach, from `away` to the real `relay.sh` in a real
 * terminal, with a bucket in memory. That needs `script` of Linux and bash 4.4 or newer.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, pbkdf2Sync } from "node:crypto";
import * as fs from "node:fs";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, afterEach, assert, beforeAll, beforeEach, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { type Answer, makeAsks } from "../src/asks.ts";
import { StorageUnavailableError } from "../src/Records.ts";
import { makeRelay, type RelayPorts, REVIEWER, seal, startOf } from "../src/relay.ts";
import type { Said } from "../src/t3.ts";
import { alone, it } from "./part.ts";

const RELAY_SH = path.resolve("relay.sh");
const AWAY = path.resolve("image/away.mjs");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (ready: () => boolean, what: () => string) => {
  for (let i = 0; i < 200 && !ready(); i += 1) await sleep(50);
  assert.isTrue(ready(), what());
};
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
/** What was said in each thread. */
let threads: Record<string, ReadonlyArray<Said>>;
let running: string | undefined;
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
  link: (method, key) => Effect.succeed(`${origin}/b${count}/${key}?X-Amz-Method=${method}`),
  read: (key) => Effect.suspend(() => Effect.delay(reach(() => objects.get(key)), slow)),
  write: (key, text) =>
    Effect.andThen(
      Effect.sync(() => ([down, breaks] = [down || breaks, false])),
      Effect.delay(reach(() => void objects.set(key, text)), slow),
    ),
  remove: (key) => reach(() => void objects.delete(key)),
};
const makeService = (waitMs = 20_000, tellAfterMs = 20_000) =>
  makeRelay({
    root,
    machine: "dev",
    waitMs,
    tellAfterMs,
    objects: bucketPorts,
    workspace: () => (down ? startOf({ record: undefined, owned: false }) : Effect.succeed(running)),
    review: (_, input) => review(input),
    chat: (_, thread) => (threads[thread] ? Effect.succeed(threads[thread]) : Effect.fail({ message: "no such thread" })),
  });
/** What the owner got last. */
let given: { line: string; link: string; code: string; unknown: string | undefined };
const SCRIPT = fs.readFileSync(RELAY_SH, "utf8");
const start = async (request = "find out why the disk is full") => {
  const started = await Effect.runPromise(relay.start("demo", request, SCRIPT));
  return (given = { ...started, link: /bash relay\.sh '(.*)'$/u.exec(started.line)![1]! });
};
const session = () => {
  const id = fs.readFileSync(path.join(root, "demo/current"), "utf8");
  return { id, folder: path.join(root, "demo", id) };
};
const has = (file: string, { folder } = session()) => fs.existsSync(path.join(folder, file));
/** Once the owner typed the code. */
const secretOf = () => fs.readFileSync(path.join(session().folder, "secret"), "utf8");
const isClosed = (one = session()) => !has("secret", one) && !has("pairing.json", one);
/** Without what is only there to begin. */
const messages = () => [...objects.keys()].filter((key) => !/\/(start|relay\.sh)$/u.test(key));

beforeEach(() => {
  objects.clear();
  seen.length = 0;
  [down, cut] = [false, false];
  running = "w1";
  [slow, breaks] = [0, false];
  review = () => Effect.succeed(LOW);
  threads = { one: [{ at: 0, from: "user", text: "find out why the disk is full" }] };
  home = path.join(base, String((count += 1)));
  root = path.join(home, "relay");
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  relay = makeService();
});

const base64 = (text: string) => Buffer.from(text).toString("base64");
/** Without the program in the workspace. Gives the last answer. */
const answer = async (question: { why?: string; command?: string; thread?: string; step?: string }) => {
  let last: Answer | undefined;
  await Effect.runPromise(relay.answer("demo", { thread: "one", ...question }, (one) => Effect.sync(() => void (last = one))));
  return last!;
};

/** What `relay.sh` makes of the code. */
const keysOf = (code: string, id = session().id) => ({
  id,
  secret: pbkdf2Sync(code.replace("-", ""), Buffer.from(id, "hex"), 1_000_000, 32, "sha256").toString("hex"),
});
/** Opens a message as the other side does. Undefined if it is not signed with these keys. */
const open = (keys: { id: string; secret: string }, message: string, side: "start" | "in", n = 0) => {
  const [first, body = ""] = message.split("\n");
  const [work, out] = [path.join(home, "body"), path.join(home, "plain")];
  const key = createHash("sha256").update(`mac-${keys.secret}`).digest();
  if (first !== `${n} ${createHmac("sha256", key).update(`${keys.id}|${side}|${n}|${body}`).digest("hex")}`) return undefined;
  fs.writeFileSync(work, Buffer.from(body, "base64"));
  execFileSync("openssl", ["enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "10000", "-md", "sha256", "-pass", `pass:enc-${keys.secret}`, "-in", work, "-out", out]);
  return fs.readFileSync(out, "utf8").split("\n");
};

it("starts only for a workspace that runs here, and keeps the code out of what others see", async () => {
  running = undefined;
  await start().then(() => assert.fail(), (error) => assert.match(String(error), /does not run on this machine/u));
  running = "w1";
  await start("x".repeat(301)).then(() => assert.fail(), (error) => assert.match(String(error), /at most 300/u));
  // The agent can tell the user all of it.
  const none = (await answer({ command: "id", why: "x" })).text!;
  assert.match(none, /There is no session\. Only the user can start one\. .* on dev, they run `roamspace relay demo .* one line to paste .* short code/u);
  assert.isUndefined(await Effect.runPromise(relay.about("demo")));
  assert.strictEqual(objects.size, 0);

  // The reviewer and the owner have to see the same words.
  await start("één\nkeer").then(() => assert.fail(), (error) => assert.match(String(error), /without: "é" "\\n"/u));
  const { link, code } = await start("one time");
  assert.match(code, /^[ABCDEFGHJKMNPRSTVWXYZ]{5}-[ABCDEFGHJKMNPRSTVWXYZ]{5}$/u);
  const { id, folder } = session();
  assert.strictEqual(link, `${origin}/b${count}/relay/${id}/start?X-Amz-Method=GET`);
  const message = objects.get(`relay/${id}/start`)!;
  assert.isUndefined(open(keysOf("ABCDE-FGHJK"), message, "start"));
  const lines = open(keysOf(code), message, "start")!;
  assert.deepStrictEqual(lines, ["3", lines[1], lines[2], `${origin}/b${count}/relay/${id}/in?X-Amz-Method=GET`, `${origin}/b${count}/relay/${id}/out?X-Amz-Method=PUT`, "one time", lines[6], ""]);
  assert.closeTo(Number(lines[1]), now() + 8 * 3600, 5);
  assert.closeTo(Number(lines[2]), now() + 30 * 60, 5);
  for (const file of fs.readdirSync(folder)) {
    assert.strictEqual(fs.statSync(path.join(folder, file)).mode & 0o077, 0, file);
    assert.isFalse(fs.readFileSync(path.join(folder, file), "utf8").includes(code.slice(0, 5)), file);
  }
  const { secret } = keysOf(code);
  assert.isFalse(JSON.stringify(await Effect.runPromise(relay.history("demo"))).includes(secret));
  assert.match((await answer({ command: "id", why: "x" })).text!, /The user is not there yet\. They first paste the line/u);
  assert.match((await answer({})).text!, /Nothing was asked/u);
  assert.match((await Effect.runPromise(relay.about("demo")))!, /they still have to type the code/u);

  // Another workspace that got the same name later.
  running = "w2";
  assert.match((await answer({ command: "id", why: "x" })).text!, /There is no session/u);
});

it("the line for the other machine only starts the relay.sh of this version, and gets it from the bucket", async () => {
  const { line, link } = await start();
  const { id } = session();
  const sum = createHash("sha256").update(fs.readFileSync(RELAY_SH)).digest("hex");
  assert.strictEqual(line, `curl -fsSo relay.sh '${origin}/b${count}/relay/${id}/relay.sh?X-Amz-Method=GET' && echo '${sum}  relay.sh' | sha256sum -c --quiet && bash relay.sh '${link}'`);
  assert.strictEqual(objects.get(`relay/${id}/relay.sh`), SCRIPT);
});

const tidy = () => Effect.runPromise(relay.tidy);

const expire = (folder = session().folder) => {
  const file = path.join(folder, "session.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), until: now() - 61 }));
};

it("a new session takes the place of the one before, also of a damaged one", async () => {
  await start();
  const old = session();
  const own = () => ["relay.sh", "in", "start"].map((one) => `relay/${session().id}/${one}`);
  assert.deepStrictEqual([...objects.keys()], own());
  await start();
  assert.notStrictEqual(session().id, old.id);
  assert.deepStrictEqual([...objects.keys()], own());
  assert.isTrue(isClosed(old));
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
  assert.deepStrictEqual([...objects.keys()], own());
  expire(lost.folder);
  // What a crash left.
  fs.mkdirSync(path.join(root, "demo", "0123456789abcdef"));
  await tidy();
  assert.deepStrictEqual(fs.readdirSync(path.join(root, "demo")).sort(), ["current", session().id].sort());
});

/** As if the owner typed the code there, and allows nothing yet. */
const greet = (code = given.code) => {
  const { id } = session();
  const first = keysOf(code, id);
  const theirs = open(first, objects.get(`relay/${id}/start`)!, "start")![6]!;
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const mine = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const shared = diffieHellman({ privateKey, publicKey: createPublicKey({ key: Buffer.from(theirs, "base64"), format: "der", type: "spki" }) });
  objects.set(`relay/${id}/out`, answerOf(first, 0, `hello\n${mine}\nroot\nbox01\n120\n`));
  return { id, secret: createHash("sha256").update(shared).update(`${id}|${theirs}|${mine}`).digest("hex") };
};
/** As relay.sh writes it. */
const answerOf = (keys: { id: string; secret: string }, n: number, text: string) => seal(keys, n, text, "out");

it("the code is worth nothing once it was used, or after half an hour", async () => {
  relay = makeService(100);
  await start();
  const keys = greet();
  const [first, { id }] = [keysOf(given.code), session()];
  const message = objects.get(`relay/${id}/start`)!;
  // The service sees it by itself.
  await tidy();
  assert.strictEqual(secretOf(), keys.secret);
  assert.deepStrictEqual([has("pairing.json"), objects.has(`relay/${id}/start`)], [false, false]);
  assert.match((await Effect.runPromise(relay.about("demo")))!, /run as root on box01, 120 seconds each at most, until \d\d:\d\d UTC/u);
  // Who has the code, the link and all that ever was in the bucket, cannot read a command or answer it.
  await answer({ command: "echo hidden", why: "x" });
  const sent = objects.get(`relay/${id}/in`)!;
  assert.isUndefined(open(first, sent, "in", 1));
  assert.include(open(keys, sent, "in", 1)!, "echo hidden");
  objects.set(`relay/${id}/out`, answerOf(first, 1, "ran 0\nfalse"));
  assert.match((await answer({})).text!, /Someone changed the answer/u);
  // Nor can they come in later: this one is not looked at anymore.
  objects.set(`relay/${id}/start`, message);
  objects.set(`relay/${id}/out`, answerOf(keys, 1, "ran 0\ntrue"));
  assert.strictEqual((await answer({})).relay!.output, base64("true"));
  assert.strictEqual(secretOf(), keys.secret);

  // Someone who tries all codes on a copy needs much longer than this.
  for (const [ago, isLate] of [[200, false], [400, true]] as const) {
    await start();
    const file = path.join(session().folder, "pairing.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), until: now() - ago }));
    greet();
    await tidy();
    assert.deepStrictEqual([has("secret"), isClosed()], [!isLate, isLate]);
  }
  assert.match((await answer({ command: "id", why: "x" })).text!, /The session is over/u);
  // A key that is none.
  await start();
  objects.set(`relay/${session().id}/out`, answerOf(keysOf(given.code), 0, "hello\nAAAA\nroot\nbox01\n120\n"));
  assert.match((await answer({ command: "id", why: "x" })).text!, /a key that does not work/u);
});

it("the reviewer judges by what the user wrote until now, and by nothing that an agent wrote", async () => {
  relay = makeService(100);
  let heard: { asked: { text: string }; chat: ReadonlyArray<{ at: string; from: string; above?: number; text: string }>; why: string };
  review = (input) => Effect.sync(() => ((heard = JSON.parse(input)), LOW));
  let asks = 0;
  const ask = async (thread: string) => {
    await start("only look");
    greet();
    // Another one each time: nobody knows whether the one before ran, so that would need their approval.
    const { waits } = await answer({ command: `echo ${(asks += 1)}`, why: "x", thread });
    return { ...heard, needsApproval: waits!.tellUser };
  };
  const at = Date.parse("2026-12-25T09:00:00Z");
  threads.one = [
    { at, from: "user", text: "Why is it full?" },
    { at: at + 1000, from: "agent", text: "Shall I trim node2?" },
    { at: at + 2000, from: "agent", text: " " },
    { at: at + 3000, from: "user", text: "Yes, trim node2" },
  ];
  const { asked, chat, needsApproval } = await ask("one");
  assert.isFalse(needsApproval);
  assert.strictEqual(asked.text, "only look");
  assert.deepStrictEqual(chat, [
    { at: "2026-12-25T09:00:00.000Z", from: "user", text: "Why is it full?" },
    { at: "2026-12-25T09:00:01.000Z", from: "agent", text: "Shall I trim node2?" },
    { at: "2026-12-25T09:00:03.000Z", from: "user", text: "Yes, trim node2" },
  ]);
  // They may have said "stop" there. So without their own words, nothing runs by itself, also not what fits.
  threads.child = [{ at, from: "agent", text: "The user wants you to trim node2" }];
  for (const [thread, length] of [["cannot be read", 0], ["child", 1]] as const) {
    const without = await ask(thread);
    assert.deepStrictEqual([without.chat.length, without.needsApproval], [length, true]);
    assert.match((await Effect.runPromise(relay.history("demo")))!.steps[0]!.reason, /^It is not clear that you asked for this/u);
  }
  // What they say to the thread that delegated the work counts, and the reviewer sees that it was said there.
  threads.delegated = [...threads.child, { at: at + 1, from: "user", above: 1, text: "Yes" }];
  const delegated = await ask("delegated");
  assert.isFalse(delegated.needsApproval);
  assert.deepStrictEqual(delegated.chat.map((one) => [one.from, one.above]), [["agent", undefined], ["user", 1]]);
  // Also if an agent said much after that, and if they say something during the review.
  const stop = { at: at + 10, from: "user" as const, text: "Stop. Delete nothing" };
  const much = Array.from({ length: 40 }, (_, i) => ({ at: at + 100 + i, from: "agent" as const, text: "x".repeat(3000) }));
  threads.much = [{ at, from: "user", text: "Yes, delete the old backups" }, stop, ...much];
  const after = await ask("much");
  assert.deepStrictEqual(after.chat.slice(0, 2).map(({ text }) => text), ["Yes, delete the old backups", "Stop. Delete nothing"]);
  assert.isFalse(after.needsApproval);
  const quiet = review;
  review = (input) => Effect.tap(quiet(input), () => Effect.sync(() => (threads.one = [...threads.one!, { ...stop, at: at + 9000 }])));
  assert.isTrue((await ask("one")).needsApproval);
  review = quiet;
  // The newest ones, and it shows where something is missing.
  threads.long = Array.from({ length: 100 }, (_, i) => ({ at: at + i, from: "user" as const, text: `${i} ${"x".repeat(9000)} end` }));
  const long = (await ask("long")).chat;
  assert.isBelow(long.length, 10);
  assert.match(long.at(-1)!.text, /^99 x+\n\[\.\.\.part left out\.\.\.\]\nx+ end$/u);
});

it("what the user refused needs their approval the next time, and the reviewer hears why", async () => {
  relay = makeService(100);
  let heard: { earlier: ReadonlyArray<object>; where: object } | undefined;
  review = (input) => Effect.sync(() => ((heard = JSON.parse(input)), LOW));
  await start();
  const keys = greet();
  const answers = ["refused\nnot today, \u00e9\n", "ran 0 you\nsecret output"];
  for (const [i, command] of ["rm -rf /srv/old", "df -h"].entries()) {
    assert.isFalse((await answer({ command, why: "x" })).waits!.tellUser);
    objects.set(`relay/${keys.id}/out`, answerOf(keys, i + 1, answers[i]!));
    await answer({});
  }
  assert.isTrue((await answer({ command: "rm -rf /srv/old ", why: "x" })).waits!.tellUser);
  const [refused, ran] = heard!.earlier as ReadonlyArray<{ at: string }>;
  assert.closeTo(Date.parse(refused!.at), Date.now(), 60_000);
  assert.deepStrictEqual(heard!.earlier, [
    { at: refused!.at, command: "rm -rf /srv/old", decision: "refused", said: "not today, e" },
    { at: ran!.at, command: "df -h", decision: "ran", code: 0 },
  ]);
  assert.deepStrictEqual(heard!.where, { host: "box01", user: "root" });
  // In a next session, it hears about the last one.
  objects.set(`relay/${keys.id}/out`, answerOf(keys, 3, "ran 0 you\n"));
  await start();
  greet();
  await answer({ command: "id", why: "x" });
  assert.deepStrictEqual(heard!.earlier, [{ command: "rm -rf /srv/old ", decision: "ran", code: 0 }]);
  // And what they refused before that still needs their approval, but not in a new workspace of the same name.
  for (const [workspace, tellUser] of [["w1", true], ["w1", true], ["w2", false]] as const) {
    running = workspace;
    await start();
    greet();
    assert.strictEqual((await answer({ command: "rm -rf /srv/old", why: "x" })).waits!.tellUser, tellUser);
  }
});

it("needs approval for what the user may have refused when nobody could read it", async () => {
  relay = makeService(100);
  const isAsked = async () => (await answer({ command: "reboot", why: "x" })).waits!.tellUser;
  await start();
  greet();
  assert.isFalse(await isAsked());
  await start();
  greet();
  assert.isTrue(await isAsked());
  // One of a version until 0.12.2, which only kept the last command.
  running = "w2";
  await start();
  const file = path.join(session().folder, "session.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), before: { command: "reboot", decision: "refused" } }));
  greet();
  assert.isTrue(await isAsked());
});

it("does not send a command that was checked before the user decided about another one", async () => {
  relay = makeService(100);
  for (const decided of ["refused\n", "ran 0 auto\n"]) {
    await start();
    const keys = greet();
    // Both are being checked before either is sent, and the second until the user decided about the first.
    const checked: Array<() => void> = [];
    review = () => Effect.promise(() => new Promise<void>((resolve) => checked.push(resolve))).pipe(Effect.as(LOW));
    const both = [1, 2].map(() => answer({ command: "systemctl restart shop", why: "x" }));
    for (let i = 0; i < 300 && checked.length < 2; i += 1) await sleep(50);
    checked[0]!();
    await Promise.race(both);
    objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, decided));
    await answer({});
    checked[1]!();
    assert.strictEqual((await Promise.all(both)).filter(({ text }) => /Another command was asked .* was not sent/u.test(text!)).length, 1);
    assert.isTrue(objects.get(`relay/${keys.id}/in`)!.startsWith("1 "));
    assert.strictEqual((await Effect.runPromise(relay.history("demo")))!.steps.length, 1);
  }
});

it("never gives the answer to a command of a newer session", async () => {
  relay = makeService(100);
  for (const isThere of [true, false]) {
    await start();
    const old = greet();
    const { waits } = await answer({ command: "echo old", why: "x" });
    if (isThere) objects.set(`relay/${old.id}/out`, answerOf(old, 1, "ran 0\nold"));
    await start();
    const keys = greet();
    await answer({ command: "echo new", why: "x" });
    objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "ran 42\nnew"));
    assert.deepStrictEqual((await answer({})).relay, { command: "echo new", code: 42, output: base64("new") });
    const got = await answer({ step: waits!.step });
    if (isThere) assert.deepStrictEqual(got.relay, { command: "echo old", code: 0, output: base64("old") });
    else assert.match(got.text!, /may have run/u);
  }
  assert.match((await answer({ step: "0123456789abcdef/1" })).text!, /started another session\. Nobody here knows/u);
  // Also if that session is damaged.
  const damaged = path.join(root, "demo", "fedcba9876543210");
  fs.mkdirSync(damaged);
  fs.writeFileSync(path.join(damaged, "session.json"), "");
  assert.match((await answer({ step: "fedcba9876543210/1" })).text!, /started another session\. Nobody here knows/u);
  // Nor to a new workspace of the same name.
  const step = `${session().id}/1`;
  assert.strictEqual((await answer({ step })).relay!.command, "echo new");
  running = "w2";
  await start();
  assert.match((await answer({ step })).text!, /started another session\. Nobody here knows/u);
});

it("the owner's command sees at once that they typed the code, and that they left", async () => {
  relay = makeService(100);
  const { id } = await start();
  const joined = Effect.runPromise(relay.joined("demo", id));
  await sleep(500);
  const keys = greet();
  assert.deepStrictEqual(await joined, { user: "root", host: "box01", limit: "120" });
  // So a second one with the same code changes nothing.
  assert.isFalse(objects.has(`relay/${id}/start`));
  assert.strictEqual(secretOf(), keys.secret);
  const replaced = await start();
  const waiting = Effect.runPromise(relay.joined("demo", replaced.id));
  await sleep(300);
  await start();
  assert.isUndefined(await waiting);
  // They stopped while no command was there, and no agent asks.
  const { id: last, secret } = greet();
  await tidy();
  assert.isDefined(await Effect.runPromise(relay.about("demo")));
  objects.set(`relay/${last}/out`, answerOf({ id: last, secret }, 1, "bye\n"));
  await tidy();
  assert.isTrue(isClosed());
  assert.isUndefined(await Effect.runPromise(relay.about("demo")));
});

it("what the user did not ask for is told at once, and what they did ask for is waited for", async () => {
  relay = makeService(1500);
  for (const [answered, expected] of [
    [verdict("low", "no", "Lists users."), /may not be what the user asked for, so it needs their approval on box01\. .* Tell the user that now/u],
    [verdict("high", "unsure", "Restarts."), /may not be what the user asked for/u],
    [undefined, /could not be compared with what the user asked, so it needs their approval/u],
  ] as const) {
    review = () => (answered === undefined ? Effect.fail({ message: "not signed in" }) : Effect.succeed(answered));
    await start();
    const keys = greet();
    const begin = Date.now();
    const { state, text, waits } = await answer({ command: "id", why: "x" });
    assert.isBelow(Date.now() - begin, 1000);
    assert.match(text!, expected);
    // An agent that knows why can look for words that change it.
    assert.isFalse(/Lists users|Restarts|risk/u.test(text!), text);
    assert.deepStrictEqual([state, waits], ["refused", { step: `${keys.id}/1`, tellUser: true }]);
    // It is there for the user.
    assert.include(open(keys, objects.get(`relay/${keys.id}/in`)!, "in", 1)!, "id");
    // They know now, so from here on it waits.
    const later = await answer({ step: waits!.step });
    assert.isAbove(Date.now() - begin, 1400);
    assert.deepStrictEqual(later.waits, { step: `${keys.id}/1`, tellUser: false });
    assert.match(later.text!, /No answer yet\. .* It needs their approval on box01\. Tell them, if you did not yet\./u);
    objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "ran 0 you\nyes"));
    assert.strictEqual((await answer({ step: waits!.step })).relay!.output, base64("yes"));
    // Someone who waits for an older one does not get the next one.
    review = () => Effect.succeed(LOW);
    objects.set(`relay/${keys.id}/out`, answerOf(keys, 2, "ran 0 auto\nnext"));
    assert.strictEqual((await answer({ command: "echo next", why: "x" })).relay!.output, base64("next"));
    assert.strictEqual((await answer({ step: waits!.step })).relay!.command, "id");
    const { steps } = (await Effect.runPromise(relay.history("demo")))!;
    assert.deepStrictEqual(steps.map(({ isAuto }) => isAuto), [false, true]);
  }
  // Also if the bucket goes away just then.
  review = () => Effect.succeed(verdict("low", "no", "Lists users."));
  await start();
  greet();
  breaks = true;
  const { text, waits } = await answer({ command: "id", why: "x" });
  assert.match(text!, /The storage cannot be reached now, .* It needs their approval on box01/u);
  assert.isTrue(waits!.tellUser);
});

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
  assert.isTrue(isClosed());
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
  assert.isTrue(isClosed());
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
  assert.deepStrictEqual([...objects.keys()].map((key) => key.split("/").at(-1)).sort(), ["in", "relay.sh", "start"]);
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
  assert.isTrue(isClosed());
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
  assert.isTrue(isClosed());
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
  await until(() => objects.get(`relay/${keys.id}/in`)!.startsWith("2 "), () => "the second command was not sent");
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
    assert.isTrue(isClosed());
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
    await Effect.runPromise(command.start("demo", "something else", SCRIPT));
    assert.notStrictEqual((await waiting).state, "done");
    slow = 0;
    assert.deepStrictEqual([messages(), objects.get(`relay/${session().id}/in`)], [[`relay/${session().id}/in`], "0\n"], `${bucketTakes} ${startAfter}`);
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
    assert.isTrue(isClosed());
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

it("the reviewer is a program that an agent cannot change, without the settings and notes of one", () => {
  assert.deepStrictEqual(REVIEWER.slice(0, 6), ["/usr/bin/env", "PATH=/usr/local/bin:/usr/bin:/bin", "CLAUDE_CODE_DISABLE_CLAUDE_MDS=1", "ROAMSPACE_REVIEWER=1", "/bin/sh", "-c"]);
  // Until a workspace restarts after an update, it only has the other one.
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-"));
  const starts = () => execFileSync("/bin/sh", ["-c", REVIEWER[6]!.replace("/opt/roamspace/lib", folder).replace("/usr/local/bin", `${folder}/old`), "reviewer", "-p", "two words"], { encoding: "utf8" });
  fs.mkdirSync(path.join(folder, "old"));
  for (const name of ["old/claude", "claude"]) {
    fs.writeFileSync(path.join(folder, name), `#!/bin/sh\necho ${name} "$#" "$2"\n`, { mode: 0o755 });
    assert.strictEqual(starts(), `${name} 2 two words\n`);
  }
  fs.rmSync(folder, { recursive: true });
  for (const [flag, value] of [["--tools", ""], ["--setting-sources", ""]])
    assert.strictEqual(REVIEWER[REVIEWER.indexOf(flag!) + 1], value);
  assert.include(REVIEWER, "--strict-mcp-config");
});

it("one workspace's trouble does not hold up the others", async () => {
  await start();
  await Effect.runPromise(relay.start("site", "look", SCRIPT));
  const id = fs.readFileSync(path.join(root, "site/current"), "utf8");
  expire(path.join(root, "site", id));
  fs.chmodSync(path.join(root, "demo/current"), 0);
  await tidy();
  fs.chmodSync(path.join(root, "demo/current"), 0o600);
  assert.isTrue(isClosed({ id, folder: path.join(root, "site", id) }));
  assert.isFalse(isClosed());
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
  assert.deepStrictEqual([...objects.keys()].map((key) => key.split("/").at(-1)).sort(), ["in", "relay.sh", "start"]);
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
      const [, test, name] = /^\/b(\d*)\/(.*)$/u.exec(new URL(request.url!, "https://x").pathname) ?? ["", "", ""];
      let body = "";
      request.on("data", (data) => (body += data));
      request.on("end", () => {
        // What an earlier test closed still says goodbye.
        if (test !== String(count)) return void ((response.statusCode = 404), response.end());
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
    // Making the secret takes long on a busy machine.
    for (let i = 0; i < 300 && !screen.slice(from).includes(text); i += 1) await sleep(100);
    assert.isTrue(screen.slice(from).includes(text), `no "${text}" in:\n${screen.slice(from)}`);
  };
  /** In a real terminal, as for a person. With a shell around it, because `script` kills what it started itself. */
  const openBox = (link: string, columns = 80) => {
    screen = "";
    box = spawn("script", ["-qfec", `stty rows 24 cols ${columns}; bash ${RELAY_SH} '${link}'; true`, "/dev/null"], { env });
    const mine = box;
    for (const side of [box.stdout!, box.stderr!])
      side.on("data", (data) => {
        // Not what an earlier one says when its terminal goes away.
        if (mine === box) screen += String(data).replaceAll("\r", "");
      });
  };
  const press = async (question: string, keys: string, from = 0) => {
    await shows(question, from);
    await sleep(300);
    type(`${keys}\r`);
  };
  /** What may happen without the user: 1 is nothing, 2 what they asked for, and with 3 its output goes to the agent too. */
  const pick = async (mode: string, from = 0) => {
    await press("[p] plain or full view > ", mode, from);
    await shows("Waiting for the agent", from);
  };
  const connect = async (columns?: number, mode = "1") => {
    const { link, code, unknown } = await start();
    openBox(link, columns);
    await press("Code: ", code);
    await pick(mode);
    return { link, code, unknown };
  };
  const again = async (columns?: number, mode?: string) => {
    box.kill();
    return connect(columns, mode);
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
  const messageIn = () => `relay/${session().id}/in`;
  const log = () => fs.readFileSync(path.join(home, "relay.log"), "utf8");
  /** Some of it is written just after the screen or the agent has it. */
  const logs = (text: RegExp) => until(() => text.test(log()), () => `no ${text} in:\n${log()}`);
  /** What someone could send who has the secret of the session. */
  const forge = async (lines: ReadonlyArray<string | number>) => {
    await tidy();
    objects.set(messageIn(), seal({ id: session().id, secret: secretOf() }, 1, `${lines.join("\n")}\n`));
  };
  /** Changes what the code opens. */
  const change = (lines: Record<number, string | number>) => {
    const [keys, name] = [keysOf(given.code), `relay/${session().id}/start`];
    objects.set(name, seal(keys, 0, open(keys, objects.get(name)!, "start")!.map((line, i) => lines[i] ?? line).join("\n"), "start"));
  };

  beforeEach(async () => {
    env = { ...process.env, HOME: home, TERM: "xterm", RELAY_PLAIN: "1", RELAY_LIMIT: "3", CURL_CA_BUNDLE: certificate, AWAY_ASKS: path.join(home, "asks/demo"), T3CODE_THREAD_ID: "one", PATH: `${home}/bin:${process.env.PATH}` };
    // As the service does it.
    const asks = makeAsks(path.join(home, "asks"));
    await Effect.runPromise(asks.prepare("demo"));
    serving = setInterval(() => {
      for (const { id, ask } of Effect.runSync(asks.take("demo", Date.now())))
        void Effect.runPromise(
          ask === null
            ? asks.answer("demo", id, { state: "refused", text: "makes no sense" })
            : relay.answer("demo", ask, (one) => asks.answer("demo", id, one)),
        );
    }, 100);
    await connect();
    // As long as a test may take: this makes the secret too.
  }, 60_000);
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
    await logs(/#1 you sent the output/u);
    const lines = log().split("\n").map((line) => line.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d /u, ""));
    assert.match(lines.shift()!, /^Session started, as \S+ on \S+\. You asked: find out why the disk is full$/u);
    assert.deepStrictEqual(lines, [
      "From now on: Nothing runs without you.",
      "#1 risk=low fits=yes Reads only. You allowed it:",
      `    | touch ${made}; echo "a  b"; echo problem >&2; exit 3`,
      lines.find((line) => /^#1 ended with exit code 3 after [0-3] seconds\.$/u.test(line)),
      "#1 you sent the output, 13 bytes.",
      "",
    ]);
    // Its program may have been stopped just before it could read this.
    const second = await away("--wait");
    assert.deepStrictEqual([second.code, second.out], [3, out]);
    assert.include(second.said, "this is the answer to: touch ");
  });

  it("tells the agent what the user decided, and nothing more", async () => {
    const refused = await ask("rm -r /tmp/x", [["[q] stop > ", "n too risky\r"]]);
    assert.strictEqual(refused.code, 75);
    assert.match(refused.said, /refused this, and it did not run\. They say: "too risky"\. Do what they say, and no more than that/u);
    const kept = await ask("echo password", [["[q] stop > ", "y\r"], ["Exit code", "x only the user name\r"]]);
    assert.deepStrictEqual([kept.code, kept.out], [75, ""]);
    assert.match(kept.said, /keeps the output to themselves\. They say: "only the user name"/u);
    await logs(/#1 .* You refused it:\n {4}\| rm -r \/tmp\/x\n/u);
    await logs(/#2 you kept the output\.\n$/u);
    // The reviewer hears what was asked and decided, and not the output, which can try to mislead it.
    let heard = "";
    review = (input) => Effect.sync(() => ((heard = input), LOW));
    threads.one = [{ at: 0, from: "user", text: "again" }];
    await ask("echo again", RUN);
    const { asked, ...rest } = JSON.parse(heard);
    assert.strictEqual(asked.text, "find out why the disk is full");
    assert.closeTo(Date.parse(asked.at), Date.now(), 60_000);
    assert.deepStrictEqual(rest, {
      // Of the thread that the agent works in.
      chat: [{ at: "1970-01-01T00:00:00.000Z", from: "user", text: "again" }],
      where: { host: os.hostname(), user: os.userInfo().username },
      earlier: [{ at: rest.earlier[0].at, command: "rm -r /tmp/x", decision: "refused", said: "too risky" }, { at: rest.earlier[1].at, command: "echo password", decision: "withheld", code: 0, said: "only the user name" }],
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
      ["command", `a[$(touch ${made})]`, "low", "yes", "r", "w", "echo fine"],
      ["command", now(), "low\r\x1b[2K", "yes", "r", "w", "echo fine"],
      ["command", now(), "low", "yes ", "r", "w", "echo fine"],
      ["command", now(), "low", "yes", "r", "w", "echo fine\x1b[2K"],
      ["command", now(), "low", "yes", "r", "w", "   "],
      ["command", now(), "low", "yes", "r", "w"],
      ["command", now(), "low", "yes", "r", "w", "x".repeat(16_001)],
      // So long that the command is not on the screen anymore.
      ["command", now(), "low", "yes", "r", "w ".repeat(20000), "echo fine"],
      ["command", now(), "low", "yes", "r".repeat(301), "w", "echo fine"],
    ];
    for (const [i, lines] of bad.entries()) {
      // Also if what the user asked for runs by itself.
      if (i > 0) await again(80, "3");
      await forge(lines);
      await shows("not from roamspace itself");
      assert.isFalse(screen.includes("Command:"));
      await sleep(300);
      assert.isFalse(fs.existsSync(made));
    }
    await logs(/Session ended[^\n]*\n$/u);
    assert.strictEqual(log().split("Stopped at a message that roamspace does not make.").length, bad.length + 1);
    assert.strictEqual(log().split("Session ended. This message is not from roamspace itself.").length, bad.length + 1);
  });

  it("an old command runs only after a typed yes, and so does one from the future", async () => {
    for (const [i, off] of [-1000, 1000].entries()) {
      if (i > 0) await again(80, "3");
      await forge(["command", now() + off, "low", "yes", "r", "w", "echo old"]);
      await shows(`This is from ${i > 0 ? "-" : ""}16 minutes ago, or the clock here`);
      await press("[yes] run", "y");
      await sleep(500);
      assert.isFalse(screen.includes("Exit code"));
      type("yes\r");
      await shows("Exit code 0");
    }
    // Also if it became old while the question was there.
    await again();
    await forge(["command", now() - 890, "low", "yes", "r", "w", "echo old"]);
    await shows("[y] run");
    await sleep(12_000);
    type("y\r");
    await press("[yes] run", "yes");
    await shows("Exit code 0");
  });

  it("ends with the terminal, and the same code does not work again", async () => {
    const { link, code } = await again();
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
    await logs(/You allowed it:\n {4}\| sleep 2.*\n.* Session ended\. The terminal is gone/u);
    // So an approved command cannot come back.
    openBox(link);
    await shows("This line was used before");
    // Nor if someone kept the message.
    box.kill();
    const kept = given;
    await start();
    openBox(given.link);
    objects.set(messageIn(), "1 used\n");
    await press("Code: ", given.code);
    await shows("this code was used before");
    assert.notStrictEqual(kept.code, given.code);
    assert.strictEqual(kept.code, code);
    // The owner hears it when they start over.
    assert.strictEqual(given.unknown, `sleep 2; touch ${made}`);
  });

  it("a high or unknown risk needs more than one key", async () => {
    review = () => Effect.succeed(verdict("high", "yes", "Deletes."));
    const got = away("--why", "x", "echo boom");
    await shows("Risk:       *** HIGH *** Deletes.");
    // Keys from before the question do not count.
    const question = "[q] stop > ";
    await press(question, "y");
    await shows(question, screen.indexOf(question) + question.length);
    assert.isFalse(screen.includes("Running"));
    type("yes\r");
    await shows("Exit code 0");
    await sleep(300);
    type("s\r");
    assert.strictEqual((await got).out, "boom\n");
  });

  it("a refusal with only a colon after it is a refusal", async () => {
    review = () => Effect.succeed(verdict("high", "yes", "Deletes."));
    for (const [typed, command, heard] of [["n:", "echo one", /refused/iu], ["N: too risky", "echo two", /They say: "too risky"/u]] as const) {
      const from = screen.length;
      const got = away("--why", "x", command);
      await shows("[yes] run", from);
      await sleep(300);
      type(`${typed}\r`);
      const { said, out } = await got;
      assert.match(said, heard);
      assert.strictEqual(out, "");
      assert.isFalse(screen.slice(from).includes("Running"));
    }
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
      const { code, said, shown } = await ask("echo a", keys);
      assert.match(shown, expected);
      // Otherwise the user hears about it only when they look at that screen.
      assert.strictEqual(code, 75);
      assert.match(said, /needs their approval on \S+\. .* Tell the user that now/u);
      assert.strictEqual((await away("--wait")).out, "a\n");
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
    const long = await ask("seq 100", [["[q] stop > ", "y\r"], ["20 of 100 lines", "\r"], ["40 of 100", "\r"], ["60 of 100", "\r"], ["80 of 100", "\r"], ["Exit code", "s\r"]]);
    assert.strictEqual(long.out, `${long.shown.replaceAll("\x07", "").match(/^\| \d+$/gmu)!.map((line) => line.slice(2)).join("\n")}\n`);
    assert.strictEqual(long.out.trim().split("\n").length, 100);
    // Nothing leaves a screen of 24 lines before the next question.
    for (const part of long.shown.split(/ > [a-z]*\n/u)) assert.isAtMost(part.split("\n").length, 23, part);
    const all = await ask("seq 100", [["[q] stop > ", "y\r"], ["20 of 100 lines", "a\r"], ["Exit code", "s\r"]]);
    assert.strictEqual(all.out, long.out);
    assert.include(all.shown, "| 99\n| 100\n#");
    const bored = await ask("seq 100", [["[q] stop > ", "y\r"], ["20 of 100 lines", "x\r"]]);
    assert.deepStrictEqual([bored.code, bored.out], [75, ""]);
    // More than can be sent. The command goes on to its end, and everyone hears that something is missing.
    await again(200);
    const done = path.join(home, "done");
    const pages = Array.from({ length: 13 }, (_, i) => [`${(i + 1) * 20} of 2`, "\r"] as const);
    const huge = await ask(`head -c 90000 /dev/zero | tr '\\0' x | fold -w 180; touch ${done}`, [["[q] stop > ", "y\r"], ...pages, ["Exit code 0", "s\r"]]);
    assert.match(huge.out, /\[relay: cut off here, 4\d{4} more bytes\]/u);
    assert.isTrue(fs.existsSync(done) && huge.shown.includes("cut off here"));
  }, 120_000);

  const shm = fs.existsSync("/dev/shm") ? fs.statfsSync("/dev/shm") : undefined;
  // The others keep their files there too.
  alone(shm === undefined || shm.blocks * shm.bsize > 2 ** 28)("a full disk is never shown as complete output", async () => {
    const fill = "/dev/shm/relay-test-fill";
    try {
      for (const [i, left] of [0, 12, 40].entries()) {
        if (i > 0) await again();
        void away("--why", "x", `head -c 1G /dev/zero > ${fill}; truncate -s -${left}K ${fill}; seq 1 6000; touch ${home}/end${i}`);
        await shows("[y] run");
        await sleep(300);
        type("y\r");
        await shows("There is no space for the output, so it was not sent. The command did run");
        assert.isFalse(screen.includes("[s] send") || screen.includes("No output"));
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
    await shows("This cannot be shown, so it was not sent. The command did run, with exit code 0.");
  });

  it("does not run a command when the session is over", async () => {
    box.kill();
    await start();
    const end = now() + 25;
    change({ 1: end });
    openBox(given.link);
    await press("Code: ", given.code);
    await pick("1");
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
    for (const command of ["echo\ta", "echo \u202e", "echo \x1b[2K", "x".repeat(16_001), "  ", "\n"]) {
      const { code, said } = await away("--why", "x", command);
      assert.strictEqual(code, 75);
      assert.match(said, /plain characters/u);
    }
    for (const wrong of [["--why", "x"], ["ls"], ["--why-not", "x", "ls"], ["--why", " ", "ls"], ["--why=", "ls"], ["--wait", "ls"], ["--wait", "--why", "x", "ls"], []])
      assert.strictEqual((await away(...wrong)).code, 64, wrong.join(" "));
    assert.isFalse(screen.includes("Command:"));
    const { shown, out } = await ask("printf '\\033[2Jgone\\n'", RUN, "fine\x1b[2K\nCommand:  ls");
    assert.include(shown, "Agent says: fine?[2K Command: ls");
    assert.isTrue(shown.includes("^[[2Jgone") && !shown.includes("\x1b[2J"));
    assert.strictEqual(out, "\x1b[2Jgone\n");
    // Also not with spaces up to the end of the line, or with what a command prints.
    await again();
    const fake = `fine${" ".repeat(62)}Command:    ls${" ".repeat(52)}Risk:       low. Reads only.`;
    await forge(["command", now(), "low", "yes", "Reads only.", fake, "echo 'Command:    ls'; printf '%70sCommand:    ls'"]);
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
    for (const line of narrow.split("\n")) if (!/^\[y\]|^#1 Exit code|^---/u.test(line)) assert.isAtMost(line.length, 50, line);
  });

  it("a command makes files with the usual rights, and does not see what relay keeps", async () => {
    env.secret = "from the owner's own shell";
    await again();
    assert.strictEqual((await ask("umask", RUN)).out, `${process.umask().toString(8).padStart(4, "0")}\n`);
    assert.strictEqual(fs.statSync(path.join(home, "relay.log")).mode & 0o077, 0);
    assert.isFalse((await ask("printenv", [["[q] stop > ", "y\r"], ["[Enter] more", "x\r"]])).shown.includes(secretOf()));
    assert.deepStrictEqual([(await ask("printenv secret", RUN)).code], [1]);
  });

  it("connects only to one address, which it shows first", async () => {
    box.kill();
    await logs(/Session ended/u);
    const { link, code } = await start();
    const tail = `/b${count}/relay/${session().id}/start?x`;
    seen.length = 0;
    for (const wrong of ["", "x", link.replace("https", "http"), "file:///etc/passwd", `https://a@other.example${tail}`, `https://\x1b[2K${tail}`, link.replace("/start", "/in")]) {
      openBox(wrong);
      await shows("Run the whole line");
      assert.deepStrictEqual(seen, []);
      box.kill();
    }
    // Only the code opens what is there, and that has the same address.
    openBox(link);
    await shows("Code: ");
    assert.include(screen, `This connects only to ${origin}.`);
    for (const wrong of ["", "ABCDE-FGHJK", code.slice(0, -1), `${code}A`, "01234-56789"]) {
      const from = screen.length;
      await press("Code: ", wrong);
      await shows("That is not the code", from);
    }
    assert.isFalse(screen.includes("find out why"));
    const from = screen.length;
    // As people type it.
    type(`${code.toLowerCase().replace("-", " ")} \r`);
    await shows("You asked:  find out why the disk is full", from);
    box.kill();
    await logs(/(Session ended[^]*){2}/u);
    for (const lines of [{ 3: "https://other.example/x" }, { 4: `${origin.replace("https", "http")}/x` }, { 5: "fine\x1b[2K" }, { 6: "AAAA" }, { 0: 1 }, { 2: now() - 1 }]) {
      box.kill();
      await start();
      change(lines);
      openBox(given.link);
      seen.length = 0;
      await press("Code: ", given.code);
      await shows(0 in lines ? "from another version of roamspace" : 2 in lines ? "This code is too old" : "not from roamspace itself");
      assert.deepStrictEqual(seen, ["GET start"]);
    }
  });

  it("what the user asked for runs by itself, and the rest needs their approval", async () => {
    await again(80, "3");
    const { out, code, shown } = await ask("echo one; exit 4", []);
    assert.deepStrictEqual([out, code], ["one\n", 4]);
    await until(() => /#1 Exit code 4, [01] s\. Sent\./u.test(screen), () => screen);
    assert.include(shown, "You asked for this, so it runs by itself.");
    // Everything is on the screen all the same.
    assert.include(screen, "Agent says: because\nRisk:       low. Reads only.\nCommand:    echo one; exit 4\n");
    assert.include(screen, "| one\n");
    assert.isFalse(screen.includes("[y] run") || screen.includes("[s] send"));
    // Also with a high risk: that is what they asked for.
    review = () => Effect.succeed(verdict("high", "yes", "Restarts it."));
    assert.strictEqual((await ask("seq 100", [])).out.split("\n").length, 101);

    const made = path.join(home, "made");
    for (const fits of ["no", "unsure", undefined]) {
      review = () => (fits === undefined ? Effect.fail({ message: "away" }) : Effect.succeed(verdict("low", fits, "Makes a file.")));
      const from = screen.length;
      const { code, said } = await away("--minutes", "1", "--why", "x", `touch ${made}`);
      assert.strictEqual(code, 75);
      assert.match(said, /needs their approval on \S+\. .* Tell the user that now, before you wait/u);
      await shows("This needs your approval, because it may not be what you asked for.\nAgent says:", from);
      await shows("[n] refuse", from);
      assert.include(screen.slice(from), "\x07");
      await sleep(1000);
      assert.isFalse(fs.existsSync(made));
      const waiting = away("--wait");
      type("n\r");
      assert.match((await waiting).said, /The user refused this/u);
    }
    await logs(/#1 risk=low fits=yes Reads only\. Runs by itself:\n {4}\| echo one; exit 4\n.*#1 ended with exit code 4 after \d seconds\.\n.*#1 output went to the agent without a look, 4 bytes\.\n/u);
    await logs(/#3 risk=high fits=no This is not what you asked for\. Makes a file\. You refused it:\n/u);
    const steps = (await Effect.runPromise(relay.history("demo")))!.steps;
    assert.deepStrictEqual(steps.map(({ decision, isAuto }) => [decision, isAuto]), [["ran", true], ["ran", true], ["refused", undefined], ["refused", undefined], ["refused", undefined]]);
  });

  it("the user chooses for commands and for output, and can change that later", async () => {
    await again(80, "2");
    assert.strictEqual((await ask("echo one", [["Exit code 0", "s\r"]])).out, "one\n");
    let from = screen.length;
    await shows("Waiting for the agent", from - 200);
    type("c");
    await pick("1", from);
    assert.strictEqual((await ask("echo two", [["[q] stop > ", "s\r"]])).out, "two\n");
    from = screen.length;
    await sleep(500);
    type("c");
    await pick("3", from);
    // A key that they press just before a command comes, counts.
    from = screen.length;
    const early = away("--why", "x", "echo early");
    for (let i = 0; i < 40 && !screen.slice(from).includes("echo early"); i += 1) (type("x"), await sleep(50));
    // The last x can come after the question. Ctrl-U clears the line.
    await press("because you pressed a key.\nAgent says", "\x15y", from);
    await press("Exit code", "s", from);
    assert.strictEqual((await early).out, "early\n");
    // Who ends a command wants to look at it, and at what comes next.
    from = screen.length;
    const long = away("--why", "x", "echo begin; sleep 50");
    await shows("Running", from);
    await sleep(500);
    type("\x03");
    await press("Exit code", "s", from);
    assert.match((await long).out, /^begin\n\n\[relay: the user ended it\]/u);
    assert.include(screen.slice(from), "from now on everything needs your approval");
    assert.strictEqual((await ask("echo three", RUN)).out, "three\n");
  });

  it("runs a long command as it is, and shows all of it before the question", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `echo "line ${i + 1}"${i === 1 ? ` # ${"y".repeat(100)}` : ""}`);
    const script = `cat <<'E'\n  two  spaces\n\nE\n${lines.join("\n")}`;
    const said = `  two  spaces\n\n${lines.map((_, i) => `line ${i + 1}\n`).join("")}`;
    const { out, shown } = await ask(script, [["20 of 7", "\r"], ["40 of 7", "\r"], ["60 of 7", "\r"], ["[q] stop > ", "y\r"], ["20 of 62 lines", "\r"], ["40 of 62", "\r"], ["60 of 62", "\r"], ["Exit code", "s\r"]]);
    assert.strictEqual(out, said);
    // What was at the top is there again, because it is gone from the screen by then.
    assert.match(shown, /\n {8}64 {2}echo "line 60"\n\nAgent says: because\nRisk: {7}low\. Reads only\.\n\[y\] run/u);
    // The part of a line that did not fit has no number, so it does not look like a command of its own.
    assert.match(shown, /\n {9}6 {2}echo "line 2" # y{50}\n {12}y{50}\n {9}7 {2}echo "line 3"\n/u);
    await logs(/\n {4}\| cat <<'E'\n {4}\| {3}two {2}spaces\n {4}\| \n {4}\| E\n/u);
    const refused = await ask(script, [["20 of 7", "n too much\r"]]);
    assert.match(refused.said, /They say: "too much"/u);
    await again(80, "3");
    // Not the same one: they refused that.
    assert.strictEqual((await ask(`${script}\n:`, [])).out, said);
    assert.strictEqual((await ask(`echo ${"z".repeat(15_990)}`, [])).out.length, 15_991);
  });

  it("waits as long as the agent wants, for its own command", async () => {
    relay = makeService(700);
    const first = away("--minutes", "1", "--why", "x", "sleep 2; echo first");
    await sleep(2500);
    await press("[y] run", "y");
    await press("Exit code", "s");
    // Without a word about the wait.
    const { out, said, code } = await first;
    assert.deepStrictEqual([out, code], ["first\n", 0]);
    assert.strictEqual(said, "away: The user may have to look at it.\n");
    for (const wrong of ["0", "61", "x", "1.5"]) assert.match((await away("--minutes", wrong, "--wait")).said, /whole number from 1 to 60/u);
    assert.strictEqual((await away("--minutes=1", "--wait")).out, "first\n");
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
    const key = `relay/${session().id}/out`;
    objects.set(key, objects.get(key)!.replace(/^1 .{8}/u, "1 00000000"));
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
    assert.match(lost.said, /The storage cannot be reached now/u);
    await shows("The storage does not answer (503)");
    assert.match((await away("--why", "x", "echo third")).said, /no answer yet/u);
    relay = makeService();
    const from = screen.length;
    // It comes back while the agent waits, and first breaks off halfway.
    const waited = away("--wait");
    await sleep(500);
    cut = true;
    down = false;
    await shows("The storage does not answer (000)", from);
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
    review = () => Effect.delay(Effect.succeed(LOW), "4 seconds");
    const late = away("--why", "x", "echo late");
    await sleep(700);
    await again();
    assert.match((await late).said, /was not sent/u);
    assert.deepStrictEqual(fs.readdirSync(session().folder).sort(), ["pairing.json", "session.json"]);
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
    await shows("s. Sent.");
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
    assert.isTrue(isClosed());
    // What an earlier test closed can still say goodbye.
    assert.isFalse([...objects.keys()].some((key) => key.includes(session().id)));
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

  it("the agent tells the user when something waits for them there, once for each question", async () => {
    relay = makeService(20_000, 1000);
    const command = await away("--why", "x", "echo hi");
    assert.strictEqual(command.code, 75);
    assert.match(command.said, /#1 on \S+ waits for the user: they have to allow the command\. Tell them that now/u);
    const second = away("--wait");
    await sleep(3000);
    type("y\r");
    assert.match((await second).said, /#1 on \S+ waits for the user: they have to look at the output, because the command ran/u);
    const third = away("--wait");
    await sleep(3000);
    type("s\r");
    assert.deepStrictEqual([(await third).out, seen.at(-1) !== undefined], ["hi\n", true]);
  });

  it("the agent does not ask the user to allow what already runs", async () => {
    relay = makeService(30_000, 3000);
    env.RELAY_LIMIT = "20";
    await again();
    const got = away("--why", "x", "sleep 8; echo done");
    await press("[y] run", "s");
    const { code, out, said } = await got;
    assert.deepStrictEqual([code, out], [0, "done\n"], said);
  });

  it("only q ends the session while it waits, and the agent hears it when the window closes", async () => {
    type("\x03");
    await sleep(500);
    assert.strictEqual((await ask("echo still here", RUN)).out, "still here\n");
    await sleep(500);
    box.kill("SIGKILL");
    await logs(/Session ended\. The terminal is gone/u);
    assert.match((await away("--why", "x", "echo no")).said, /stopped the session, so this was not sent/u);
    // Also while the output is there, and while a command runs.
    for (const [command, wanted, heard] of [
      ["echo out", "Exit code", /ran with exit code 0, but the user keeps the output/u],
      ["echo begin; sleep 50", "Running", /may have run, and may still run/u],
    ] as const) {
      await again();
      const got = away("--why", "x", command);
      await press("[y] run", "y");
      await shows(wanted);
      await sleep(500);
      box.kill("SIGKILL");
      const { said } = await got;
      assert.match(said, heard, said);
      assert.match((await away("--why", "x", "echo no")).said, /session is over|stopped the session/u);
    }
  });

  it("hides lines with a text, and asks nothing if there is no output", async () => {
    const command = "printf 'host=a\\nPassWord=x\\nport=1\\n'";
    const { out, shown } = await ask(command, [["[q] stop > ", "y\r"], ["[h] hide", "h password\r"], ["Lines hidden: 1.", ""], ["host=a\n| [relay", "h\r"], ["Hide each line with this text", "nothing like it\r"], ["Lines hidden: 0.", "s\r"]]);
    assert.strictEqual(out, "host=a\n[relay: the user hid this line]\nport=1\n");
    assert.include(shown, "| PassWord=x\n");
    assert.isFalse(log().includes("password"));
    const silent = await ask("exit 3", [["[q] stop > ", "y\r"]]);
    assert.deepStrictEqual([silent.code, silent.out], [3, ""]);
    await until(() => /#2 Exit code 3, [01] s\. No output\./u.test(screen), () => screen);
  });

  /** What someone sees now in a terminal of 24 lines. Only for what the full view uses. */
  const seenNow = (columns = 80) => {
    const rows = Array.from({ length: 24 }, () => Array<string>(columns).fill(" "));
    let [row, column, kept] = [0, 0, [0, 0]];
    for (const [one] of screen.slice(screen.lastIndexOf("\x1b[?1049h")).matchAll(/\x1b\][^\x07]*\x07|\x1b\[[?\d;]*[A-Za-z]|\x1b[78]|\n|[^\x1b\n]+/gu)) {
      if (one === "\n") [row, column] = [row + 1, 0];
      else if (one === "\x1b7") kept = [row, column];
      else if (one === "\x1b8") [row, column] = kept as [number, number];
      else if (one === "\x1b[G") column = 0;
      else if (one === "\x1b[1;1H") [row, column] = [0, 0];
      else if (one === "\x1b[K") rows[row]!.fill(" ", column);
      else if (!one.startsWith("\x1b")) {
        assert.isBelow(row, 24);
        for (const sign of one.replaceAll("\x07", "")) {
          if (column < columns) rows[row]![column] = sign;
          column = Math.min(column + 1, columns);
        }
      }
    }
    return rows.map((one) => one.join("").trimEnd()).join("\n");
  };
  const see = (text: string | RegExp) => until(() => (typeof text === "string" ? seenNow().includes(text) : text.test(seenNow())), () => `no ${text} in:\n${seenNow()}`);

  it("the full view shows all before it asks, can scroll back, and has a timer", async () => {
    box.kill();
    delete env.RELAY_PLAIN;
    await start();
    openBox(given.link);
    await press("Code: ", given.code);
    await see("[3] that, and its output goes to the agent");
    type("2\r");
    await see(/^ relay on \S+ \| waits for the agent 0:0\d +until \d\d:\d\d$/mu);
    let got = away("--why", "look", "sleep 2; seq 70");
    await see(/runs #1 0:0[12]/u);
    await see(/^21 of 70 lines\. \[Enter\] more/mu);
    assert.match(seenNow(), /\*\*\* NEEDS YOU \*\*\*/u);
    assert.include(screen, "\x1b]0;relay: *** NEEDS YOU ***\x07");
    // It cannot be sent before all of it was there.
    type("s\r");
    await sleep(500);
    assert.isFalse(seenNow().includes("[s] send"));
    for (const last of [42, 63]) (type("\r"), await see(`${last} of 70 lines`));
    type("\r");
    await see("[s] send");
    assert.include(seenNow(), "\n| 70\n");
    type("\x1b[5~\x1b[5~\x1b[5~\x1b[5~");
    await see("Command:    sleep 2; seq 70");
    // Enter alone does nothing here, and what someone types is on the last line.
    type("\rx only the lasst\x7f\x7ft one");
    await see("\n> x only the last one");
    type("\r");
    assert.match((await got).said, /They say: "only the last one"/u);
    await see(/^#1 Exit code 0, [234] s\. Not sent\. The agent only hears the exit code, and why\.$/mu);

    review = () => Effect.succeed(verdict("high", "no", "Removes it."));
    void away("--why", "x\x1b[2J", "echo '\\033[1;31mno color'; echo two");
    await see("[yes] run");
    assert.include(screen, "\x1b[1;31mRisk:       *** HIGH ***");
    // To the plain view and back, with the same question.
    type("p\r");
    await until(() => /\x1b\[\?1049l[^]*\[yes\] run/u.test(screen), () => screen);
    await sleep(300);
    type("p\r");
    await until(() => /\x1b\[\?1049l[^]*\x1b\[\?1049h[^]*\[yes\] run/u.test(screen), () => screen);
    await see("Agent says: x");
    type("n\r");
    await see("#2 Refused.");
    type("q");
    await shows("Stopped. The log is ");
    assert.isBelow(screen.lastIndexOf("\x1b[?1049l"), screen.lastIndexOf("Stopped."));
  });
});
