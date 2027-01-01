/**
 * How agents use what the owner saved for them, and save what the owner typed on a card. A key goes to one command. For a login, the service looks
 * itself which site is in front in the browser on the agent's screen, and hands the login to roamspace's extension there. The agent
 * only hears what was filled in.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Approval, type Approvals, howToAsk, isApproved } from "./approvals.ts";
import type { Answer, Ask } from "./asks.ts";
import { isFor, makePasskey, signWith, wishFrom } from "./passkeys.ts";
import { codeAt, codeSecretFrom, fits, isLogin, type Login, seal, type Secret, type Secrets, SecretsError, siteFrom } from "./secrets.ts";
import type { Said } from "./t3.ts";

export const SIGN_INS = new Set<Ask["ask"]>(["sign-in", "secret-list", "secret-add", "secret-change", "secret-use", "secret-passkey", "passkey"]);

interface Trouble {
  readonly message: string;
}
export interface SignInPorts {
  readonly secrets: Effect.Effect<Secrets, Trouble>;
  /** Which one has this name now. A new workspace with an old name is another one. */
  readonly workspace: (name: string) => Effect.Effect<string, Trouble>;
  /** Runs `fill` in the workspace. */
  readonly fill: (name: string, screen: number, question: string) => Effect.Effect<string, Trouble>;
  readonly approvals: Approvals;
  readonly chat: (name: string, thread: string) => Effect.Effect<ReadonlyArray<Said>, Trouble>;
  /** Until when a thread may go on with a login that the user approved, because some sites ask for each part on a page of its own. */
  readonly approved: Map<string, number>;
  /** For which login of a workspace a website may make a passkey, because the user approved it, and which one an agent chose to sign in with. */
  readonly making: Map<string, { readonly secret: string; readonly until: number }>;
  readonly chosen: Map<string, { readonly secret: string; readonly until: number }>;
}
const APPROVED_MS = 5 * 60_000;
const DAY_MS = 24 * 3_600_000;

const Fields = Schema.Literals(["account", "user", "password", "code"]);
const Look = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ error: Schema.String }),
    Schema.Struct({ origin: Schema.String, document: Schema.String, has: Schema.Array(Fields) }),
  ]),
);
const Filled = Schema.fromJsonString(
  Schema.Union([Schema.Struct({ error: Schema.String }), Schema.Struct({ filled: Schema.Array(Fields), sent: Schema.Boolean })]),
);
const WORDS = { account: "the account", user: "the user name", password: "the password", code: "the code" } as const;
const listed = (words: ReadonlyArray<string>) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);
const about = ({ name, sites, ask, passkey }: Login) => `${name}  ${sites.join(", ")}${passkey ? "  (has a passkey)" : ""}${ask ? "  (the user approves each time)" : ""}`;
const howTo = (one: Secret) => (isLogin(one) ? `${about(one)}  workspace-sign-in ${one.name}` : `${one.name}  ${one.env}${one.file ? " (the path of a file)" : ""}  workspace-secret ${one.name} -- <command>`);
const BY_CARD = "Ask the user for it with `request_secret` and `delivery: \"file\"`, and give type_text that file";

/** Once a day is enough to know if it is still used. Nobody waits for it. */
const markUsed = Effect.fnUntraced(function* (secrets: Secrets, { name, used = 0 }: Secret) {
  const now = yield* Clock.currentTimeMillis;
  if (now - used > DAY_MS) yield* Effect.forkDetach(Effect.ignore(secrets.change(name, (one) => ({ ...one, used: now }))));
});

