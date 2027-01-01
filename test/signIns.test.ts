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

const LOGIN: Login & { readonly password: string } = { ...{ kind: "login", name: "shop", sites: ["shop.example"], user: "robin", password: "p@ß w0rd", code: "GEZDGNBVGY3TQOJQ", ask: false }, for: [{ name: "demo", workspace: "w-demo" }] };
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
    ...{ secrets: Effect.succeed(secrets), workspace: (name: string) => Effect.succeed(`w-${name}`), approvals: makeApprovals(), approved: new Map(), making: new Map(), chosen: new Map(), chat: () => Effect.succeed(chat) },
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
      for (const word of [LOGIN.password, LOGIN.code!, ...((yield* secrets.list) as Login[]).flatMap(({ passkey }) => passkey?.key ?? [])]) assert.notInclude(JSON.stringify(said), word);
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

it.live("asks the user before an agent changes what agents in another workspace use", () =>
  Effect.gen(function* () {
    const { ask, chat, secrets } = make();
    const whose = [...LOGIN.for, { name: "site", workspace: "w-site" }];
    yield* secrets.add({ ...LOGIN, for: whose });
    yield* secrets.add({ kind: "value", name: "cloud", env: "TOKEN", value: "the old value", file: false, for: whose });
    const now = Effect.map(secrets.list, (all) => all.map((one) => (one.kind === "login" ? one.password : one.value)));
    for (const change of [{ secret: "shop", login: { password: "another" } }, { secret: "cloud", value: "another" }]) {
      const go = (thread?: string) => ask({ ask: "secret-change", ...change, ...(thread === undefined ? {} : { thread }) });
      const before = yield* now;
      assert.include((yield* go()).text, `${change.secret} is also for site. So the user has to approve a change`);
      const label = /^ {2}(Approve a change of \S+, also for site \([A-Z0-9]{4}\))$/mu.exec((yield* go("t1")).text!)![1]!;
      assert.strictEqual((yield* go("t1")).state, "refused");
      assert.deepStrictEqual(yield* now, before);
      chat.push({ at: Date.now() + 1000, from: "user", text: label, answers: [label] });
      assert.strictEqual((yield* go("t1")).text, `${change.secret} is changed.`);
      assert.include(yield* now, "another");
      // Once.
      assert.strictEqual((yield* go("t1")).state, "refused");
    }
  }),
);

it.live("saves and changes what the user typed on a card, for this workspace only", () =>
  Effect.gen(function* () {
    const { ask, secrets } = make();
    const login = { user: " robin ", password: LOGIN.password, code: "gezd gnbv gy3t qojq" };
    assert.include((yield* ask({ ask: "secret-list" })).text, "The user saved nothing for this workspace.");
    assert.include((yield* ask({ ask: "secret-add", secret: "shop", site: "https://shop.example/login", login: { ...login, code: "123456" } })).text, "Nothing is saved, because codes cannot be made");
    assert.strictEqual((yield* ask({ ask: "secret-add", secret: "shop", site: "https://shop.example/login", login })).text, "Saved. Agents in this workspace can sign in to shop.example now, with: workspace-sign-in");
    assert.deepStrictEqual(yield* secrets.list, [LOGIN]);
    assert.include((yield* ask({ ask: "secret-add", secret: "shop", site: "evil.example", login })).text, "There is a secret shop already.");
    assert.include((yield* ask({ ask: "secret-change", secret: "shop", login: { password: "x" } }, "site")).text, "The user saved no shop for this workspace.");
    assert.strictEqual((yield* ask({ ask: "secret-change", secret: "shop", login: { password: "new" } })).text, "shop is changed.");
    assert.deepStrictEqual(yield* secrets.list, [{ ...LOGIN, password: "new" }]);
    assert.strictEqual((yield* ask({ ask: "secret-list" })).text, "shop  shop.example  workspace-sign-in shop");
  }),
);

