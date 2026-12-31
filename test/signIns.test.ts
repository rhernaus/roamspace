/** An agent signs in with a saved login: what the service asks the browser, and what the agent hears. The browser is a stand-in here. */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, beforeEach, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeApprovals } from "../src/approvals.ts";
import { type Answer, type Ask, makeAsks } from "../src/asks.ts";
import { type Login, makeSecrets } from "../src/secrets.ts";
import { answerSignIn } from "../src/signIns.ts";
import type { Said } from "../src/t3.ts";

const LOGIN: Login = { ...{ kind: "login", name: "shop", sites: ["shop.example"], user: "robin", password: "p@ß w0rd", code: "GEZDGNBVGY3TQOJQ", ask: false }, for: [{ name: "demo", workspace: "w-demo" }] };
const FORM = { origin: "https://shop.example", document: "D1", has: ["user", "password"] };

const make = () => {
  const files = new Map<string, { text: string; version: number }>();
  const secrets = makeSecrets(
    {
      readShared: (key) => Effect.sync(() => files.has(key) ? { text: files.get(key)!.text, etag: String(files.get(key)!.version) } : undefined),
      writeShared: (key, text) => Effect.sync(() => (files.set(key, { text, version: (files.get(key)?.version ?? 0) + 1 }), true)),
    },
    "key",
  );
  const browser = { page: FORM as object, asked: [] as any[], fill: { filled: ["user", "password"], sent: true } as object };
  const chat: Said[] = [];
  const ports = {
    ...{ secrets: Effect.succeed(secrets), workspace: (name: string) => Effect.succeed(`w-${name}`), approvals: makeApprovals(), approved: new Map(), chat: () => Effect.succeed(chat) },
    fill: (_name: string, _screen: number, question: string) => Effect.sync(() => {
      const asked = JSON.parse(question);
      browser.asked.push(asked);
      return JSON.stringify(asked.op === "look" ? browser.page : browser.fill);
    }),
  };
  const ask = (question: Partial<Ask> & Pick<Ask, "ask">, name = "demo") =>
    Effect.gen(function* () {
      let said: Answer | undefined;
      yield* answerSignIn(ports, name, { at: 0, ...question }, (answer) => Effect.sync(() => void (said = answer)));
      // Nothing that an agent hears has a password in it.
      for (const word of [LOGIN.password, LOGIN.code!]) assert.notInclude(JSON.stringify(said), word);
      return said!;
    });
  return { ask, browser, chat, secrets };
};

it.live("fills in the login of the site in front, and a code on the next page", () =>
  Effect.gen(function* () {
    const { ask, browser, secrets } = make();
    yield* secrets.add(LOGIN);
    const first = yield* ask({ ask: "sign-in", screen: 3 });
    assert.strictEqual(first.state, "done");
    assert.include(first.text, "Filled in the user name and the password of shop on https://shop.example, and sent it.");
    assert.deepStrictEqual(browser.asked, [{ op: "look" }, { op: "fill", origin: "https://shop.example", document: "D1", values: { user: "robin", password: "p@ß w0rd" } }]);
    Object.assign(browser, { page: { ...FORM, has: ["code"] }, fill: { filled: ["code"], sent: false } });
    const second = yield* ask({ ask: "sign-in", screen: 3 });
    assert.include(second.text, "Filled in the code of shop on https://shop.example. Press the button to sign in yourself.");
    assert.match(browser.asked.at(-1).values.code, /^\d{6}$/u);
    assert.deepStrictEqual(Object.keys(browser.asked.at(-1).values), ["code"]);
  }),
);

it.live("gives nothing to another site or another workspace", () =>
  Effect.gen(function* () {
    const { ask, browser, secrets } = make();
    yield* secrets.add(LOGIN);
    const nothing = Effect.sync(() => assert.isTrue(browser.asked.every(({ op }) => op === "look")));
    browser.page = { ...FORM, origin: "https://shop.example.evil.example" };
    const other = yield* ask({ ask: "sign-in", screen: 3, secret: "shop" });
    assert.include(other.text, "The user saved no login for https://shop.example.evil.example, which is in front on your screen. There are these:\nshop  shop.example\n");
    browser.page = FORM;
    assert.include((yield* ask({ ask: "sign-in", screen: 3 }, "site")).text, "The user saved no login for https://shop.example");
    assert.include((yield* ask({ ask: "sign-in" })).text, "This shell has no screen.");
    browser.page = { ...FORM, has: [] };
    assert.include((yield* ask({ ask: "sign-in", screen: 3 })).text, "shows no fields to sign in");
    browser.page = { error: "There is no website in front." };
    assert.deepStrictEqual(yield* ask({ ask: "sign-in", screen: 3 }), { state: "refused", text: "There is no website in front." });
    yield* nothing;
    browser.page = FORM;
    yield* secrets.add({ ...LOGIN, name: "shop-work", user: "work" });
    assert.include((yield* ask({ ask: "sign-in", screen: 3 })).text, "Choose one: workspace-sign-in <name>\nshop  shop.example\nshop-work  shop.example");
    yield* nothing;
    yield* ask({ ask: "sign-in", screen: 3, secret: "shop-work" });
    assert.strictEqual(browser.asked.at(-1).values.user, "work");
  }),
);