const signIn = Effect.fn("signIns.signIn")(function* (ports: SignInPorts, name: string, question: Ask, mine: ReadonlyArray<Login>) {
  const refused = (text: string): Answer => ({ state: "refused", text });
  if (question.screen === undefined) return refused("This shell has no screen. Open the page to sign in with your tool open_url, and use a new shell.");
  const ask = (what: object) => ports.fill(name, question.screen!, JSON.stringify(what));
  const page = yield* Effect.flatMap(ask({ op: "look" }), Schema.decodeEffect(Look));
  if ("error" in page) return refused(page.error);
  const here = mine.filter((login) => fits(page.origin, login));
  const login = question.secret === undefined ? (here.length === 1 ? here[0] : undefined) : here.find((one) => one.name === question.secret);
  if (login === undefined)
    return refused(
      here.length > 0
        ? `There is more than one login for ${page.origin}, or none with that name. Choose one: workspace-sign-in <name>\n${here.map(about).join("\n")}`
        : `The user saved no login for ${page.origin}, which is in front on your screen.${mine.length === 0 ? "" : ` There are these:\n${mine.map(about).join("\n")}`}\n${BY_CARD}. To save it for the next time: workspace-sign-in --help`,
    );
  const isPasskey = login.passkey !== undefined && question.noPasskey !== true;
  const wanted = page.has.filter((one) => (one !== "code" || login.code !== undefined) && (one !== "password" || login.password !== undefined));
  if (!isPasskey && wanted.length === 0)
    return refused(page.has.includes("code") ? `This page wants a code, and nothing to make one from is saved with ${login.name}. ${BY_CARD}.` : `${page.origin} shows no fields to sign in. Look at a screenshot: is there a button to press first, or are you signed in already?`);
  const now = yield* Clock.currentTimeMillis;
  if (login.ask) {
    const { thread } = question;
    if (thread === undefined) return refused(`The user wants to approve each sign-in with ${login.name}, and that only works in a thread of T3 Code.`);
    const key = JSON.stringify([name, thread, login.name]);
    if ((ports.approved.get(key) ?? 0) < now) {
      const chat = ports.approvals.waits(name, thread) ? yield* ports.chat(name, thread) : [];
      const approval = ports.approvals.ask({ workspace: name, thread, what: `a sign-in to ${new URL(page.origin).hostname} with ${login.name}`, short: login.name }, now);
      if (!isApproved(chat, approval)) return refused(`The user wants to approve each sign-in with ${login.name}. ${howToAsk(approval, "Say what you want to do there")}`);
      ports.approvals.use(approval);
      ports.approved.set(key, now + APPROVED_MS);
      // The website asks for a passkey from the browser, which knows no thread.
      ports.approved.set(JSON.stringify([name, null, login.name]), now + APPROVED_MS);
    }
  }
  // Also with the password: some websites ask for the passkey after it.
  ports.chosen.set(name, { secret: login.name, until: now + APPROVED_MS });
  if (isPasskey) {
    return {
      state: "done",
      text: `${login.name} has a passkey for ${login.passkey!.rp}, and it is ready. Press the button on the page to sign in with a passkey, within five minutes. Nobody has to confirm it. ${login.password === undefined ? "This login has no password." : "Is there no such button, or does the page want the password first? Run: workspace-sign-in --no-passkey"}`,
    } satisfies Answer;
  }
  const values = {
    ...(wanted.includes("user") ? { user: login.user } : {}),
    ...(wanted.includes("account") && login.account !== undefined ? { account: login.account } : {}),
    ...(wanted.includes("password") && login.password !== undefined ? { password: login.password } : {}),
    ...(wanted.includes("code") ? { code: codeAt(login.code!, now) } : {}),
  };
  const done = yield* Effect.flatMap(ask({ op: "fill", origin: page.origin, document: page.document, values }), Schema.decodeEffect(Filled));
  if ("error" in done) return refused(`Nothing is filled in. ${done.error}`);
  if (done.filled.length === 0) return refused(`This page asks for something that is not saved with ${login.name}. ${BY_CARD}.`);
  yield* Effect.flatMap(ports.secrets, (secrets) => markUsed(secrets, login));
  yield* Effect.logInfo("An agent signed in with a saved login", { name, login: login.name, origin: page.origin });
  return {
    state: "done",
    text: `Filled in ${listed(done.filled.map((one) => WORDS[one]))} of ${login.name} on ${page.origin}${done.sent ? ", and sent it" : ". Press the button to sign in yourself"}. Take a screenshot to see what came of it. Does the next page ask for more, such as a code? Run this again. Is the password refused? Tell the user, and do not try it again.`,
  } satisfies Answer;
});

