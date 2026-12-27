import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, assert, beforeEach, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeAsks } from "../src/asks.ts";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "asks-"));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));
let count = 0;
let root: string;
let asks: ReturnType<typeof makeAsks>;
const ID = "0f0f0f0f-0000-4000-8000-00000000000";
const inside = (file: string) => path.join(asks.folders("demo").in, file);
const put = (n: number, what: unknown) =>
  fs.writeFileSync(inside(`${ID}${n}.json`), typeof what === "string" ? what : JSON.stringify(what));
const take = () => Effect.runSync(asks.take("demo", Date.now()));
beforeEach(async () => {
  root = path.join(base, String((count += 1)));
  asks = makeAsks(root);
  await Effect.runPromise(asks.prepare("demo"));
});

it("takes a question once, and only a fresh one", () => {
  // `away` of 0.6.0, in a workspace that was not restarted yet, also names a project.
  put(1, { at: Date.now(), ask: "rent", size: "small", hours: 1, project: "/p" });
  put(2, { at: Date.now() - 61_000, ask: "status" });
  assert.deepStrictEqual(take().map(({ id, ask }) => [id, ask?.ask, ask?.size]), [[`${ID}1`, "rent", "small"]]);
  assert.deepStrictEqual(take(), []);
  assert.deepStrictEqual(fs.readdirSync(asks.folders("demo").in), []);
  // Without the folders, such as before a restart of the workspace.
  assert.deepStrictEqual(Effect.runSync(asks.take("other", Date.now())), []);
});

it("takes the question for a free machine", () => {
  put(1, { at: Date.now(), ask: "borrow", above: 4 });
  assert.deepStrictEqual(take().map(({ ask }) => [ask?.ask, ask?.above]), [["borrow", 4]]);
  put(2, { at: Date.now(), ask: "borrow", above: "4" });
  assert.deepStrictEqual(take().map(({ ask }) => ask), [null]);
});

it("takes a command for the owner only if they can see exactly what it is", () => {
  const good = { at: Date.now(), ask: "relay", why: "it\u2019s\nfull", command: "df -h" };
  put(1, good);
  put(2, { at: Date.now(), ask: "relay" });
  assert.deepStrictEqual(
    take().map(({ ask }) => [ask?.why, ask?.command]).sort(),
    [[undefined, undefined], ["it\u2019s\nfull", "df -h"]].sort(),
  );
  // The largest one that is allowed, in the largest form.
  put(1, { ...good, command: `a\n${"\"".repeat(15_998)}`, why: "\u2019".repeat(500), thread: `thread:delegated-task:command%3Amcp%3A${"%25E2".repeat(990)}`, step: "0123456789abcdef/12" });
  assert.strictEqual(take()[0]!.ask!.command!.length, 16_000);
  for (const change of [
    { command: "" }, { command: " " }, { command: " \n" }, { command: "a\tb" }, { command: "echo \u202e" }, { command: "\u001b[2K" },
    { command: "x".repeat(16_001) }, { thread: "a b" }, { thread: "" }, { thread: "a\u001b[2K" }, { thread: "x".repeat(5001) }, { step: "x/1" }, { command: 1 }, { why: "" }, { why: " \n" }, { why: "x".repeat(501) },
  ]) {
    put(1, { ...good, ...change });
    assert.deepStrictEqual(take(), [{ id: `${ID}1`, ask: null }], JSON.stringify(change));
  }
});

it("takes the ID of any thread, also of one that an agent delegated", () => {
  for (const thread of ["mcp:00000000-0000", "thread:delegated-task:command%3Amcp%3Abbc7b6dc-a866-4593-b968-fe0651af7b04%3Adelegate-task%3Aroamspace-63-pr2-build-1", "thread:delegated-task:a!b~c*d'e(f)"]) {
    put(1, { at: Date.now(), ask: "rent", size: "small", thread });
    assert.strictEqual(take()[0]!.ask?.thread, thread);
  }
});

it("takes only a few at a time", () => {
  for (let i = 0; i < 8; i += 1) put(i, { at: Date.now(), ask: "status" });
  assert.deepStrictEqual([take().length, take().length, take().length], [5, 3, 0]);
});