it.live("signs in with a passkey only for its website, and after the user's yes if they want that", () =>
  Effect.gen(function* () {
    const { ask, browser, chat, secrets } = make();
    const from = { extensions: { remoteDesktopClientOverride: { origin: "https://shop.example", sameOriginWithAncestors: true } } };
    const passkey = (op: "create" | "get", more: object = {}) =>
      ask({ ask: "passkey", passkey: { op, details: JSON.stringify({ challenge: "YWJj", rpId: "shop.example", rp: { id: "shop.example" }, user: { id: "cm9iaW4" }, pubKeyCredParams: [{ alg: -7 }], ...from, ...more }) } });
    yield* secrets.add(LOGIN);
    assert.include((yield* passkey("get")).text, "There is no passkey for this website.");
    assert.include((yield* passkey("create")).text, "The user did not approve a new passkey for this website.");
    const allow = (secret: string) => ask({ ask: "secret-passkey", secret, screen: 3, thread: "t1" });
    const approve = (text: string) => {
      const label = /^ {2}(Approve .*)$/mu.exec(text)![1]!;
      chat.push({ at: Date.now() + 1000, from: "user", text: label, answers: [label] });
    };
    assert.include((yield* allow("other")).text, "There is no login other yet. Name its website too");
    approve((yield* allow("shop")).text!);
    assert.strictEqual((yield* allow("shop")).state, "done");
    // Of another website, although the user approved one for this.
    const other = { extensions: { remoteDesktopClientOverride: { origin: "https://other.example", sameOriginWithAncestors: true } }, rp: { id: "other.example" } };
    assert.include((yield* passkey("create", other)).text, "did not approve");
    assert.isDefined((yield* passkey("create")).passkey);
    assert.include((yield* passkey("create")).text, "did not approve");
    const [login] = (yield* secrets.list) as Login[];
    assert.strictEqual(login!.password, LOGIN.password);
    assert.isDefined((yield* passkey("get")).passkey);

    // Two accounts at one website, of which the user approves the second one each time.
    yield* secrets.add({ ...login!, name: "shop-work", ask: true });
    assert.include((yield* passkey("get")).text, "There is more than one passkey for this website.");
    // The password stays, for a page without a button for it.
    assert.include((yield* ask({ ask: "sign-in", screen: 3, secret: "shop" })).text, "Is there no such button, or does the page want the password first? Run: workspace-sign-in --no-passkey");
    assert.isTrue(browser.asked.every(({ op }) => op === "look"));
    assert.include((yield* ask({ ask: "sign-in", screen: 3, secret: "shop", noPasskey: true })).text, "Filled in the user name and the password of shop");

    const sign = () => ask({ ask: "sign-in", screen: 3, secret: "shop-work", thread: "t1" });
    const waits = (yield* sign()).text!;
    approve(waits);
    assert.include((yield* sign()).text, "shop-work has a passkey");
    assert.isDefined((yield* passkey("get")).passkey);
    yield* secrets.remove("shop");
    assert.isDefined((yield* passkey("get")).passkey);
    // `--ask` also counts for a login that was there.
    yield* secrets.change("shop-work", (one) => ({ ...one, ask: false }) as Login);
    const again = () => ask({ ask: "secret-passkey", secret: "shop-work", screen: 3, thread: "t1", approve: true });
    approve((yield* again()).text!);
    assert.strictEqual((yield* again()).state, "done");
    assert.isTrue(((yield* secrets.list) as Login[])[0]!.ask);
  }),
);

let root = "";
beforeEach(() => void (root = fs.mkdtempSync(path.join(os.tmpdir(), "signins-"))));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** Runs a command of a workspace, with the service of this test behind it. */
const workspace = Effect.fnUntraced(function* (ask: ReturnType<typeof make>["ask"], program: string) {
  const asks = makeAsks(root);
  yield* asks.prepare("demo");
  const { in: into, out } = asks.folders("demo");
  fs.mkdirSync(path.join(root, "asks"));
  fs.symlinkSync(into, path.join(root, "asks/in"));
  fs.symlinkSync(out, path.join(root, "asks/out"));
  fs.symlinkSync(path.resolve("image/saves.mjs"), path.join(root, program));
  return Effect.fnUntraced(function* (...args: string[]) {
    const child = spawn(process.execPath, ["--preserve-symlinks-main", path.join(root, program), ...args], { env: { ...process.env, AWAY_ASKS: path.join(root, "asks"), DISPLAY: ":103", T3CODE_THREAD_ID: "t1" } });
    let [said, code] = ["", undefined as number | null | undefined];
    for (const one of [child.stdout, child.stderr]) one.on("data", (data) => void (said += data));
    child.on("close", (status) => void (code = status));
    while (code === undefined) {
      for (const { id, ask: question } of yield* asks.take("demo", Date.now())) yield* asks.answer("demo", id, yield* ask(question!));
      yield* Effect.sleep("20 millis");
    }
    return `${code} ${said.trim()}`;
  });
});