/** The user approves each new passkey, because it is a way in that stays. */
const allowPasskey = Effect.fn("signIns.allowPasskey")(function* (ports: SignInPorts, name: string, workspace: string, question: Ask, mine: ReadonlyArray<Secret>) {
  const refused = (text: string): Answer => ({ state: "refused", text });
  const { secret, thread, screen } = question;
  if (secret === undefined) return refused("Say for which login, such as: workspace-sign-in --passkey github");
  const known = mine.find((one) => one.name === secret);
  if (known !== undefined && !isLogin(known)) return refused(`${secret} is a key for commands. Choose another name.`);
  const site = known === undefined ? siteFrom(question.site ?? "") : undefined;
  if (known === undefined && site === undefined) return refused(`There is no login ${secret} yet. Name its website too, such as --site github.com.`);
  if (thread === undefined) return refused("The user has to approve a new passkey, and that only works in a thread of T3 Code.");
  if (screen === undefined) return refused("This shell has no screen. Open the website with your tool open_url, and use a new shell.");
  const now = yield* Clock.currentTimeMillis;
  const sites = known?.sites ?? [site!];
  const chat = ports.approvals.waits(name, thread) ? yield* ports.chat(name, thread) : [];
  const approval = ports.approvals.ask({ workspace: name, thread, what: `a new passkey for ${sites.join(", ")} as ${secret}`, short: secret }, now);
  if (!isApproved(chat, approval))
    return refused(`With a passkey, agents in this workspace can sign in to ${sites.join(", ")}, on most websites without a password, until the user removes it. ${howToAsk(approval, "Say that")}`);
  const secrets = yield* ports.secrets;
  if (known === undefined) yield* secrets.add({ kind: "login", name: secret, sites, user: "", ask: question.approve === true, for: [{ name, workspace }] });
  else if (question.approve === true) yield* secrets.change(secret, (one) => (isLogin(one) ? { ...one, ask: true } : one));
  // This also brings the extension, if this is the first time.
  const page = yield* Effect.flatMap(ports.fill(name, screen, JSON.stringify({ op: "look" })), Schema.decodeEffect(Look));
  if ("error" in page) return refused(page.error);
  ports.approvals.use(approval);
  ports.making.set(name, { secret, until: now + APPROVED_MS });
  return { state: "done", text: `Now press the button to add a passkey on ${sites.join(", ")}, in the settings of the account, within five minutes. Then sign in with: workspace-sign-in ${secret}` } satisfies Answer;
});