it("refuses questions that make no sense", () => {
  const good = { at: Date.now(), ask: "rent", size: "small", hours: 1 };
  const bad = [
    { hours: 0 }, { hours: -1 }, { hours: 1.5 }, { hours: 1e9 }, { hours: "1" }, { hours: null },
    { size: "" }, { size: "a b" }, { size: "x".repeat(41) }, { size: "../../x" },
    { ask: "delete" }, { at: "now" },
  ];
  for (const change of bad) {
    put(1, { ...good, ...change });
    assert.deepStrictEqual(take(), [{ id: `${ID}1`, ask: null }], JSON.stringify(change));
  }
  for (const text of ["", "null", "[]", "{"]) {
    put(1, text);
    assert.deepStrictEqual(take(), [{ id: `${ID}1`, ask: null }], text);
  }
  for (const text of [`{"at":1e999,"ask":"status"}`, `"${"x".repeat(5000)}"`]) {
    put(1, text);
    assert.isTrue(take().every(({ ask }) => ask === null), text.slice(0, 20));
  }
});

it("is not fooled by what else can be in the folder", () => {
  const secret = path.join(root, "secret");
  const good = JSON.stringify({ at: Date.now(), ask: "status" });
  fs.writeFileSync(secret, good);
  fs.symlinkSync(secret, inside(`${ID}1.json`));
  // Reading a pipe would wait forever.
  execFileSync("mkfifo", [inside(`${ID}2.json`)]);
  fs.mkdirSync(inside(`${ID}3.json`));
  fs.mkdirSync(inside("folder"));
  fs.writeFileSync(inside("folder/kept"), "");
  fs.symlinkSync(root, inside("link-to-folder"));
  fs.writeFileSync(inside("not-an-id.json"), good);
  fs.writeFileSync(inside("used"), "");
  // A few at a time.
  for (let i = 0; i < 5; i += 1) assert.deepStrictEqual(take(), []);
  // `away` shows with this one that a command runs.
  assert.isTrue(fs.existsSync(inside("used")));
  assert.strictEqual(fs.readFileSync(secret, "utf8"), good);
  assert.isTrue(fs.existsSync(path.join(root, "demo")));
  put(4, good);
  assert.strictEqual(take().length, 1);
});

it("starts a workspace without what an earlier one left in the folder", async () => {
  // `away` writes to this file, so a link would let it change something else each time.
  const other = path.join(root, "other");
  fs.writeFileSync(other, "other");
  fs.symlinkSync(other, inside("used"));
  fs.mkdirSync(inside("folder"));
  await Effect.runPromise(asks.prepare("demo"));
  assert.deepStrictEqual(fs.readdirSync(asks.folders("demo").in), []);
  assert.strictEqual(fs.readFileSync(other, "utf8"), "other");
});

it("answers in a file that is complete, and tidies up old ones", () => {
  const { out } = asks.folders("demo");
  const old = path.join(out, "old.json");
  fs.writeFileSync(old, "");
  fs.utimesSync(old, 1, 1);
  Effect.runSync(asks.answer("demo", `${ID}1`, { state: "done" }));
  assert.deepStrictEqual(fs.readdirSync(out), [`${ID}1.json`]);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(out, `${ID}1.json`), "utf8")), { state: "done" });
  // The connection to a rented machine is in the same folder, for hours.
  const door = path.join(out, "door");
  fs.mkdirSync(door);
  fs.writeFileSync(path.join(door, "ssh_config"), "");
  for (const file of [door, path.join(door, "ssh_config")]) fs.utimesSync(file, 1, 1);
  Effect.runSync(asks.answer("demo", `${ID}2`, { state: "done" }));
  assert.deepStrictEqual(fs.readdirSync(out).sort(), [`${ID}1.json`, `${ID}2.json`, "door"]);
  assert.isTrue(fs.existsSync(path.join(door, "ssh_config")));
  // Nobody is there anymore.
  Effect.runSync(asks.answer("gone", `${ID}1`, { state: "done" }));
});

it("does not know what an older `away` asked", () => {
  put(1, { at: Date.now(), ask: "install", packages: ["g++"] });
  assert.deepStrictEqual(take().map(({ ask }) => ask), [null]);
});

it("keeps the version of roamspace when it clears old answers", () => {
  Effect.runSync(asks.tell("demo", "version", "0.17.0"));
  const file = (name: string) => path.join(asks.folders("demo").out, name);
  fs.writeFileSync(file("old.json"), "{}");
  const long = new Date(Date.now() - 24 * 60 * 60_000);
  for (const name of ["version", "old.json"]) fs.utimesSync(file(name), long, long);
  Effect.runSync(asks.answer("demo", `${ID}1`, { state: "done" }));
  assert.deepStrictEqual(fs.readdirSync(asks.folders("demo").out).sort(), [`${ID}1.json`, "version"]);
  assert.strictEqual(fs.readFileSync(file("version"), "utf8"), "0.17.0\n");
});
