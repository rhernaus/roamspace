/**
 * An agent's command on a machine that only the owner can reach, from `away` to the real program of `relay/` in a real
 * terminal, with a bucket in memory. That needs Go, and `script` of Linux.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, pbkdf2Sync } from "node:crypto";
import * as fs from "node:fs";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { afterAll, afterEach, assert, beforeAll, beforeEach, describe } from "@effect/vitest";
import xterm from "@xterm/headless";
import * as Effect from "effect/Effect";

import { type Answer, makeAsks } from "../src/asks.ts";
import { StorageUnavailableError } from "../src/Records.ts";
import { makeRelay, type RelayPorts, seal, startOf } from "../src/relay.ts";
import type { Verdict } from "../src/reviewer.ts";
import type { Said } from "../src/t3.ts";
// @ts-expect-error It has no types.
import { buildRelay } from "../scripts/relay.mjs";
import { it } from "./part.ts";

const AWAY = path.resolve("image/away.mjs");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** For five minutes. When all is well, it takes a moment. */
const until = async (ready: () => boolean, what: () => string) => {
  for (const end = Date.now() + 300_000; !ready() && Date.now() < end; ) await sleep(50);
  assert.isTrue(ready(), what());
};
const now = () => Math.floor(Date.now() / 1000);

const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-"));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const verdict = (risk: Verdict["risk"], fits: Verdict["fits"], reason: string): Verdict => ({ risk, fits, reason });
const LOW = verdict("low", "yes", "Reads only.");
const objects = new Map<string, string | Uint8Array>();
/** One that is a message. */
const messageOf = (key: string) => {
  const found = objects.get(key);
  return typeof found === "string" ? found : undefined;
};
const seen: string[] = [];
let origin = "https://127.0.0.1:1";
let [down, cut] = [false, false];
let review: (input: string) => Effect.Effect<Verdict, { readonly message: string }>;
/** What was said in each thread. */
let threads: Record<string, ReadonlyArray<Said>>;
let running: string | undefined;
/** The next look at whether the workspace runs waits for this. */
let held: Promise<void> | undefined;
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
  read: (key) => Effect.suspend(() => Effect.delay(reach(() => messageOf(key)), slow)),
  write: (key, text) =>
    Effect.andThen(
      Effect.sync(() => ([down, breaks] = [down || breaks, false])),
      Effect.delay(reach(() => void objects.set(key, text)), slow),
    ),
  remove: (key) => reach(() => void objects.delete(key)),
};
const makeService = (waitMs = 20_000, tellAfterMs = 20_000, lineMs = waitMs) =>
  makeRelay({
    root,
    machine: "dev",
    waitMs,
    tellAfterMs,
    lineMs,
    objects: bucketPorts,
    workspace: () => {
      const wait = held;
      held = undefined;
      const look = Effect.suspend(() => (down ? startOf({ record: undefined, owned: false }) : Effect.succeed(running)));
      return wait === undefined ? look : Effect.andThen(Effect.promise(() => wait), look);
    },
    review: (_, input) => review(input),
    chat: (_, thread) => (threads[thread] ? Effect.succeed(threads[thread]) : Effect.fail({ message: "no such thread" })),
  });
/** What the owner got last. */
let given: { line: string; link: string; code: string; unknown: ReadonlyArray<string> };
/** The tests without the other machine do not need the real one. */
let PROGRAM: Uint8Array = Buffer.from("a program");
const start = async (request = "find out why the disk is full") => {
  const started = await Effect.runPromise(relay.start("demo", request, PROGRAM));
  return (given = { ...started, link: /\.\/roamspace-relay '(.*)'$/u.exec(started.line)![1]! });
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
const messages = () => [...objects.keys()].filter((key) => !/\/(start|relay\.gz)$/u.test(key));

beforeEach(() => {
  objects.clear();
  seen.length = 0;
  [down, cut] = [false, false];
  [running, held] = ["w1", undefined];
  [slow, breaks] = [0, false];
  review = () => Effect.succeed(LOW);
  threads = { one: [{ at: 0, from: "user", text: "find out why the disk is full" }] };
  home = path.join(base, String((count += 1)));
  root = path.join(home, "relay");
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  relay = makeService();
});

const base64 = (text: string) => Buffer.from(text).toString("base64");
/** The numbers of the commands that are in the bucket for the other machine. */
const sentTo = (id: string) => [...messageOf(`relay/${id}/in`)!.matchAll(/^(\d+) [0-9a-f]{64}$/gmu)].map(([, n]) => Number(n));
/** Without the program in the workspace. Gives the last answer. */
const answer = async (question: { why?: string; command?: string; thread?: string | undefined; step?: string; number?: number }) => {
  let last: Answer | undefined;
  const { thread, ...asked } = { thread: "one", ...question };
  await Effect.runPromise(relay.answer("demo", { ...asked, ...(thread === undefined ? {} : { thread }) }, (one) => Effect.sync(() => void (last = one))));
  return last!;
};

/** What the other machine makes of the code. */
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
  const message = messageOf(`relay/${id}/start`)!;
  assert.isUndefined(open(keysOf("ABCDE-FGHJK"), message, "start"));
  const lines = open(keysOf(code), message, "start")!;
  assert.deepStrictEqual(lines, ["4", lines[1], lines[2], `${origin}/b${count}/relay/${id}/in?X-Amz-Method=GET`, `${origin}/b${count}/relay/${id}/out?X-Amz-Method=PUT`, "one time", lines[6], ""]);
  assert.closeTo(Number(lines[1]), now() + 8 * 3600, 5);
  assert.closeTo(Number(lines[2]), now() + 30 * 60, 5);
  for (const file of fs.readdirSync(folder)) {
    assert.strictEqual(fs.statSync(path.join(folder, file)).mode & 0o077, 0, file);
    assert.isFalse(fs.readFileSync(path.join(folder, file), "utf8").includes(code.slice(0, 5)), file);
  }
  const { secret } = keysOf(code);
  assert.isFalse(JSON.stringify(await Effect.runPromise(relay.history("demo"))).includes(secret));
  assert.match((await answer({ command: "id", why: "x" })).text!, /The user is not there yet\. They first paste the line/u);
  assert.match((await answer({})).text!, /asked nothing in this session/u);
  assert.match((await Effect.runPromise(relay.about("demo")))!, /they still have to type the code/u);

  // Another workspace that got the same name later.
  running = "w2";
  assert.match((await answer({ command: "id", why: "x" })).text!, /There is no session/u);
});

it("the line for the other machine only starts the program of this version, and gets it from the bucket", async () => {
  const { line, link } = await start();
  const { id } = session();
  const sum = createHash("sha256").update(PROGRAM).digest("hex");
  assert.strictEqual(line, `rm -f roamspace-relay && curl -fsS '${origin}/b${count}/relay/${id}/relay.gz?X-Amz-Method=GET' | gunzip > roamspace-relay && echo '${sum}  roamspace-relay' | sha256sum -c --quiet && chmod +x roamspace-relay && ./roamspace-relay '${link}'`);
  assert.deepStrictEqual(gunzipSync(objects.get(`relay/${id}/relay.gz`)!), Buffer.from(PROGRAM));
});

const tidy = () => Effect.runPromise(relay.tidy);