/** What a website asked in the browser. An agent does not hear this answer: the website shows if it worked. */
const answerPasskey = Effect.fn("signIns.answerPasskey")(function* (ports: SignInPorts, name: string, question: Ask, mine: ReadonlyArray<Login>) {
  const refused = (text: string): Answer => ({ state: "refused", text });
  const wish = question.passkey && wishFrom(question.passkey.op, question.passkey.details);
  if (wish === undefined) return refused("This website cannot ask for a passkey here.");
  const now = yield* Clock.currentTimeMillis;
  const secrets = yield* ports.secrets;
  if (wish.op === "create") {
    const making = ports.making.get(name);
    const login = mine.find((one) => one.name === making?.secret && fits(wish.origin, one));
    if (making === undefined || making.until < now || login === undefined) return refused("The user did not approve a new passkey for this website. First run: workspace-sign-in --passkey <name>");
    const made = makePasskey(wish, login.passkey);
    if (typeof made === "string") return refused(made);
    yield* secrets.change(login.name, (one) => (isLogin(one) ? { ...one, passkey: made.passkey } : one));
    ports.making.delete(name);
    yield* Effect.logInfo("A website made a passkey, which the user approved", { name, login: login.name, origin: wish.origin });
    return { state: "done", passkey: made.answer } satisfies Answer;
  }
  const all = mine.filter((one) => one.passkey !== undefined && isFor(wish, one.passkey) && fits(wish.origin, one));
  const chosen = ports.chosen.get(name);
  const login = all.length < 2 ? all[0] : all.find((one) => one.name === chosen?.secret && chosen.until >= now);
  if (login === undefined) return refused(all.length === 0 ? "There is no passkey for this website." : "There is more than one passkey for this website. First run: workspace-sign-in <name>");
  if (login.ask && (ports.approved.get(JSON.stringify([name, null, login.name])) ?? 0) < now) return refused(`The user approves each sign-in with ${login.name}. First run: workspace-sign-in`);
  yield* markUsed(secrets, login);
  yield* Effect.logInfo("An agent signed in with a passkey", { name, login: login.name, origin: wish.origin });
  return { state: "done", passkey: signWith(wish, login.passkey!) } satisfies Answer;
});

