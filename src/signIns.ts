/**
 * How agents use what the owner saved for them, and save what the owner typed on a card. A key goes to one command. For a login, the service looks
 * itself which site is in front in the browser on the agent's screen, and hands the login to roamspace's extension there. The agent
 * only hears what was filled in.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Approvals, howToAsk, isApproved } from "./approvals.ts";
import type { Answer, Ask } from "./asks.ts";
import { codeAt, codeSecretFrom, fits, isLogin, type Login, seal, type Secret, type Secrets, SecretsError, siteFrom } from "./secrets.ts";
import type { Said } from "./t3.ts";

export const SIGN_INS = new Set<Ask["ask"]>(["sign-in", "secret-list", "secret-add", "secret-change", "secret-use"]);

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
const about = ({ name, sites, ask }: Login) => `${name}  ${sites.join(", ")}${ask ? "  (the user approves each time)" : ""}`;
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
  const wanted = page.has.filter((one) => one !== "code" || login.code !== undefined);
  if (wanted.length === 0)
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
    }
  }
  const values = {
    ...(wanted.includes("user") ? { user: login.user } : {}),
    ...(wanted.includes("account") && login.account !== undefined ? { account: login.account } : {}),
    ...(wanted.includes("password") ? { password: login.password } : {}),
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

export const answerSignIn = Effect.fn("signIns.answerSignIn")(
  function* (ports: SignInPorts, name: string, question: Ask, reply: (answer: Answer) => Effect.Effect<void>) {
    const refuse = (text: string) => reply({ state: "refused", text });
    const secrets = yield* ports.secrets;
    const workspace = yield* ports.workspace(name);
    const mine = yield* secrets.of(workspace);
    if (question.ask === "sign-in") return yield* reply(yield* signIn(ports, name, question, mine.filter(isLogin)));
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
    if (question.value !== undefined || question.env !== undefined) {
      const { env, value } = question;
      if (secret === undefined || value === undefined || value === "") return yield* refuse("There is no value, so nothing is saved.");
      if (known !== undefined && question.ask === "secret-change") {
        if (isLogin(known)) return yield* refuse(`${secret} is a login for a website. See \`workspace-sign-in --help\`.`);
        yield* secrets.change(secret, (one) => (isLogin(one) ? one : { ...one, value }));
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