const expire = (folder = session().folder) => {
  const file = path.join(folder, "session.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), until: now() - 61 }));
};

it("a new session takes the place of the one before, also of a damaged one", async () => {
  await start();
  const old = session();
  const own = () => ["relay.gz", "in", "start"].map((one) => `relay/${session().id}/${one}`);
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
  assert.deepStrictEqual((await start()).unknown, []);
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
  const theirs = open(first, messageOf(`relay/${id}/start`)!, "start")![6]!;
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const mine = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const shared = diffieHellman({ privateKey, publicKey: createPublicKey({ key: Buffer.from(theirs, "base64"), format: "der", type: "spki" }) });
  objects.set(`relay/${id}/out`, answerOf(first, 0, `hello\n${mine}\nroot\nbox01\n120\n`));
  return { id, secret: createHash("sha256").update(shared).update(`${id}|${theirs}|${mine}`).digest("hex") };
};
/** As the other machine writes it. */
const answerOf = (keys: { id: string; secret: string }, n: number, text: string) => seal(keys, n, text, "out");

it("the code is worth nothing once it was used, or after half an hour", async () => {
  relay = makeService(100);
  await start();
  const keys = greet();
  const [first, { id }] = [keysOf(given.code), session()];
  const message = messageOf(`relay/${id}/start`)!;
  // The service sees it by itself.
  await tidy();
  assert.strictEqual(secretOf(), keys.secret);
  assert.deepStrictEqual([has("pairing.json"), objects.has(`relay/${id}/start`)], [false, false]);
  assert.match((await Effect.runPromise(relay.about("demo")))!, /run as root on box01, 120 seconds each at most, until \d\d:\d\d UTC/u);
  // Who has the code, the link and all that ever was in the bucket, cannot read a command or answer it.
  await answer({ command: "echo hidden", why: "x" });
  const sent = messageOf(`relay/${id}/in`)!;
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
  // In a next session, it hears about the last ones.
  objects.set(`relay/${keys.id}/out`, answerOf(keys, 3, "ran 0 you\n"));
  await start();
  greet();
  await answer({ command: "id", why: "x" });
  assert.deepStrictEqual(heard!.earlier, [
    { command: "rm -rf /srv/old", decision: "refused", said: "not today, e" },
    { command: "df -h", decision: "ran", code: 0 },
    { command: "rm -rf /srv/old ", decision: "ran", code: 0 },
  ]);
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

const NONE_YET = "none yet: it runs now, or waits for the person";

it("checks one command at a time, so that the reviewer hears of those before it", async () => {
  relay = makeService(100, 20_000, 60_000);
  await start();
  const keys = greet();
  const heard: Array<{ command: string; earlier: ReadonlyArray<{ command: string; decision: string }> }> = [];
  const finish: Array<() => void> = [];
  review = (input) =>
    Effect.promise(() => new Promise<Verdict>((resolve) => (heard.push(JSON.parse(input)), finish.push(() => resolve(LOW)))));
  const first = answer({ command: "echo one", why: "x" });
  await until(() => heard.length === 1, () => "the first is not being checked");
  // Otherwise, one "yes" of the user could count for both.
  const second = answer({ command: "echo two", why: "x", thread: "two" });
  await sleep(3000);
  assert.strictEqual(heard.length, 1);
  finish[0]!();
  assert.match((await first).text!, /No answer yet/u);
  const earlier = () => heard.at(-1)!.earlier.map(({ command, decision }) => [command, decision]);
  await until(() => heard.length === 2, () => "the second is not being checked");
  assert.deepStrictEqual(earlier(), [["echo one", NONE_YET]]);
  finish[1]!();
  await second;
  assert.deepStrictEqual(sentTo(keys.id), [1, 2]);
  // What the user decided in the meantime is there for the next one, also if nobody looked for it.
  objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "refused\nnot now"));
  const third = answer({ command: "echo three", why: "x" });
  await until(() => heard.length === 3, () => "the third is not being checked");
  assert.deepStrictEqual(earlier(), [["echo one", "refused"], ["echo two", NONE_YET]]);
  finish[2]!();
  await third;
  assert.deepStrictEqual(sentTo(keys.id), [2, 3]);
});

it("four commands at most have no answer yet, and each thread gets the answers to its own", async () => {
  relay = makeService(100);
  const two = (question: { command?: string; why?: string; number?: number }) => answer({ ...question, thread: "two" });
  await start();
  const keys = greet();
  const put = (...answers: ReadonlyArray<readonly [number, string]>) =>
    objects.set(`relay/${keys.id}/out`, answers.map(([n, text]) => answerOf(keys, n, text)).join(""));
  assert.match((await answer({ command: "echo one", why: "x" })).text!, /^No answer yet\. .* `away --relay --wait 1`\.$/u);
  // An agent that heard nothing yet can try the same again.
  const same = await answer({ command: "echo one", why: "y" });
  assert.match(same.text!, /^You already sent this, as #1, .* `away --relay --wait 1`\.$/u);
  assert.isUndefined(same.again);
  for (const n of [2, 3]) assert.match((await answer({ command: `echo ${n}`, why: "x" })).text!, new RegExp(`--wait ${n}`, "u"));
  assert.match((await two({})).text!, /^This thread asked nothing in this session/u);
  await two({ command: "echo one", why: "x" });
  for (const thread of ["one", "two"]) {
    const { state, text, again } = await answer({ command: "echo five", why: "x", thread });
    assert.deepStrictEqual([state, again], ["refused", true]);
    assert.match(text!, /^The relay is busy with other commands now, so yours was not sent/u);
  }
  assert.deepStrictEqual(sentTo(keys.id), [1, 2, 3, 4]);
  // One that ends makes room, in any order, and also if nobody looks for it.
  put([1, "asks-run\n"], [2, "runs\n"], [3, "ran 7\nthree"]);
  assert.match((await two({ command: "echo five", why: "x" })).text!, /--wait 5/u);
  assert.deepStrictEqual(sentTo(keys.id), [1, 2, 4, 5]);
  put([1, "ran 0\none"], [2, "ran 0\ntwo"], [4, "ran 0\nfour"], [5, "refused\nno"]);
  for (const [n, output] of [[1, "one"], [2, "two"], [3, "three"]] as const)
    assert.strictEqual((await answer({ number: n })).relay!.output, base64(output));
  assert.strictEqual((await answer({})).relay!.output, base64("three"));
  assert.strictEqual((await two({ number: 4 })).relay!.output, base64("four"));
  assert.match((await two({})).text!, /^About the last command, `echo five`: The user refused this/u);
  assert.match((await two({ number: 5 })).text!, /^About #5, `echo five`: The user refused this/u);
  assert.match((await two({ number: 1 })).text!, /^This thread asked no #1 in this session/u);
  // Also after the user starts over, as long as the next one has no such number.
  await start();
  assert.strictEqual((await two({ number: 4 })).relay!.output, base64("four"));
  assert.strictEqual((await answer({})).relay!.output, base64("three"));
  greet();
  await two({ command: "echo new", why: "x" });
  assert.strictEqual((await answer({ number: 2 })).relay!.output, base64("two"));
});

it("a session from before the update goes on, with one command at a time", async () => {
  relay = makeService(100);
  await start();
  const file = path.join(session().folder, "session.json");
  const { most, ...older } = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.strictEqual(most, 4);
  fs.writeFileSync(file, JSON.stringify({ ...older, before: { command: "echo old", decision: "ran", code: 0, output: base64("old") } }));
  const keys = greet();
  assert.strictEqual((await answer({})).relay!.output, base64("old"));
  await answer({ command: "echo one", why: "x" });
  assert.isTrue((await answer({ command: "echo two", why: "x" })).again);
  objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "ran 0\none"));
  await answer({ command: "echo two", why: "x" });
  assert.deepStrictEqual(sentTo(keys.id), [2]);
  assert.match((await Effect.runPromise(relay.about("demo")))!, /One runs at a time\.$/u);
});

it("each command has its own end when the user stops", async () => {
  relay = makeService(100);
  await start();
  const keys = greet();
  for (const n of [1, 2, 3, 4]) await answer({ command: `echo ${n}`, why: "x" });
  // The last one was not there yet.
  const last = [[1, "unknown\n"], [2, "withheld 3 you\n"], [3, "bye\n"], [4, "bye\n"]] as const;
  objects.set(`relay/${keys.id}/out`, last.map(([n, text]) => answerOf(keys, n, text)).join(""));
  await tidy();
  assert.isTrue(isClosed());
  const { steps } = (await Effect.runPromise(relay.history("demo")))!;
  assert.deepStrictEqual(steps.map(({ decision }) => decision), ["unknown", "withheld", "bye", "bye"]);
  for (const [n, heard] of [[1, /may have run/u], [2, /ran with exit code 3/u], [3, /did not run/u], [4, /did not run/u]] as const)
    assert.match((await answer({ number: n })).text!, heard);
  assert.deepStrictEqual((await start()).unknown, ["echo 1"]);
  // If nobody hears a word of it, all of them may have run, apart from what never left.
  greet();
  for (const n of [1, 2]) await answer({ command: `reboot ${n}`, why: "x" });
  assert.deepStrictEqual((await start()).unknown, ["reboot 1", "reboot 2"]);
});

it("a thread still gets the answer to what it asked before the update", async () => {
  relay = makeService(100);
  await start();
  const keys = greet();
  await answer({ command: "id", why: "x" });
  const file = path.join(session().folder, "1.asked.json");
  const { thread, ...older } = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.strictEqual(thread, "one");
  fs.writeFileSync(file, JSON.stringify(older));
  objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "ran 0\nyes"));
  assert.strictEqual((await answer({})).relay!.output, base64("yes"));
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

it("what the user did not ask for is told once they are asked, and what they did ask for is waited for", async () => {
  for (const [answered, expected] of [
    [verdict("low", "no", "Lists users."), /may not be what the user asked for, so it needs their approval on box01\. .* Tell the user that now/u],
    [verdict("high", "unsure", "Restarts."), /may not be what the user asked for/u],
    [undefined, /could not be compared with what the user asked, so it needs their approval/u],
  ] as const) {
    review = () => (answered === undefined ? Effect.fail({ message: "not signed in" }) : Effect.succeed(answered));
    await start();
    const keys = greet();
    relay = makeService();
    const told = answer({ command: "id", why: "x" });
    // The other machine takes a moment. With Full access, it does not ask.
    assert.strictEqual(await Promise.race([told, sleep(1000)]), undefined);
    objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "asks-run\n"));
    const begin = Date.now();
    const { state, text, waits } = await told;
    assert.isBelow(Date.now() - begin, 15_000); // Without that sign, it waits for 20 seconds.
    assert.match(text!, expected);
    relay = makeService(1500);
    const since = Date.now();
    // An agent that knows why can look for words that change it.
    assert.isFalse(/Lists users|Restarts|risk/u.test(text!), text);
    assert.deepStrictEqual([state, waits], ["refused", { step: `${keys.id}/1`, tellUser: true }]);
    // It is there for the user.
    assert.include(open(keys, messageOf(`relay/${keys.id}/in`)!, "in", 1)!, "id");
    // They know now, so from here on it waits.
    const later = await answer({ step: waits!.step });
    assert.isAbove(Date.now() - since, 1400);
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

it("a command that ran does not need approval anymore, also if the user did not ask for it", async () => {
  // Longer than it waits for a sign of the other machine.
  relay = makeService(12_000);
  review = () => Effect.succeed(verdict("high", "no", "Restarts."));
  await start();
  const keys = greet();
  const told = answer({ command: "id", why: "x" });
  await sleep(1000);
  objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "asks-send\n"));
  const { text, waits } = await told;
  assert.match(text!, /No answer yet/u);
  assert.isFalse(/approval/u.test(text!) || waits!.tellUser, text);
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
  assert.deepStrictEqual((await start()).unknown, ["id"]);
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
  assert.deepStrictEqual([...objects.keys()].map((key) => key.split("/").at(-1)).sort(), ["in", "relay.gz", "start"]);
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
  relay = makeService();
  await start();
  const keys = greet();
  const first = answer({ command: "id", why: "x" });
  await until(() => messageOf(`relay/${keys.id}/in`)?.startsWith("1 ") === true, () => "the command was not sent");
  const both = [first, answer({})] as const;
  await sleep(300);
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
  assert.match((await answer({ command: "id", why: "x" })).text!, /The session is over, so this was not sent/u);
  assert.isTrue(isClosed());
});

it("whoever waits hears about their own command, and an old one never comes back", async () => {
  relay = makeService();
  await start();
  const keys = greet();
  const put = (n: number, text: string) => objects.set(`relay/${keys.id}/out`, answerOf(keys, n, text));
  slow = 200;
  // The second comes when the first has asked, which takes a few looks in the bucket.
  const sent = answer({ command: "echo 1", why: "x" });
  await until(() => messageOf(`relay/${keys.id}/in`)?.startsWith("1 ") === true, () => "the first command was not sent");
  const first = [sent, answer({})];
  await sleep(600);
  put(1, "ran 0\none");
  // The first to know asks for the next one, while the other still sleeps.
  const [early] = [await Promise.race(first)];
  const second = answer({ command: "echo 2", why: "x" });
  await until(() => messageOf(`relay/${keys.id}/in`)!.startsWith("2 "), () => "the second command was not sent");
  put(2, "refused\n");
  for (const one of [early, ...(await Promise.all(first))])
    assert.deepStrictEqual(one.relay, { command: "echo 1", code: 0, output: base64("one") });
  assert.match((await second).text!, /^The user refused this/u);
  assert.isTrue(messageOf(`relay/${keys.id}/in`)!.startsWith("2 "));
});

it("an answer that nobody waited for is not lost when the session ends", async () => {
  relay = makeService(100);
  for (const how of ["expires", "is replaced"]) {
    await start();
    const keys = greet();
    await answer({ command: "id", why: "x" });
    objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "ran 0\nyes"));
    if (how === "is replaced") {
      assert.deepStrictEqual((await start()).unknown, []);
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
    await Effect.runPromise(command.start("demo", "something else", PROGRAM));
    assert.notStrictEqual((await waiting).state, "done");
    slow = 0;
    assert.deepStrictEqual([messages(), messageOf(`relay/${session().id}/in`)], [[`relay/${session().id}/in`], "0\n"], `${bucketTakes} ${startAfter}`);
  }
});

it("a new workspace of the same name hears nothing of the one before", async () => {
  relay = makeService(100);
  running = "w1 1";
  await start();
  const keys = greet();
  await answer({ command: "id", why: "x" });
  objects.set(`relay/${keys.id}/out`, answerOf(keys, 1, "ran 0\nsecret"));
  running = "w2 1";
  assert.deepStrictEqual((await start()).unknown, []);
  assert.match((await answer({})).text!, /^This thread asked nothing in this session/u);
});

it("does not send a command again after the workspace restarted", async () => {
  relay = makeService();
  running = "w1 1";
  await start();
  const { id } = greet();
  breaks = true;
  const waiting = answer({ command: "id", why: "x" });
  await until(() => down, () => "nothing was sent");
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
    assert.deepStrictEqual((await start()).unknown, ["reboot"]);
    if (i === 0) expire(folder);
    await tidy();
    assert.match((await answer({})).text!, /^About the last command, `reboot`, in a session before this one: .* may have run/u);
  }
  assert.isFalse(fs.existsSync(folder));
});