export const answerSignIn = Effect.fn("signIns.answerSignIn")(
  function* (ports: SignInPorts, name: string, question: Ask, reply: (answer: Answer) => Effect.Effect<void>) {
    const refuse = (text: string) => reply({ state: "refused", text });
    const secrets = yield* ports.secrets;
    const workspace = yield* ports.workspace(name);
    const mine = yield* secrets.of(workspace);
    if (question.ask === "sign-in") return yield* reply(yield* signIn(ports, name, question, mine.filter(isLogin)));
    if (question.ask === "passkey") return yield* reply(yield* answerPasskey(ports, name, question, mine.filter(isLogin)));
    if (question.ask === "secret-passkey") return yield* reply(yield* allowPasskey(ports, name, workspace, question, mine));
    if (question.ask === "secret-list")
      return yield* reply({ state: "done", text: mine.length === 0 ? "The user saved nothing for this workspace. How to save something: workspace-sign-in --help, and workspace-secret --help" : mine.map(howTo).join("\n") });
    if (question.ask === "secret-use") {
      const { names = [], key } = question;
      if (names.length === 0 || key === undefined) return yield* refuse("That is not complete. See `workspace-secret --help`.");
      const found = names.map((one) => mine.find((other) => other.name === one));
      const wrong = names.find((_, i) => found[i] === undefined || isLogin(found[i]));
      if (wrong !== undefined)
        return yield* refuse(mine.some((one) => one.name === wrong) ? `${wrong} is a login for a website, which no command gets. Use it with: workspace-sign-in ${wrong}` : `The user saved no ${wrong} for this workspace. See \`workspace-secret --list\`.`);
      const values = found.flatMap((one) => (one === undefined || isLogin(one) ? [] : [one]));
      yield* Effect.logInfo("An agent used a saved secret for a command", { name, secrets: names.join(", ") });
      yield* reply({ state: "done", sealed: seal(key, JSON.stringify(values.map(({ env, value, file }) => ({ env, value, file })))) });
      return yield* Effect.forEach(values, (one) => markUsed(secrets, one));
    }
    const { secret } = question;
    const known = mine.find((one) => one.name === secret);
    if (question.ask === "secret-change" && secret !== undefined && known === undefined) return yield* refuse(`The user saved no ${secret} for this workspace. See \`workspace-secret --list\`.`);
    // Agents there would go on with what an agent here put in its place.
    const others = question.ask === "secret-change" ? (known?.for ?? []).filter((whose) => whose.workspace !== workspace).map((whose) => whose.name) : [];
    let change: Approval | undefined;
    if (others.length > 0) {
      const { thread } = question;
      if (thread === undefined) return yield* refuse(`${secret} is also for ${listed(others)}. So the user has to approve a change, and that only works in a thread of T3 Code. They can also run on a machine: roamspace secret change ${secret}`);
      const chat = ports.approvals.waits(name, thread) ? yield* ports.chat(name, thread) : [];
      change = ports.approvals.ask({ workspace: name, thread, what: `a change of ${secret}, also for ${listed(others)}`, short: secret! }, yield* Clock.currentTimeMillis);
      if (!isApproved(chat, change)) return yield* refuse(`${secret} is also for ${listed(others)}, and nothing is changed yet. ${howToAsk(change, "Say what changes")}`);
    }
    if (question.value !== undefined || question.env !== undefined) {
      const { env, value } = question;
      if (secret === undefined || value === undefined || value === "") return yield* refuse("There is no value, so nothing is saved.");
      if (known !== undefined && question.ask === "secret-change") {
        if (isLogin(known)) return yield* refuse(`${secret} is a login for a website. See \`workspace-sign-in --help\`.`);
        yield* secrets.change(secret, (one) => (isLogin(one) ? one : { ...one, value }));
        if (change !== undefined) ports.approvals.use(change);
        return yield* reply({ state: "done", text: `${secret} is changed.` });
      }
      if (env === undefined) return yield* refuse("Name the variable that the command wants it in, such as --env STRIPE_API_KEY.");
      yield* secrets.add({ kind: "value", name: secret, env, value, file: question.file === true, for: [{ name, workspace }] });
      return yield* reply({ state: "done", text: `Saved. A command gets it in ${env} with: workspace-secret ${secret} -- <command>` });
    }
    const { login } = question;
    if (secret === undefined || login === undefined) return yield* refuse("That is not complete. See `workspace-sign-in --help`.");
    const code = login.code === undefined ? undefined : codeSecretFrom(login.code);
    if (login.code !== undefined && code === undefined)
      return yield* refuse("Nothing is saved, because codes cannot be made from what the user gave for that. It is the text that the site shows beside its QR code, of at least 16 letters and digits. A code of six digits is something else.");
    const given = {
      ...(login.user === undefined ? {} : { user: login.user.trim() }),
      ...(login.password === undefined ? {} : { password: login.password }),
      ...(code === undefined ? {} : { code }),
      ...(login.account === undefined ? {} : { account: login.account }),
    };
    if (question.ask === "secret-change") {
      if (known !== undefined && !isLogin(known)) return yield* refuse(`${secret} is for commands. See \`workspace-secret --help\`.`);
      yield* secrets.change(secret, (one) => (isLogin(one) ? { ...one, ...given } : one));
      if (change !== undefined) ports.approvals.use(change);
      return yield* reply({ state: "done", text: `${secret} is changed.` });
    }
    const site = siteFrom(question.site ?? "");
    if (site === undefined) return yield* refuse("Name the website, such as --site github.com.");
    if (given.password === undefined) return yield* refuse("There is no password, so nothing is saved.");
    // This one, and no other workspace. The owner can change that on a machine.
    yield* secrets.add({ ...{ kind: "login", name: secret, sites: [site], user: "", password: given.password, ask: question.approve === true }, ...given, for: [{ name, workspace }] });
    yield* reply({ state: "done", text: `Saved. Agents in this workspace can sign in to ${site} now, with: workspace-sign-in${question.approve === true ? ". The user approves it each time" : ""}` });
  },
  (effect, _ports, name, _question, reply) =>
    Effect.catch(effect, (error) =>
      error instanceof SecretsError && error.refused
        ? reply({ state: "refused", text: error.message })
        : // It can name the storage. Never what a login has: no error here is about the text of one.
          Effect.andThen(Effect.logWarning(error.message, { name }), reply({ state: "refused", text: "That did not work. The log of the service on the user's machine says why. Try again later." })),
    ),
);