it.live("waits for the user's yes if they want that, also for the page after it", () =>
  Effect.gen(function* () {
    const { ask, browser, chat, secrets } = make();
    yield* secrets.add({ ...LOGIN, ask: true });
    const sign = (thread?: string) => ask({ ask: "sign-in", screen: 3, ...(thread === undefined ? {} : { thread }) });
    assert.include((yield* sign()).text, "only works in a thread of T3 Code");
    const label = /^ {2}(Approve a sign-in to shop\.example with shop \([A-Z0-9]{4}\))$/mu.exec((yield* sign("t1")).text!)![1]!;
    chat.push({ at: Date.now() + 1000, from: "agent", text: label, answers: [label] });
    assert.strictEqual((yield* sign("t1")).state, "refused");
    chat.push({ at: Date.now() + 1000, from: "user", text: label, answers: [label] });
    assert.strictEqual((yield* sign("t2")).state, "refused");
    assert.isTrue(browser.asked.every(({ op }) => op === "look"));
    assert.strictEqual((yield* sign("t1")).state, "done");
    browser.page = { ...FORM, has: ["code"] };
    assert.strictEqual((yield* sign("t1")).state, "done");
  }),
);

it.live("saves and changes what the user typed on a card, for this workspace only", () =>
  Effect.gen(function* () {
    const { ask, secrets } = make();
    const login = { user: " robin ", password: LOGIN.password, code: "gezd gnbv gy3t qojq" };
    assert.include((yield* ask({ ask: "secret-list" })).text, "The user saved no logins for this workspace.");
    assert.include((yield* ask({ ask: "secret-add", secret: "shop", site: "https://shop.example/login", login: { ...login, code: "123456" } })).text, "Nothing is saved, because codes cannot be made");
    assert.strictEqual((yield* ask({ ask: "secret-add", secret: "shop", site: "https://shop.example/login", login })).text, "Saved. Agents in this workspace can sign in to shop.example now, with: workspace-sign-in");
    assert.deepStrictEqual(yield* secrets.list, [LOGIN]);
    assert.include((yield* ask({ ask: "secret-add", secret: "shop", site: "evil.example", login })).text, "There is a secret shop already.");
    assert.include((yield* ask({ ask: "secret-change", secret: "shop", login: { password: "x" } }, "site")).text, "This workspace has no login shop.");
    assert.strictEqual((yield* ask({ ask: "secret-change", secret: "shop", login: { password: "new" } })).text, "shop is changed.");
    assert.deepStrictEqual(yield* secrets.list, [{ ...LOGIN, password: "new" }]);
    assert.strictEqual((yield* ask({ ask: "secret-list" })).text, "shop  shop.example");
  }),
);

let root = "";
beforeEach(() => void (root = fs.mkdtempSync(path.join(os.tmpdir(), "signins-"))));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it.live("the command in a workspace hands over the card's files, and deletes them once the login is saved", () =>
  Effect.gen(function* () {
    const { ask, browser, secrets } = make();
    const asks = makeAsks(root);
    yield* asks.prepare("demo");
    const { in: into, out } = asks.folders("demo");
    fs.mkdirSync(path.join(root, "asks"));
    fs.symlinkSync(into, path.join(root, "asks/in"));
    fs.symlinkSync(out, path.join(root, "asks/out"));
    fs.symlinkSync(path.resolve("image/saves.mjs"), path.join(root, "workspace-sign-in"));
    const run = Effect.fnUntraced(function* (...args: string[]) {
      const child = spawn(process.execPath, ["--preserve-symlinks-main", path.join(root, "workspace-sign-in"), ...args], { env: { ...process.env, AWAY_ASKS: path.join(root, "asks"), DISPLAY: ":103", T3CODE_THREAD_ID: "t1" } });
      let [said, code] = ["", undefined as number | null | undefined];
      for (const one of [child.stdout, child.stderr]) one.on("data", (data) => void (said += data));
      child.on("close", (status) => void (code = status));
      while (code === undefined) {
        for (const { id, ask: question } of yield* asks.take("demo", Date.now())) yield* asks.answer("demo", id, yield* ask(question!));
        yield* Effect.sleep("20 millis");
      }
      return `${code} ${said.trim()}`;
    });
    const card = (name: string, text: string) => (fs.writeFileSync(path.join(root, name), text), path.join(root, name));
    const files = { user: card("user", "robin"), password: card("password", LOGIN.password), code: card("code", "123456") };
    const add = ["--save", "shop", "--site", "shop.example", "--user", files.user, "--password", files.password, "--code", files.code];
    assert.match(yield* run(...add), /^75 Nothing is saved, because codes cannot be made/u);
    assert.isTrue(fs.existsSync(files.password));
    card("code", `${LOGIN.code}\n`);
    assert.strictEqual(yield* run(...add), "0 Saved. Agents in this workspace can sign in to shop.example now, with: workspace-sign-in");
    assert.deepStrictEqual(Object.values(files).filter((file) => fs.existsSync(file)), []);
    assert.deepStrictEqual(yield* secrets.list, [LOGIN]);
    assert.match(yield* run(), /^0 Filled in the user name and the password of shop/u);
    assert.lengthOf(browser.asked, 2);
    assert.match(yield* run("--save", "shop"), /^64 Usage: workspace-sign-in/u);
    assert.match(yield* run("--help"), /^0 Usage: workspace-sign-in/u);
  }),
);