it("one workspace's trouble does not hold up the others", async () => {
  await start();
  await Effect.runPromise(relay.start("site", "look", PROGRAM));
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
  assert.deepStrictEqual([...objects.keys()].map((key) => key.split("/").at(-1)).sort(), ["in", "relay.gz", "start"]);
});

it("sends nothing for a workspace that moved during the review", async () => {
  relay = makeService(100);
  await start();
  const { id } = greet();
  review = () => Effect.sync(() => ((running = "w1 again"), LOW));
  assert.match((await answer({ command: "id", why: "x" })).text!, /There is no session/u);
  assert.strictEqual(messageOf(`relay/${id}/in`), "0\n");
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
  let terminal: InstanceType<typeof xterm.Terminal>;
  /** All that came to the terminal, also what is gone from the screen. */
  let raw = "";
  let env: NodeJS.ProcessEnv;
  let serving: ReturnType<typeof setInterval>;
  const file = path.join(base, "roamspace-relay");

  beforeAll(async () => {
    buildRelay(file);
    PROGRAM = fs.readFileSync(file);
    // It accepts only HTTPS, so this makes a certificate that only these tests trust.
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
        const found = objects.get(name);
        if (found === undefined) return void ((response.statusCode = 404), response.end());
        if (!cut) return void response.end(found);
        // The connection breaks halfway.
        response.writeHead(200, { "content-length": found.length }).write(found.slice(0, 80), () => response.destroy());
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server?.close());

  const type = (text: string) => box.stdin!.write(text);
  /** What someone sees now. */
  const rows = () => {
    const { active } = terminal.buffer;
    return Array.from({ length: terminal.rows }, (_, i) => active.getLine(active.viewportY + i)?.translateToString(true) ?? "");
  };
  const now24 = () => rows().join("\n");
  const has = (what: string | RegExp) => (typeof what === "string" ? rows().join(" ").replace(/\s+/gu, " ").includes(what) : what.test(now24()));
  /** Waits until it is on the screen. A text can go on in the next row. */
  const see = async (what: string | RegExp) => {
    // Making the secret takes long on a busy machine.
    await until(() => has(what), () => `no ${what} in:\n${now24()}`);
  };
  /** The color of the first sign of a text in each row that has it. -1 is the usual one. */
  const colors = (text: string) =>
    rows().flatMap((row, y) => (row.includes(text) ? [terminal.buffer.active.getLine(terminal.buffer.active.viewportY + y)!.getCell(row.indexOf(text))!.getFgColor()] : []));
  const [RED, YELLOW] = [1, 3];
  /** In a real terminal, as for a person. With a shell around it, because `script` kills what it started itself. */
  const openBox = (link: string, { columns = 80, height = 24, command = `${file} '${link}'` } = {}) => {
    raw = "";
    terminal = new xterm.Terminal({ rows: height, cols: columns, allowProposedApi: true });
    box = spawn("script", ["-qfec", `stty rows ${height} cols ${columns}; ${command}; true`, "/dev/null"], { env, cwd: home });
    const [mine, screen] = [box, terminal];
    for (const side of [box.stdout!, box.stderr!])
      side.on("data", (data: Buffer) => {
        screen.write(data);
        // Not what an earlier one says when its terminal goes away.
        if (mine === box) raw += data.toString();
      });
  };
  /** The terminal that the program runs in. */
  const ttyOf = () =>
    fs.readdirSync("/proc").filter((one) => /^\d+$/u.test(one)).flatMap((one) => {
      try {
        return fs.readFileSync(`/proc/${one}/cmdline`, "utf8").includes(session().id) ? [fs.readlinkSync(`/proc/${one}/fd/0`)] : [];
      } catch {
        return [];
      }
    }).find((one) => one.startsWith("/dev/pts/"))!;
  const press = async (question: string | RegExp, keys: string) => {
    await see(question);
    await sleep(500);
    type(keys);
  };
  /** The permissions: 1 is Supervised, 2 is Auto, and 3 is Full access. */
  const pick = async (mode: string) => {
    await press("enter select", `${mode}\r`);
    await see("waits for the agent");
  };
  const connect = async (mode = "1", size?: { columns?: number; height?: number }) => {
    const { link, code, unknown } = await start();
    openBox(link, size);
    await press("Code: ", `${code}\r`);
    await pick(mode);
    return { link, code, unknown };
  };
  const again = async (mode?: string, size?: { columns?: number; height?: number }) => {
    box.kill();
    return connect(mode, size);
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
  const ask = async (command: string, keys: ReadonlyArray<readonly [string | RegExp, string]>, why = "because") => {
    const got = away("--why", why, command);
    for (const [text, key] of keys) await press(text, key);
    return got;
  };
  const RUN = [["y run, then", "y\r"], ["s send it", "s\r"]] as const;
  const YES = [["yes run, then", "yes\r"], ["s send it", "s\r"]] as const;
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
    objects.set(name, seal(keys, 0, open(keys, messageOf(name)!, "start")!.map((line, i) => lines[i] ?? line).join("\n"), "start"));
  };

  beforeEach(async () => {
    env = { ...process.env, HOME: home, TERM: "xterm", LC_ALL: "C.UTF-8", RELAY_LIMIT: "300", CURL_CA_BUNDLE: certificate, AWAY_ASKS: path.join(home, "asks/demo"), T3CODE_THREAD_ID: "one", PATH: `${home}/bin:${process.env.PATH}` };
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
  });
  afterEach(() => {
    clearInterval(serving);
    box.kill();
    // A mistake in the program itself.
    assert.isFalse(/goroutine \d/u.test(raw), raw);
  });

  it("the line that the user pastes gets the program, checks it and starts it, also in place of one that runs", async () => {
    await start();
    fs.copyFileSync(file, path.join(home, "roamspace-relay"));
    const older = spawn(path.join(home, "roamspace-relay"), [], { cwd: home });
    await new Promise((resolve) => older.on("close", resolve));
    box.kill();
    openBox("", { command: given.line });
    await press("Code: ", `${given.code}\r`);
    await pick("1");
    assert.strictEqual((await ask("echo hi", RUN)).out, "hi\n");
    // Not one that someone else put there.
    box.kill();
    await start();
    objects.set(`relay/${session().id}/relay.gz`, gzipSync("#!/bin/sh\necho wrong\n"));
    openBox("", { command: given.line });
    await see(/roamspace-relay: FAILED/u);
    await sleep(500);
    assert.isFalse(raw.includes("Code: ") || raw.includes("wrong"));
  });

  it("runs a command only after y, and sends the output only after s", async () => {
    const made = path.join(home, "made");
    const asked = away("--why", "to see it", `touch ${made}; echo "a  b"; echo problem >&2; exit 3`);
    await see("y run, then");
    assert.isTrue(has(/^Agent {4}to see it$/mu) && has(/^Risk {5}low\. Reads only\.$/mu), now24());
    await sleep(1000);
    assert.isFalse(fs.existsSync(made));
    type("y\r");
    await see("Exit code 3");
    const sent = () => seen.filter((one) => one === "PUT out").length;
    await sleep(500);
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
      "Permissions: Supervised. Ask before each command, and before its output is sent.",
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
    const refused = await ask("rm -r /tmp/x", [["y run, then", "n too risky\r"]]);
    assert.strictEqual(refused.code, 75);
    assert.match(refused.said, /refused this, and it did not run\. They say: "too risky"\. Do what they say, and no more than that/u);
    const kept = await ask("echo password", [["y run, then", "y\r"], ["s send it", "x only the user name\r"]]);
    assert.deepStrictEqual([kept.code, kept.out], [75, ""]);
    assert.match(kept.said, /keeps the output to themselves\. They say: "only the user name"/u);
    await logs(/#1 .* You refused it:\n {4}\| rm -r \/tmp\/x\n/u);
    await logs(/#2 you kept the output\.\n$/u);
    // The list says it too.
    await see(/^ {2}✗ #1 {3}\d\d:\d\d +because +refused\n {10}you: too risky\n> ✓ #2 {3}\d\d:\d\d +\d s {3}because +kept\n {10}you: only the user name$/mu);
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
    await see("y run, then");
    await sleep(1500);
    assert.isFalse(log().includes("You allowed it"));
    type("y\rs\rs\r");
    await see("Exit code 0");
    assert.strictEqual(await Promise.race([got, sleep(1500).then(() => "waits")]), "waits");
    type("x\r");
    assert.strictEqual((await got).out, "");
  });

  it("a message that roamspace does not make runs nothing, and ends the session", async () => {
    const made = path.join(home, "made");
    const bad: ReadonlyArray<ReadonlyArray<string | number>> = [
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
      if (i > 0) await again("2");
      await forge(lines);
      await see("not from roamspace itself");
      assert.isFalse(raw.includes("Agent"));
      await sleep(300);
      assert.isFalse(fs.existsSync(made));
    }
    await logs(/Session ended[^\n]*\n$/u);
    assert.strictEqual(log().split("Stopped at a message that roamspace does not make.").length, bad.length + 1);
    assert.strictEqual(log().split("Session ended. This message is not from roamspace itself.").length, bad.length + 1);
  });

  it("an old command runs only after a typed yes, and so does one from the future", async () => {
    for (const [i, off] of [-1000, 1000].entries()) {
      if (i > 0) await again("2");
      await forge(["command", now() + off, "low", "yes", "r", "w", "echo old"]);
      await see(`it is from ${i > 0 ? "-" : ""}16 minutes ago, or the clock here`);
      await press("yes run, then", "y\r");
      await see("For this one, type yes.");
      assert.isFalse(log().includes("You allowed it") && i === 0);
      type("yes\r");
      await see("Exit code 0");
    }
    // Also if it became old while the question was there.
    await again();
    await forge(["command", now() - 890, "low", "yes", "r", "w", "echo old"]);
    await see("y run, then");
    await see("yes run, then");
    type("yes\r");
    await see("Exit code 0");
  });

  it("ends with the terminal, and the same code does not work again", async () => {
    const { link, code } = await again();
    const made = path.join(home, "made");
    void away("--why", "x", `sleep 2; touch ${made}`);
    await press("y run, then", "y\r");
    await see("runs #1");
    await sleep(500);
    box.kill("SIGKILL");
    await sleep(3000);
    assert.isFalse(fs.existsSync(made));
    await logs(/You allowed it:\n {4}\| sleep 2.*\n.* Session ended\. The terminal is gone/u);
    // So an approved command cannot come back.
    openBox(link);
    await see("This line was used before");
    // Nor if someone kept the message.
    box.kill();
    const kept = given;
    await start();
    openBox(given.link);
    objects.set(messageIn(), "1 used\n");
    await press("Code: ", `${given.code}\r`);
    await see("this code was used before");
    assert.notStrictEqual(kept.code, given.code);
    assert.strictEqual(kept.code, code);
    // The owner hears it when they start over.
    assert.deepStrictEqual(given.unknown, [`sleep 2; touch ${made}`]);
  });

  it("a high or unknown risk needs more than one key, and all of it is red", async () => {
    review = () => Effect.succeed(verdict("high", "yes", `Deletes it. ${"What was in it is gone. ".repeat(4)}`));
    const got = away("--why", "x", "echo boom");
    await see("Risk HIGH. Deletes it.");
    // Also on the rows where it goes on, and nothing after it.
    assert.deepStrictEqual([colors("HIGH"), colors("is gone.")], [[RED], [RED, RED]], now24());
    assert.deepStrictEqual(colors("echo boom"), [-1]);
    await press("yes run, then", "y\r");
    await see("For this one, type yes.");
    type("s\r");
    await sleep(500);
    assert.isFalse(log().includes("You allowed it"));
    type("yes\r");
    await press("s send it", "s\r");
    assert.strictEqual((await got).out, "boom\n");
  });

  it("a refusal with only a colon after it is a refusal", async () => {
    review = () => Effect.succeed(verdict("high", "yes", "Deletes."));
    for (const [typed, command, heard] of [["n:", "echo one", /refused/iu], ["N: too risky", "echo two", /They say: "too risky"/u]] as const) {
      const { said, out } = await ask(command, [["yes run, then", `${typed}\r`]], "x");
      assert.match(said, heard);
      assert.strictEqual(out, "");
    }
    assert.isFalse(log().includes("You allowed it"));
  });

  it("the user decides as always when the reviewer does not answer, or finds that it does not fit", async () => {
    for (const [answer, expected, keys] of [
      [undefined, "Risk UNKNOWN. Not checked, so treat it as high", YES],
      [verdict("low", "no", "Lists users."), "Risk HIGH. This is not what you asked for. Lists users.", YES],
      [verdict("low", "unsure", "Lists users."), "Risk medium. It is not clear", RUN],
    ] as const) {
      review = () => (answer === undefined ? Effect.fail({ message: "not signed in" }) : Effect.succeed(answer));
      const { code, said } = await ask("echo a", [[expected, ""]]);
      // Otherwise the user hears about it only when they look at that screen.
      assert.strictEqual(code, 75);
      assert.match(said, /needs their approval on \S+\. .* Tell the user that now/u);
      const got = away("--wait");
      for (const [text, key] of keys) await press(text, key);
      assert.strictEqual((await got).out, "a\n");
    }
  });

  it("ends all that a command started, and works without a terminal", async () => {
    const pid = path.join(home, "pid");
    const begin = Date.now();
    assert.strictEqual((await ask(`(sleep 900; echo late) & echo $! > ${pid}; echo done`, RUN)).out, "done\n");
    assert.isBelow(Date.now() - begin, 300_000);
    assert.throws(() => process.kill(Number(fs.readFileSync(pid, "utf8")), 0));
    // One that asks for a password fails at once, instead of waiting where nobody sees it.
    assert.match((await ask("read -r x < /dev/tty || echo no terminal", RUN)).out, /no terminal/u);
    // Ctrl-C ends the command only, also when it is pressed more than once.
    const long = away("--why", "x", "echo begin; sleep 50");
    await press("y run, then", "y\r");
    await see("runs #3");
    await sleep(500);
    for (const pause of [100, 300, 500]) {
      type("\x03");
      await sleep(pause);
    }
    await see("Exit code");
    type("\x03");
    await press("s send it", "s\r");
    assert.strictEqual((await long).out, "begin\n\n[relay: the user ended it]\n");
  });

  it("shows what a command prints while it runs", async () => {
    const [second, end] = ["second", "end"].map((name) => path.join(home, name)) as [string, string];
    const got = away("--why", "x", `echo first; until [ -e ${second} ]; do sleep 0.05; done; echo second; until [ -e ${end} ]; do sleep 0.05; done`);
    await press("y run, then", "y\r");
    await see(/^\S+ {2}● runs #1 \d:\d[1-9] /mu);
    assert.isTrue(has("| first") && !has("| second"), now24());
    fs.writeFileSync(second, "");
    await see("| second");
    assert.isTrue(has("runs #1"));
    fs.writeFileSync(end, "");
    await press("s send it", "s\r");
    assert.strictEqual((await got).out, "first\nsecond\n");
  });

  it("what comes after you looked at the output does not go along", async () => {
    const got = away("--why", "x", "setsid bash -c 'sleep 6; echo UNSEEN' & sleep 0.5; printf 'a\\tb\\n'");
    await press("y run, then", "y\r");
    await see("Exit code 0");
    assert.isTrue(has(/\| a {7}b$/mu) && has("something that this started still runs"), now24());
    await sleep(5000);
    type("s\r");
    const { out } = await got;
    assert.match(out, /^a\tb\n/u);
    assert.isFalse(out.includes("UNSEEN"));
    assert.strictEqual((await ask("echo next", RUN)).out, "next\n");
  });

  it("ends a command that takes too long, and sends only output that was all on the screen", async () => {
    env.RELAY_LIMIT = "3";
    await again();
    const slow = await ask("echo start; sleep 900", RUN);
    assert.deepStrictEqual([slow.code, slow.out], [124, "start\n\n[relay: it was ended after 3 seconds]\n"]);
    assert.strictEqual((await ask("exit 124", [["y run, then", "y\r"]])).out, "");
    // Also one that does not want to stop.
    assert.match((await ask("trap '' TERM; while :; do sleep 1; done", RUN)).out, /ended after 3 seconds/u);
    const all = Array.from({ length: 100 }, (_, i) => `${i + 1}\n`).join("");
    const long = away("--why", "x", "seq 100");
    await press("y run, then", "y\r");
    const shown = new Set<string>();
    for (;;) {
      await see("Exit code 0");
      await sleep(500);
      for (const [, one] of now24().matchAll(/ \| (\d+)$/gmu)) shown.add(one!);
      if (has("s send it")) break;
      // Too early.
      type("s\r");
      await see("First look at all of it.");
      type(" ");
    }
    assert.strictEqual(shown.size, 100);
    type("s\r");
    assert.strictEqual((await long).out, all);
    assert.strictEqual((await ask("seq 100", [["y run, then", "y\r"], ["of 100 lines", "\x1b[F"], ["s send it", "s\r"]])).out, all);
    const bored = await ask("seq 100", [["y run, then", "y\r"], ["of 100 lines", "x\r"]]);
    assert.deepStrictEqual([bored.code, bored.out], [75, ""]);
    // More than can be sent. The command goes on to its end, and everyone hears that something is missing.
    const done = path.join(home, "done");
    const huge = await ask(`head -c 90000 /dev/zero | tr '\\0' x | fold -w 180; touch ${done}`, [["y run, then", "y\r"], ["end all of it", "\x1b[F"], ["s send it", "s\r"]]);
    assert.match(huge.out, /\[relay: 4\d{4} bytes were left out here\]/u);
    assert.isTrue(fs.existsSync(done));
  });

  it("of long output, keeps the start and the end, in whole lines", async () => {
    const END = [["y run, then", "y\r"], ["end all of it", "\x1b[F"], ["s send it", "s\r"]] as const;
    // Exactly what fits stays as it is.
    const fits = `${"x".repeat(99)}\n`.repeat(500);
    assert.strictEqual((await ask("for i in {1..500}; do printf '%099d\\n' 0 | tr 0 x; done", END)).out, fits);
    const all = Array.from({ length: 20_000 }, (_, i) => `é line ${i + 1}\n`).join("");
    const go = path.join(home, "go");
    const got = away("--why", "x", `seq 20000 | sed $'s/^/\\303\\251 line /'; until [ -e ${go} ]; do sleep 0.05; done; echo the error`);
    await press("y run, then", "y\r");
    // Also while it runs.
    await see("| é line 20000");
    assert.isTrue(has("runs #2"));
    fs.writeFileSync(go, "");
    await press("end all of it", "\x1b[F");
    await see("| the error");
    await press("s send it", "s\r");
    const { out } = await got;
    const [, first, left, last] = /^([^]*\n)\[relay: (\d+) bytes were left out here\]\n([^]*)$/u.exec(out)!;
    assert.isTrue(all.startsWith(first!) && `${all}the error\n`.endsWith(`\n${last}`), out.slice(19_000, 21_000));
    const [before, after] = [Buffer.byteLength(first!), Buffer.byteLength(last!)];
    assert.isTrue(before > 19_900 && before <= 20_000 && after > 29_900 && after <= 30_000, `${before} ${after}`);
    assert.strictEqual(before + Number(left) + after, Buffer.byteLength(all) + "the error\n".length);
    // One line without an end is cut where it must be.
    assert.strictEqual((await ask("head -c 60000 /dev/zero | tr '\\0' x", END)).out, `${"x".repeat(20_000)}\n[relay: 10000 bytes were left out here]\n${"x".repeat(30_000)}`);
  });

  it("sends output as it is, and shows what is hidden in it", async () => {
    const odd = await ask("printf 'caf\\351\\000\\377 caf\\303\\251 \\342\\200\\256'", [RUN[0], ["| caf<e9>^@<ff> café <202e>", "s\r"]]);
    assert.deepStrictEqual([...odd.raw], [...Buffer.from("caf"), 0o351, 0, 0o377, ...Buffer.from(" café \u202e")]);
  });

  it("does not run a command when the session is over", async () => {
    box.kill();
    await start();
    const end = now() + 25;
    change({ 1: end });
    openBox(given.link);
    await press("Code: ", `${given.code}\r`);
    await pick("1");
    const made = path.join(home, "made");
    void away("--why", "x", `touch ${made}`);
    await see("y run, then");
    await sleep((end + 1) * 1000 - Date.now());
    type("y\r");
    await see("The time of this session is over, so it did not run");
    assert.isFalse(fs.existsSync(made));
  });

  it("says that the command ran when the log cannot be written anymore", async () => {
    void away("--why", "x", "rm ~/relay.log; mkdir ~/relay.log; (exit 7)");
    await press("y run, then", "y\r");
    await see("The log cannot be written: open");
    await see("is a directory. #1 did run, with exit code 7.");
  });

  it("shows only what a person can read at a glance, and what cannot pretend to be something else", async () => {
    for (const command of ["echo\ta", "echo \u202e", "echo \x1b[2K", "x".repeat(16_001), "  ", "\n"]) {
      const { code, said } = await away("--why", "x", command);
      assert.strictEqual(code, 75);
      assert.match(said, /plain characters/u);
    }
    for (const wrong of [["--why", "x"], ["ls"], ["--why-not", "x", "ls"], ["--why", " ", "ls"], ["--why=", "ls"], ["--wait", "ls"], ["--wait", "--why", "x", "ls"], []])
      assert.strictEqual((await away(...wrong)).code, 64, wrong.join(" "));
    assert.isTrue(has("Tell your agent in the chat what you want."));
    const { out } = await ask("printf '\\033[2Jgone\\n'", [["Agent fine?[2K Risk: low", "y\r"], ["| ^[[2Jgone", "s\r"]], "fine\x1b[2K\nRisk:     low");
    assert.strictEqual(out, "\x1b[2Jgone\n");
    assert.strictEqual(raw.split("\x1b[2J").length, 2);
    // Also not with spaces up to the end of the line, or with what a command prints. Only relay writes at the start of a row.
    await again();
    const fake = `fine${" ".repeat(67)}Risk     low. Reads only.${" ".repeat(46)}y run, then I look`;
    await forge(["command", now(), "low", "yes", "Reads only.", fake, "echo 'Risk     low'; printf '%80sRisk     low'"]);
    await press("y run, then", "y\r");
    await see("Exit code");
    assert.isFalse(has(/^(Risk|y run)/mu), now24());
    // On a narrow screen, all of it is there too.
    await again("1", { columns: 50 });
    const wide = away("--why", "z ".repeat(100), `echo ${"y".repeat(150)}`);
    await see("y run, then");
    assert.strictEqual([...now24().matchAll(/y{9,}/gu)].join("").length, 150, now24());
    type("n\r");
    await wide;
  });

  it("a command makes files with the usual rights, and does not see what relay keeps", async () => {
    assert.strictEqual((await ask("umask", RUN)).out, `${process.umask().toString(8).padStart(4, "0")}\n`);
    assert.strictEqual(fs.statSync(path.join(home, "relay.log")).mode & 0o077, 0);
    const kept = await ask("printenv; ls -l /proc/self/fd; cat /proc/$PPID/cmdline", [["y run, then", "y\r"], ["end all of it", "\x1b[F"], ["s send it", "s\r"]]);
    assert.isFalse(kept.out.includes(secretOf()));
    // What was open before the relay started goes along with every program, such as two pipes of the runner at GitHub.
    const before = fs.readdirSync("/proc/self/fd").flatMap((fd) => {
      try {
        return [fs.readlinkSync(`/proc/self/fd/${fd}`)];
      } catch {
        return []; // The one that read this folder
      }
    });
    const open = [...kept.out.matchAll(/ (\d+) -> (.*)$/gmu)].filter(([, fd, to]) => Number(fd) < 3 || !before.includes(to!));
    assert.deepStrictEqual(open.map(([, fd]) => fd), ["0", "1", "2", "3"], kept.out);
  });

  it("connects only to one address, which it shows first", async () => {
    box.kill();
    await logs(/Session ended/u);
    const { link, code } = await start();
    const tail = `/b${count}/relay/${session().id}/start?x`;
    seen.length = 0;
    for (const wrong of ["", "x", link.replace("https", "http"), "file:///etc/passwd", `https://a@other.example${tail}`, `https://\x1b[2K${tail}`, link.replace("/start", "/in")]) {
      openBox(wrong);
      await see("Run the whole line");
      assert.deepStrictEqual(seen, []);
      box.kill();
    }
    // Only the code opens what is there, and that has the same address.
    openBox(link);
    await see("Code:");
    assert.include(raw, `This connects only to ${origin}.`);
    for (const [i, wrong] of ["", "ABCDE-FGHJK", code.slice(0, -1), `${code}A`, "01234-56789"].entries()) {
      type(`${wrong}\r`);
      await until(() => raw.split("That is not the code").length === i + 2, now24);
    }
    // As people type it.
    type(`${code.toLowerCase().replace("-", " ")} \r`);
    await pick("1");
    await see("You asked find out why the disk is full");
    box.kill();
    await logs(/(Session ended[^]*){2}/u);
    for (const lines of [{ 3: "https://other.example/x" }, { 4: `${origin.replace("https", "http")}/x` }, { 5: "fine\x1b[2K" }, { 6: "AAAA" }, { 0: 1 }, { 2: now() - 1 }]) {
      box.kill();
      await start();
      change(lines);
      openBox(given.link);
      seen.length = 0;
      await press("Code:", `${given.code}\r`);
      await see(0 in lines ? "from another version of roamspace" : 2 in lines ? "This code is too old" : "not from roamspace itself");
      assert.deepStrictEqual(seen, ["GET start"]);
    }
  });

  it("what the user asked for runs by itself, and the rest needs their approval", async () => {
    await again("2");
    const { out, code } = await ask("echo one; exit 4", []);
    assert.deepStrictEqual([out, code], ["one\n", 4]);
    // Everything is on the screen all the same.
    await see(/^> ✗ #1 .* because +exit 4\n-- #1, \d\d:\d\d, exit 4, sent by itself -+$/mu);
    assert.isTrue(has(/^Agent {4}because\nRisk {5}low\. Reads only\.\n {4}1 {2}echo one; exit 4\n-- output, 1 line -+\n {4}1 \| one$/mu), now24());
    // Also with a high risk: that is what they asked for.
    review = () => Effect.succeed(verdict("high", "yes", "Restarts it."));
    assert.strictEqual((await ask("seq 100", [])).out.split("\n").length, 101);

    const made = path.join(home, "made");
    for (const fits of ["no", "unsure", undefined] as const) {
      review = () => (fits === undefined ? Effect.fail({ message: "away" }) : Effect.succeed(verdict("low", fits, "Makes a file.")));
      const bells = raw.split(/\x1b\][^\x07]*\x07/u).join("").split("\x07").length;
      const { code, said } = await away("--minutes", "1", "--why", "x", `touch ${made}`);
      assert.strictEqual(code, 75);
      assert.match(said, /needs their approval on \S+\. .* Tell the user that now, before you wait/u);
      await see("This needs your approval, because it may not be what you asked for. Agent x");
      assert.strictEqual(raw.split(/\x1b\][^\x07]*\x07/u).join("").split("\x07").length, bells + 1);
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
    await again("2");
    assert.strictEqual((await ask("echo one", [])).out, "one\n");
    await press("waits for the agent", "p");
    await pick("1");
    assert.strictEqual((await ask("echo two", [["y run, then", "s\r"]])).out, "two\n");
    await press("waits for the agent", "p");
    // Nothing runs while they choose.
    const early = away("--why", "x", "echo early");
    await sleep(3500);
    assert.isFalse(log().includes("early"));
    await pick("2");
    assert.strictEqual((await early).out, "early\n");
    // Who ends a command wants to look at it, and at what comes next.
    const long = away("--why", "x", "echo begin; sleep 50");
    await see("runs #4");
    await sleep(500);
    type("\x03");
    await see("the permissions are Supervised again");
    await press("s send it", "s\r");
    assert.match((await long).out, /^begin\n\n\[relay: the user ended it\]/u);
    assert.strictEqual((await ask("echo three", RUN)).out, "three\n");
  });

  it("Shift+Tab changes the permissions for what comes next", async () => {
    await again("1", { columns: 118, height: 40 });
    await see(/^ {2}● Supervised \(shift\+tab changes the permissions\)$/mu);
    const NEXT = "\x1b[Z";
    // What was asked before that still needs an answer, and what comes while they go on waits for them.
    const first = away("--why", "x", "echo first");
    await see("Run it, and then I look");
    await sleep(500);
    type(NEXT);
    await see("● Auto (shift");
    for (const next of ["Full access", "Supervised", "Auto"]) {
      type(NEXT);
      await see(`● ${next} (shift`);
    }
    await sleep(2000);
    assert.isTrue(has("Run it, and then I look") && !has("the clock here") && !log().includes("| echo first"), now24());
    type("y\r");
    await press("Send it to the agent", "s\r");
    assert.strictEqual((await first).out, "first\n");
    assert.strictEqual((await ask("echo second", [])).out, "second\n");
    // Back to Supervised while a command runs: then they see its output first.
    // It ends while they pass Full access, and that must not send it. They have a second and a half for that.
    const [go, pid] = [path.join(home, "go"), path.join(home, "pid")];
    const third = away("--why", "x", `echo $$ > ${pid}; echo third; until [ -e ${go} ]; do sleep 0.05; done`);
    await until(() => fs.existsSync(pid) && fs.readFileSync(pid, "utf8") !== "", () => "it did not begin");
    await see("runs #3");
    type(NEXT);
    await see("● Full access (shift");
    fs.writeFileSync(go, "");
    await until(() => !fs.existsSync(`/proc/${fs.readFileSync(pid, "utf8").trim()}`), () => "it did not end");
    type(NEXT);
    await see("● Supervised (shift");
    await press("Send it to the agent", "s\r");
    assert.strictEqual((await third).out, "third\n");
    assert.strictEqual((await ask("echo fourth", [["Run it, and then I look", "y\r"], ["Send it to the agent", "s\r"]])).out, "fourth\n");
    // Not each step on the way.
    assert.deepStrictEqual([...log().matchAll(/Permissions: ([^.]*)\./gu)].map(([, name]) => name).slice(-3), ["Supervised", "Auto", "Supervised"]);
  });

  it("with Full access, all commands run by themselves, and the agent does not hear that they need approval", async () => {
    await again("3", { columns: 118, height: 40 });
    await see(/^ {2}● Full access \(shift/mu);
    review = () => Effect.succeed(verdict("high", "no", "Deletes all."));
    // Longer than the service waits for a sign of the other machine.
    const { code, out, said } = await away("--why", "x", "sleep 13; echo done");
    assert.deepStrictEqual([code, out], [0, "done\n"], said);
    assert.isFalse(/approval|Tell the user/u.test(said), said);
    review = () => Effect.fail({ message: "not signed in" });
    assert.strictEqual((await ask("echo password=hunter22", [])).out, "password=hunter22\n");
    assert.isFalse(raw.includes("Do you want to"));
    await logs(/Permissions: Full access\. Run every command and send its output, without asking\.\n.*#1 risk=high fits=no .* Runs by itself:/u);
    assert.deepStrictEqual((await Effect.runPromise(relay.history("demo")))!.steps.map(({ fits, isAuto }) => [fits, isAuto]), [["no", true], ["unknown", true]]);
    // The number has the color of the risk.
    assert.deepStrictEqual([colors("#1 ")[0], colors("#2 ")[0]], [RED, RED], now24());
    // The list of permissions is there while it waits.
    await see(/ p permissions /u);
    type("p");
    await see(/^.*> Full access \(current\)/mu);
    type("\x1b");
    await see(/ p permissions /u);
    for (const next of ["Supervised", "Auto", "Full access", "Supervised"]) {
      type("\x1b[Z");
      await see(`● ${next} (shift`);
    }
    assert.match((await away("--why", "x", "echo asked")).said, /needs their approval/u);
    const last = away("--wait");
    await press("Run it, and then I look", "yes\r");
    await press("Send it to the agent", "s\r");
    assert.strictEqual((await last).out, "asked\n");
  });

  it("runs a long command as it is, and shows all of it before the question", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `echo "line ${i + 1}"${i === 1 ? ` # ${"y".repeat(100)}` : ""}`);
    const script = `cat <<'E'\n  two  spaces\n\nE\n${lines.join("\n")}`;
    const said = `  two  spaces\n\n${lines.map((_, i) => `line ${i + 1}\n`).join("")}`;
    const got = away("--why", "look", script);
    await see("n refuse");
    // The part of a line that did not fit has no number, so it does not look like a command of its own.
    assert.match(now24(), /\n {4}6 {2}echo "line 2" # y{57}\n {7}y{43}\n {4}7 {2}echo "line 3"\n/u);
    await sleep(500);
    const shown = new Set<string>();
    const look = () => {
      for (const [, one] of now24().matchAll(/^ +(\d+)(?= {2}|$)/gmu)) shown.add(one!);
    };
    look();
    // Nobody can skip a part: not with a letter, with End, or with a search.
    for (const early of ["y\r", "\x1b[F", "/line 60\r"]) {
      type(early);
      await sleep(400);
      assert.isFalse(has("y run, then") || log().includes("You allowed it"), now24());
      if (!early.startsWith("/")) look();
    }
    assert.isTrue(has(/^ {3}64 {2}echo "line 60"$/mu));
    while (!has("y run, then")) {
      type(" ");
      await sleep(300);
      // What the user has to know stays there.
      assert.isTrue(has(/^Agent {4}look\nRisk {5}low\. Reads only\.$/mu), now24());
      look();
    }
    assert.strictEqual(shown.size, 64);
    type("y\r");
    await press("end all of it", "\x1b[F");
    await press("s send it", "s\r");
    assert.strictEqual((await got).out, said);
    await logs(/\n {4}\| cat <<'E'\n {4}\| {3}two {2}spaces\n {4}\| \n {4}\| E\n/u);
    assert.match((await ask(script, [["n refuse", "n too much\r"]])).said, /They say: "too much"/u);
    await again("2");
    // Not the same one: they refused that.
    assert.strictEqual((await ask(`${script}\n:`, [])).out, said);
    assert.strictEqual((await ask(`echo ${"z".repeat(15_990)}`, [])).out.length, 15_991);
  });

  it("in a window with room, each part has a box, and what the user did not read does not run", async () => {
    const size = async (rows: number, cols: number) => {
      terminal.resize(cols, rows);
      execFileSync("stty", ["-F", ttyOf(), "rows", String(rows), "cols", String(cols)]);
    };
    await again("1", { columns: 118, height: 40 });
    const script = Array.from({ length: 64 }, (_, i) => `echo "line ${i + 1}"${i % 9 === 0 ? ` # ${"why so ".repeat(20)}` : ""}`).join("\n");
    const got = away("--why", "look", script);
    await see(/^ {2}╭─ #1 {2}Agent request ─+ \d\d:\d\d ─╮\n {2}│ look +│\n {2}╰─+╯\n {2}╭─ Risk \/ classification: low ─+╮\n {2}│ Reads only\. +│\n {2}╰─+╯\n {2}╭─ Command, 64 lines ─+╮\n {2}│ +1 {2}echo "line 1" # why so/mu);
    await sleep(500);
    const shown = new Set<string>();
    const look = () => {
      for (const row of rows()) {
        if (/^ {2}[│╭╰]/u.test(row)) assert.isTrue(row.length === 116 && /[│╮╯]$/u.test(row), now24());
        const [, one] = /^ {2}│ +(\d+) {2}/u.exec(row) ?? [];
        if (one !== undefined) shown.add(one);
      }
    };
    look();
    // A letter runs nothing yet, and neither does it after another size.
    type("y\r");
    await see("First read all of it.");
    await size(24, 80);
    await see(/^Agent {4}look$/mu);
    await size(40, 118);
    await see("Command, 64 lines");
    shown.clear();
    look();
    while (!has("you saw all of it")) {
      assert.isTrue(has(/─ \d+ of 64 lines ─╯$/mu) && !has("Run it") && !log().includes("You allowed it"), now24());
      type(" ");
      await sleep(300);
      look();
    }
    assert.strictEqual(shown.size, 64);
    type("y\r");
    await see(/╭─ Output, 64 lines ─/u);
    await press("Go to the end", "\x1b[F");
    await see("Send it to the agent");
    assert.isFalse(has("you saw all of it"), now24());
    type("s\r");
    assert.strictEqual((await got).out.split("\n").length, 65);
    await see(/^ {2}╭─ Commands ─+╮\n {2}│ > ✓ #1 {3}\d\d:\d\d +\d s {3}look +│\n {2}╰─+╯$/mu);
    await sleep(500);
    type("\r");
    await see(/╭─ #1 {2}Agent request ─+ \d\d:\d\d, ok, sent ─╮/u);
  });

  it("the colors of a script never make a command look like a comment or a text", async () => {
    await again("1", { columns: 118, height: 40 });
    const styles = async (command: string, what: string) => {
      const got = away("--why", "x", command);
      await see("Run it, and then I look");
      const y = rows().findIndex((row) => row.includes(what));
      const cell = terminal.buffer.active.getLine(terminal.buffer.active.viewportY + y)!.getCell(rows()[y]!.indexOf(what))!;
      await sleep(500);
      type("n\r");
      await got;
      return cell.isDim() ? "comment" : cell.getFgColor() === 2 ? "text" : "";
    };
    assert.strictEqual(await styles("id # look", "# look"), "comment");
    assert.strictEqual(await styles("echo 'a # look'", "# look"), "text");
    for (const [command, what] of [
      ["echo \\ # look; id", "# look"],
      ["echo foo\\\n#look; id", "#look"],
      ["echo $(id)#look; id", "#look"],
      ["[[ $a =~ (a #look) ]]; id", "#look"],
      ['echo "a $(id # look\n)"', "id #"],
      ["cat <<E\n$(id) 'look\nE\nid 'b'", "$(id)"],
      ["echo 'a\n# look; id", "# look"],
      ['echo ${a:-"b"} "$(look)"', "look"],
      ["a[b # look]=1; id", "# look"],
      ["((1 # look)); id", "# look"],
      ["echo \\$'a\\'; look # '", "look"],
      ["echo $$'a\\'; look # '", "look"],
    ] as const)
      assert.strictEqual(await styles(command, what), "", command);
  });

  const as = (thread: string, ...args: string[]) => {
    env.T3CODE_THREAD_ID = thread;
    return away(...args);
  };
  /** Runs until the test says so. */
  const hold = (name: string) => `echo begin ${name}; until [ -e ${path.join(home, name)} ]; do sleep 0.05; done; echo ${name}`;
  const release = (name: string) => fs.writeFileSync(path.join(home, name), "");

  it("four commands of two threads run at the same time, and each gets its own output", async () => {
    threads.two = threads.one!;
    await again("3");
    // As long as they can be. The first three only end because the next one runs.
    const fill = `\n#${"x".repeat(15_700)}`;
    const names = ["a", "b", "c", "d"];
    const all = names.map((name, i) => as(i % 2 === 0 ? "one" : "two", "--minutes", "1", "--why", name, `${hold(name)}${fill}`));
    await see(/● runs #1, #2, #3, #4 /u);
    assert.strictEqual(rows().filter((row) => /^[> ] ● #\d .* runs \d:\d\d$/u.test(row)).length, 4, now24());
    // They share it, so a fifth waits for its turn.
    relay = makeService(20_000, 20_000, 500);
    assert.match((await as("one", "--why", "x", "echo five")).said, /The relay is busy with other commands now/u);
    relay = makeService();
    const fifth = as("one", "--why", "x", "echo five");
    for (const name of ["c", "a"]) release(name);
    assert.strictEqual((await fifth).out, "five\n");
    await see(/● runs #\d, #\d /u);
    for (const name of ["b", "d"]) release(name);
    for (const [i, { out, code }] of (await Promise.all(all)).entries())
      assert.deepStrictEqual([out, code], [`begin ${names[i]}\n${names[i]}\n`, 0]);
    await see("waits for the agent");
    // What was answered does not stay in the bucket.
    const key = `relay/${session().id}/out`;
    await until(() => messageOf(key)!.split("\n").length <= 2 * 4 + 1, () => messageOf(key)!);
  });

  it("asks the user one question at a time, while the rest goes on", async () => {
    await again("2");
    const asks = (command: string) => {
      const fits = command.includes("fine") ? "yes" : "no";
      return Effect.succeed(verdict("low", fits, "Something."));
    };
    review = (input) => asks(JSON.parse(input).command);
    assert.match((await away("--why", "the first", "echo one")).said, /--wait 1/u);
    await see("#1 needs you");
    // What they asked for needs nobody.
    assert.strictEqual((await ask("echo fine", [], "the second")).out, "fine\n");
    assert.match((await away("--why", "the third", "echo three")).said, /--wait 3/u);
    const fourth = away("--why", "the fourth", `: fine; ${hold("go")}`);
    await see(/#1 needs you, 1 more +\d:\d\d {2}runs #4 /u);
    assert.isTrue(has(/^Agent {4}the first$/mu) && !has("the third"), now24());
    // To stop now would break off what runs, and Ctrl-C does not guess.
    await sleep(500);
    type("q\r");
    await see("To stop, first finish #4.");
    type("\x03");
    await see("To end #4, first press Esc");
    // Who types on answers only the question that they saw.
    type("n not this\rn\rn\r");
    await see(/#3 needs you {2}\d:\d\d {2}runs #4 /u);
    await see(/^Agent {4}the third$/mu);
    await sleep(1000);
    assert.isTrue(has("#3 needs you") && !log().includes("#3 risk=high fits=no This is not what you asked for. Something. You"), now24());
    assert.match((await away("--wait", "1")).said, /#1, `echo one`: The user refused this.* They say: "not this"/u);
    await press("yes run, then", "yes\r");
    await press("s send it", "s\r");
    assert.strictEqual((await away("--wait=3")).out, "three\n");
    await see(/● runs #4 /u);
    release("go");
    assert.strictEqual((await fourth).out, "begin go\ngo\n");
    for (const wrong of ["--wait=x", "--wait=0"]) assert.match((await away(wrong)).said, /needs the number of a command/u);
    assert.match((await away("--wait", "9")).said, /asked no #9/u);
  });

  it("Ctrl-C ends the command that the user chose, and the others go on", async () => {
    await again("2");
    const [first, second] = [away("--why", "one", hold("a")), sleep(1500).then(() => away("--why", "two", hold("b")))];
    await see("runs #1, #2");
    await sleep(500);
    // The list stays at what they look at while it runs.
    await see(/^> ● #1 /mu);
    type("\x03\x03");
    await press("Exit code", "s\r");
    assert.match((await first).out, /^begin a\n\n\[relay: the user ended it\]/u);
    await see(/runs #2 /u);
    assert.isTrue(has(/^> ● #2 /mu), now24());
    release("b");
    await press("s send it", "s\r");
    assert.strictEqual((await second).out, "begin b\nb\n");
  });

  it("when the window closes, the agent hears what became of each command", async () => {
    relay = makeService(1000);
    await again("2");
    await away("--why", "x", hold("never"));
    await see("runs #1");
    review = () => Effect.succeed(verdict("low", "no", "Something else."));
    await away("--why", "x", "echo not yet");
    await see("#2 needs you");
    await sleep(500);
    box.kill("SIGKILL");
    await logs(/Session ended\. The terminal is gone/u);
    assert.match((await away("--wait", "1")).said, /may have run, and may still run/u);
    assert.match((await away("--wait", "2")).said, /This command did not run/u);
  });

  it("waits as long as the agent wants, for its own command", async () => {
    relay = makeService(700);
    const first = away("--minutes", "1", "--why", "x", "sleep 2; echo first");
    await sleep(2500);
    await press("y run, then", "y\r");
    await press("s send it", "s\r");
    // Without a word about the wait.
    const { out, said, code } = await first;
    assert.deepStrictEqual([out, code], ["first\n", 0]);
    assert.strictEqual(said, "away: This is #1. The user may have to look at it.\n");
    for (const wrong of ["0", "61", "x", "1.5"]) assert.match((await away("--minutes", wrong, "--wait")).said, /whole number from 1 to 60/u);
    assert.strictEqual((await away("--minutes=1", "--wait")).out, "first\n");
  });

  it("stops when someone else writes in the bucket, and never runs a message twice", async () => {
    await ask("echo one", RUN);
    const old = messageOf(messageIn())!;
    assert.isFalse(old.includes("echo"));
    await sleep(2500);
    assert.isTrue(has("waits for the agent") && !has("#2"));
    // The same message with the next number.
    objects.set(messageIn(), old.replace(/^1 /u, "2 "));
    await see("not from your workspace");
    assert.strictEqual(log().split("| echo one").length, 2);
  });

  it("notices an answer that was changed", async () => {
    const got = away("--why", "x", "echo hi");
    await see("y run, then");
    await sleep(500);
    const key = `relay/${session().id}/out`;
    objects.set(key, messageOf(key)!.replace(/^1 .{8}/u, "1 00000000"));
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
    await see("The storage does not answer (503)");
    assert.match((await away("--why", "x", "echo third")).said, /The storage cannot be reached now, so this was not sent/u);
    relay = makeService();
    // It comes back while the agent waits, and first breaks off halfway.
    const waited = away("--wait");
    await sleep(500);
    cut = true;
    down = false;
    await see("The storage does not answer (000)");
    cut = false;
    await see("echo second");
    assert.isFalse(has("does not answer"));
    await press("y run, then", "y\r");
    await see("Exit code");
    // It goes down again just before the answer.
    down = true;
    await press("s send it", "s\r");
    await see("The storage does not answer (503). Trying again.");
    down = false;
    assert.strictEqual((await waited).out, "second\n");
  });

  it("what comes late does not end up in a newer session", async () => {
    let [asked, checked] = [false, () => {}];
    review = () => Effect.promise(() => new Promise<void>((resolve) => ([asked, checked] = [true, resolve]))).pipe(Effect.as(LOW));
    const late = away("--why", "x", "echo late");
    await until(() => asked, () => "it was not checked");
    await again();
    checked();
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
    const late = await ask("printf 'no new line'", [["y run, then", "y\r"]]);
    assert.match(late.said, /No answer yet/u);
    await press("s send it", "s\r");
    await press("waits for the agent", "q\r");
    await see("Stopped.");
    const { code, out } = await away("--wait");
    assert.deepStrictEqual([code, out], [0, "no new line"]);
    assert.match((await away("--why", "x", "echo no")).said, /The session is over, so this was not sent/u);
    // Also before the first command.
    await again();
    type("q\r");
    await see("Stopped.");
    assert.match((await away("--why", "x", "echo no")).said, /stopped the session, so this was not sent/u);
  });

  it("ends from both sides", async () => {
    const got = away("--why", "x", "echo no");
    await press("y run, then", "q\r");
    assert.match((await got).said, /stopped the session, and this command did not run there\. If they had relay open twice, ask them/u);
    assert.isTrue(isClosed());
    // What an earlier test closed can still say goodbye.
    assert.isFalse([...objects.keys()].some((key) => key.includes(session().id)));
    assert.match((await away("--why", "x", "echo no")).said, /The session is over/u);
    await again();
    await ask("echo yes", RUN);
    await start("something else");
    await see("The session was ended at home");
    // Also before the first command.
    await again();
    await start("something else");
    await see("The session was ended at home");
    // What runs is not broken off.
    await again("3");
    const done = path.join(home, "done");
    void away("--why", "x", `${hold("go")}; touch ${done}`);
    await see("runs #1");
    await start("something else");
    await see("This stops once #1 ended.");
    release("go");
    await see("The session was ended at home. The log is");
    assert.isTrue(fs.existsSync(done));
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
    assert.strictEqual((await third).out, "hi\n");
  });

  it("the agent does not ask the user to allow what already runs", async () => {
    relay = makeService(30_000, 3000);
    const got = away("--why", "x", "sleep 8; echo done");
    await press("y run, then", "s\r");
    const { code, out, said } = await got;
    assert.deepStrictEqual([code, out], [0, "done\n"], said);
  });

  it("only q ends the session while it waits, and the agent hears it when the window closes", async () => {
    type("\x03");
    await see("type q and press Enter");
    assert.strictEqual((await ask("echo still here", RUN)).out, "still here\n");
    await sleep(500);
    box.kill("SIGKILL");
    await logs(/Session ended\. The terminal is gone/u);
    assert.match((await away("--why", "x", "echo no")).said, /stopped the session, so this was not sent/u);
    // Also while the output is there, and while a command runs.
    for (const [command, wanted, heard] of [
      ["echo out", "Exit code", /ran with exit code 0, but the user keeps the output/u],
      ["echo begin; sleep 50", "runs #1", /may have run, and may still run/u],
    ] as const) {
      await again();
      const got = away("--why", "x", command);
      await press("y run, then", "y\r");
      await see(wanted);
      await sleep(500);
      box.kill("SIGKILL");
      const { said } = await got;
      assert.match(said, heard, said);
      assert.match((await away("--why", "x", "echo no")).said, /session is over|stopped the session/u);
    }
  });

  it("marks what looks like a secret, hides lines, and asks nothing if there is no output", async () => {
    const command = "printf 'host=a\\nPassWord=hunter22\\nport=1\\ncurl https://hooks.example.com/T04/9f3c1e77ab\\n'";
    const got = away("--why", "x", command);
    await press("y run, then", "y\r");
    await see(/^-- output, 4 lines, 2 with a ! can hold a secret -+\n {4}1 \| host=a\n>! {2}2 \| PassWord=hunter22\n {4}3 \| port=1\n ! {2}4 \| curl/mu);
    assert.deepStrictEqual(colors("!  2 |"), [YELLOW]);
    await sleep(500);
    for (const n of [4, 2]) {
      type("\t");
      await see(new RegExp(`^>! {2}${n} \\|`, "mu"));
    }
    type("h\r");
    await see("2 | [relay: the user hid this line]");
    // And shows it again.
    type("h\r");
    await see("2 | PassWord=hunter22");
    type("h password\r");
    await see("Lines hidden: 1.");
    type("h port\r");
    await see("3 | [relay: the user hid this line]");
    type("u\r");
    await see(/ {2}3 \| port=1/u);
    type("h nothing like it\r");
    await see("Lines hidden: 0.");
    type("s\r");
    assert.strictEqual((await got).out, "host=a\n[relay: the user hid this line]\nport=1\ncurl https://hooks.example.com/T04/9f3c1e77ab\n");
    await see(/✓ #1 .* x +1 hidden {2}! 1 line$/mu);
    assert.isFalse(log().includes("password"));
    const silent = await ask("exit 3", [["y run, then", "y\r"]]);
    assert.deepStrictEqual([silent.code, silent.out], [3, ""]);
    await see(/#2 .* exit 3 .* no output/u);
    // With Auto, output with a mark waits for them, and the rest does not.
    await again("2");
    assert.strictEqual((await ask("echo fine", [])).out, "fine\n");
    const waiting = away("--why", "x", "echo token=abcdef123; echo fine");
    await see("This was not sent by itself, because the 1 line with a ! can hold a secret.");
    await sleep(500);
    type("h\r");
    await see("1 | [relay: the user hid this line]");
    type("s\r");
    assert.strictEqual((await waiting).out, "[relay: the user hid this line]\nfine\n");
    // With Full access it does not wait, and the list has the mark. Tab finds the line in there.
    await again("3");
    await ask("seq 60; echo token=abcdef123; seq 60", []);
    await see(/✓ #1 .* ! 1 line$/mu);
    await sleep(500);
    type("\r");
    await see("#1, ");
    assert.isFalse(has(/61 \| token/u));
    type("\t");
    await see(/^ ! {1}61 \| token=abcdef123$/mu);
    // The next page is the one after what a search found, and after the end.
    type("/| 30\r");
    await see(/^ {3}91 \| 30$/mu);
    const last = () => Number(rows().findLast((row) => /^ +\d+ \| /u.test(row))!.split("|")[0]);
    const until = last();
    type(" ");
    await see(new RegExp(`^ +${until + 1} \\| `, "mu"));
    type("\x1b[F");
    await see(/^ {2}121 \| 60$/mu);
    type("\x1b[5~");
    await see(/^ {3}90 \| 29$/mu);
    type(" ");
    await see(/^ {2}121 \| 60$/mu);
  });

  it("marks all lines of a private key, and hides several lines at once", async () => {
    // The lines with a ! that are on the screen now.
    const marked = () => rows().flatMap((row) => /^[> ]! +(\d+) \| /u.exec(row)?.[1] ?? []).map(Number);
    const edge = (what: string) => `-----${what} OPENSSH PRIVATE KEY-----`;
    const print = (lines: ReadonlyArray<string>) => `printf '%s\\n' ${lines.map((one) => `'${one}'`).join(" ")}`;
    await again("2", { columns: 100, height: 30 });
    const lines = ["one", `5:${edge("BEGIN")}`, "6-first", "7-second", `8:${edge("END")}`, "six", `{"key": "${edge("BEGIN")}\\nthird\\n${edge("END")}"}`, "eight"];
    const got = away("--why", "x", print(lines));
    await see("because the 5 lines with a ! can hold a secret.");
    await see("8 | eight");
    assert.deepStrictEqual(marked(), [2, 3, 4, 5, 7], now24());
    const hidden = () => rows().flatMap((row) => /^[> ] +(\d+) \| \[relay: the user hid/u.exec(row)?.[1] ?? []).map(Number);
    await sleep(500);
    for (const [typed, count, after] of [["h !", 5, [2, 3, 4, 5, 7]], ["h 2-3", 2, [2, 3]], ["h 7-99", 2, [7, 8]], ["h 6", 1, [3]], ["h 5-", 0, []]] as const) {
      type(`${typed}\r`);
      await see(`Lines hidden: ${count}.`);
      assert.deepStrictEqual(hidden(), [...after], `${typed}\n${now24()}`);
      type("u\r");
      await until(() => hidden().length === 0 && !has("Lines hidden"), now24);
    }
    type("h !\r");
    await see("Lines hidden: 5.");
    type("s\r");
    const HID = "[relay: the user hid this line]";
    assert.strictEqual((await got).out, `one\n${`${HID}\n`.repeat(4)}six\n${HID}\neight\n`);

    // Only the end of a key is there, or only its start.
    for (const [part, expected] of [[["first", "second", edge("END"), "four"], [1, 2, 3]], [["one", edge("BEGIN"), "first", "second"], [2, 3, 4]]] as const) {
      const some = away("--why", "x", print(part));
      await see("because the 3 lines with a ! can hold a secret.");
      await see(`4 | ${part[3]}`);
      assert.deepStrictEqual(marked(), [...expected], now24());
      await sleep(500);
      type("x\r");
      await some;
    }
    // Its start was left out, so what came before that is not marked.
    const long = away("--why", "x", `echo one; seq 20000; ${print(["first", edge("END"), "the end"])}`);
    await press("Exit code 0", "\x1b[F");
    await see("| the end");
    await sleep(500);
    type("h !\r");
    await see(/Lines hidden: \d+\./u);
    type("s\r");
    assert.match((await long).out, new RegExp(`^one\n(\\d+\n)+\\[relay: \\d+ bytes were left out here\\]\n(${HID.replace(/[[\]]/gu, "\\$&")}\n)+the end\n$`, "u"));
  });

  it("the user can look back at what was there, also while a question waits", async () => {
    await again("2", { columns: 100, height: 30 });
    for (const one of ["one", "two", "three"]) await ask(`echo the ${one}; seq 40`, [], `count ${one}`);
    review = () => Effect.succeed(verdict("low", "no", "Another thing."));
    assert.match((await away("--why", "why not", "echo more")).said, /needs their approval/u);
    const got = away("--wait");
    await see("#4 needs you");
    await sleep(500);
    type("\x1b");
    await see(/^ {2}✓ #1 .* count one *\n {2}✓ #2 .* count two *\n {2}✓ #3 .* count three *\n> \? #4 .* why not +needs you$/mu);
    // A letter does nothing here.
    type("yes\r");
    await see("#4, ");
    type("\x1b");
    await sleep(400);
    type("/THE TWO\r");
    await see(/^> ✓ #2 /mu);
    type("\r");
    await see("#2, ");
    type("\x1b[C");
    await see("1 echo the three; seq 40");
    type("/| 40\r");
    await see(/^ {3}41 \| 40$/mu);
    assert.isTrue(has("#4 needs you"));
    type("\x1b");
    await see("esc to the question");
    type("\x1b");
    await press("yes run, then", "n no\r");
    assert.match((await got).said, /They say: "no"/u);
    type("?");
    await see("At a question, type this");
    type("\x1b");
    await see("waits for the agent");
  });

  it("a page further in the list skips no command", async () => {
    await again("2", { columns: 80, height: 24 });
    for (let n = 1; n <= 14; n++) await ask("true", [], `count ${n}.`);
    await sleep(500);
    const shown = () => rows().flatMap((row) => /^[> ] ✓ #(\d+) .* count/u.exec(row)?.[1] ?? []).map(Number);
    for (const [first, page, last] of [["\x1b[H", "\x1b[6~", 14], ["\x1b[F", "\x1b[5~", 1]] as const) {
      type(first);
      await sleep(300);
      const all = new Set(shown());
      while (!all.has(last)) {
        const before = shown();
        type(page);
        await sleep(300);
        const now = shown();
        assert.isTrue(now.some((n) => before.includes(n) || before.includes(n - 1) || before.includes(n + 1)), `${before} and then ${now}`);
        assert.notDeepEqual(now, before);
        for (const n of now) all.add(n);
      }
      assert.strictEqual(all.size, 14);
    }
  });

  it("sends little to the terminal, and draws it again when its size changes", async () => {
    await again("2", { columns: 100, height: 30 });
    await ask("seq 400", []);
    await sleep(500);
    type("\r");
    await see("#1, ");
    let from = raw.length;
    await sleep(5000);
    assert.isBelow(raw.length - from, 1000);
    from = raw.length;
    for (let i = 0; i < 10; i += 1) (type("\x1b[B"), await sleep(50));
    await sleep(500);
    assert.isBelow(raw.length - from, 3000);
    // Some terminals, such as that of tmux, then erase the last sign of a full row.
    assert.isFalse(/-{40,}\x1b\[0m\x1b\[K/u.test(raw) || /until \d\d:\d\d\x1b\[0m\x1b\[K/u.test(raw));
    const before = now24();
    type("\x0c");
    await sleep(500);
    assert.strictEqual(now24().replace(/\d:\d\d /u, ""), before.replace(/\d:\d\d /u, ""));
    terminal.resize(60, 20);
    execFileSync("stty", ["-F", ttyOf(), "rows", "20", "cols", "60"]);
    await see(/^\S+ {2}● waits for the agent [^\n]{0,40}until \d\d:\d\d$/mu);
    assert.isTrue(has("? all keys"));
  });
});