it.live("the command in a workspace hands over the card's files, and deletes them once the login is saved", () =>
  Effect.gen(function* () {
    const { ask, browser, secrets } = make();
    const run = yield* workspace(ask, "workspace-sign-in");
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

it.live("gives a key to one command, and hides it in what that prints", () =>
  Effect.gen(function* () {
    const { ask, secrets } = make();
    const run = yield* workspace(ask, "workspace-secret");
    const key = "sk_test_51MadeUpKey/+x";
    const json = JSON.stringify({ type: "service_account", client_email: "deploy-bot@my-project-1234.iam.gserviceaccount.com", token_uri: "https://oauth2.googleapis.com/token", private_key: "-----BEGIN MADE UP-----\nQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo\nMDEyMzQ1Njc4OWFiY2RlZmdoaWprbG1ub3A\n-----END MADE UP-----" }, null, 2);
    fs.writeFileSync(path.join(root, "card"), `${key}\n`);
    assert.strictEqual(yield* run("--save", "stripe", "--env", "STRIPE_API_KEY", "--value", path.join(root, "card")), "0 Saved. A command gets it in STRIPE_API_KEY with: workspace-secret stripe -- <command>");
    assert.isFalse(fs.existsSync(path.join(root, "card")));
    yield* secrets.add({ kind: "value", name: "cloud", env: "CLOUD_FILE", value: json, file: true, for: [{ name: "demo", workspace: "w-demo" }] });
    yield* secrets.add({ kind: "value", name: "other", env: "OTHER", value: "of another workspace", file: false, for: [{ name: "site", workspace: "w-site" }] });
    yield* secrets.add(LOGIN);

    // As it is, in base64, over two pieces of the output, and beside other words.
    const shown = yield* run("stripe", "--", "bash", "-c", 'echo "key: $STRIPE_API_KEY."; echo -n "$STRIPE_API_KEY" | base64; echo -n "${STRIPE_API_KEY:0:9}"; sleep 0.3; echo "${STRIPE_API_KEY:9} end"; echo "err $STRIPE_API_KEY" >&2; [ ${#STRIPE_API_KEY} = 22 ] && exit 7');
    assert.strictEqual(shown.replace(/\n?err \[hidden\]/u, ""), "7 key: [hidden].\n[hidden]==\n[hidden] end");
    assert.include(shown, "err [hidden]");
    // Two at once, and one is a file, which is gone afterwards.
    const both = yield* run("stripe,cloud", "--", "bash", "-c", 'stat -c %a "$CLOUD_FILE"; wc -c < "$CLOUD_FILE"; cat "$CLOUD_FILE"; echo; echo "at $CLOUD_FILE"; echo ${#STRIPE_API_KEY}');
    assert.include(both, `0 600\n${json.length}\n`);
    for (const part of ["QUJD", "MDEy"]) assert.notInclude(both, part);
    // It is still JSON, and says which account this is.
    const { private_key: _, ...rest } = JSON.parse(json);
    assert.deepInclude(JSON.parse(both.slice(both.indexOf("{"), both.indexOf("}") + 1)), rest);
    assert.notMatch(yield* run("cloud", "--", "node", "-p", "JSON.parse(require('fs').readFileSync(process.env.CLOUD_FILE)).private_key"), /QUJD|MDEy/u);
    assert.include(both, "\n22");
    assert.isFalse(fs.existsSync(/^at (.*)$/mu.exec(both)![1]!));
    // The answer stays in that folder for some minutes.
    const out = path.join(root, "asks/out");
    for (const file of fs.readdirSync(out)) assert.notMatch(fs.readFileSync(path.join(out, file), "utf8"), /sk_test|QUJD|private_key/u);

    assert.include(yield* run("stripe", "--", "no-such-command"), "75 There is no command no-such-command.");
    assert.include(yield* run("other", "--", "true"), "75 The user saved no other for this workspace.");
    assert.include(yield* run("shop", "--", "true"), "75 shop is a login for a website, which no command gets. Use it with: workspace-sign-in shop");
    assert.strictEqual(yield* run("--list"), "0 cloud  CLOUD_FILE (the path of a file)  workspace-secret cloud -- <command>\nshop  shop.example  workspace-sign-in shop\nstripe  STRIPE_API_KEY  workspace-secret stripe -- <command>");
    fs.writeFileSync(path.join(root, "card"), "sk_test_newer");
    assert.strictEqual(yield* run("--change", "stripe", "--value", path.join(root, "card")), "0 stripe is changed.");
    assert.deepInclude((yield* secrets.list).find(({ name }) => name === "stripe"), { env: "STRIPE_API_KEY", value: "sk_test_newer" });
    // Its own options stay with the command.
    assert.strictEqual(yield* run("stripe", "--", "bash", "-c", 'echo "$1"', "bash", "--help"), "0 --help");
    // Without `--`, it says how.
    assert.match(yield* run("stripe", "stripe", "customers", "list"), /^75 Unexpected argument .*\n\nUsage: workspace-secret <name>/su);
  }),
);
