/**
 * Commands on a machine that only the owner can reach. An agent asks for one with `away --relay`. It goes
 * through the bucket, encrypted and signed, to the program in `relay/` on that machine. There the owner decides, or chose that
 * what they asked for runs by itself. Whether they did is for the reviewer to say, from the chat.
 *
 * The secret, the owner's request and what was decided are in a folder here, which no workspace sees.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { promisify } from "node:util";
import * as NodeZlib from "node:zlib";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { Answer } from "./asks.ts";
import type { WorkspaceStatus } from "./Host.ts";
import { acquireLock } from "./lock.ts";
import type { WorkspaceRecords } from "./Records.ts";
import { REVIEW_MS, type Verdict } from "./reviewer.ts";
import type { Said } from "./t3.ts";

const HOURS = 8;
/** Of a reason and a request. The owner has to be able to read it at a glance. */
export const LONGEST = 300;
/** For the owner to type the code. The service then has a little longer to see that they did. */
const JOIN_MINUTES = 30;
const JOIN_LATE_S = 300;
/** Without those that look like another one. 21 of them, so 10 make about 44 bits. */
const LETTERS = "ABCDEFGHJKMNPRSTVWXYZ";
/** Trying all codes takes a fast graphics card decades, and a code is worth nothing after half an hour. */
const STRETCH = 1_000_000;
/** What the program there has to know. Raise it here and in `relay/main.go` when the messages change. */
const FORMAT = 4;
/** So many commands at most have no answer yet. All of them go in one object, which the program there reads up to 200,000 bytes of. */
const MOST = 4;
/** Agents stop a program that takes longer than two minutes, and `away` waits a little longer than this. */
const WAIT_MS = 85_000;
const LOOK_EVERY = "1500 millis";
const SEND_AGAIN_MS = 15_000;
/** Whoever looks at the other machine has answered by then, and does not have to hear about it. */
const TELL_AFTER_MS = 20_000;
/** So long at most, a command waits until fewer others have no answer, and none is being checked. With `REVIEW_MS`, it is not more than `WAIT_MS`. */
const LINE_MS = 40_000;
/** The other machine says within a few seconds whether it asks its owner, or already runs the command. That can get lost. */
const HEAR_MS = 10_000;
/** What the other machine says while it waits for the owner. It is no answer yet. */
const ASKS = { "asks-run": "allow the command", "asks-send": "look at the output, because the command ran" };
const isAsking = (word: string): word is keyof typeof ASKS => Object.hasOwn(ASKS, word);

export class RelayError extends Schema.TaggedError<RelayError>()("RelayError", {
  detail: Schema.String,
  /** Something else uses the sessions of this workspace for long. */
  isBusy: Schema.optionalKey(Schema.Boolean),
  /** There is no answer yet. See `Answer.waits`. */
  waits: Schema.optionalKey(Schema.Struct({ step: Schema.String, tellUser: Schema.Boolean })),
  /** See `Answer.again`. */
  again: Schema.optionalKey(Schema.Boolean),
}) {
  override get message(): string {
    return this.detail;
  }
}
const fail = (detail: string) => Effect.fail(new RelayError({ detail }));

const Risk = Schema.Literals(["low", "medium", "high", "unknown"]);
/** Whether the owner asked for it. Only with "yes" it can run by itself. */
const Fits = Schema.Literals(["yes", "no", "unsure", "unknown"]);
const Asked = Schema.Struct({
  command: Schema.String,
  risk: Risk,
  /** Not there until 0.12.0. */
  fits: Schema.optionalKey(Fits),
  reason: Schema.String,
  /** In seconds. Not there until 0.12.0. */
  at: Schema.optionalKey(Schema.Int),
  /** Who asked. Not there if it was no thread, or in a session of an older version. */
  thread: Schema.optionalKey(Schema.String),
  /** As it goes to the bucket. */
  message: Schema.String,
});
const Decided = Schema.Struct({
  /** "expired" only until 0.22.0. */
  decision: Schema.Literals(["ran", "withheld", "refused", "expired", "bye", "unknown"]),
  code: Schema.optionalKey(Schema.Int),
  /** Whether it ran by itself. */
  isAuto: Schema.optionalKey(Schema.Boolean),
  /**
   * What the owner sent, or what they said, in base64: it can be anything. Whoever asked can have been stopped
   * before it could read this.
   */
  output: Schema.optionalKey(Schema.String),
});
/** One of an earlier session. An agent can still wait for it. */
const Before = Schema.Struct({
  /** Not there until 0.30.0. */
  n: Schema.optionalKey(Schema.Int),
  command: Schema.String,
  thread: Asked.fields.thread,
  ...Decided.fields,
});
const Session = Schema.Struct({
  id: Schema.String,
  /** How many commands the program there takes at once. Not there until 0.30.0: before that, it was one. */
  most: Schema.optionalKey(Schema.Int),
  /** What `RelayPorts.workspace` gave then. */
  workspace: Schema.String,
  goal: Schema.String,
  /** In seconds, as the other side has it. */
  until: Schema.Int,
  /** The last commands of this workspace in an earlier session. Until 0.30.0, this was only the very last. */
  before: Schema.optionalKey(Schema.Union([Schema.Array(Before), Before])),
  /** What `refusedIn` gave for the earlier sessions of this workspace. */
  refused: Schema.optionalKey(Schema.Array(Schema.String)),
});
/** Until the owner typed the code: what opens the first messages, and the private half of the key for all others. */
const Pairing = Schema.Struct({ secret: Schema.String, key: Schema.String, until: Schema.Int });
/** What the other machine says about itself. */
const There = Schema.Struct({ user: Schema.String, host: Schema.String, limit: Schema.String });
type Step = typeof Asked.Type & Partial<typeof Decided.Type> & { readonly n: number };
type Known = Omit<typeof Session.Type, "before"> & {
  readonly before: ReadonlyArray<typeof Before.Type>;
  readonly folder: string;
  readonly steps: ReadonlyArray<Step>;
};
type Open = Known & { readonly secret: string };
/** What an agent asks for. */
interface Wanted {
  readonly why: string;
  readonly command: string;
  readonly thread?: string;
}
/** Which command someone waits for: that of this thread with this number, or its last one. */
interface Question {
  readonly thread?: string;
  readonly number?: number;
}
interface Target {
  readonly folder: string;
  readonly n: number;
  /** Only if it was asked just now. */
  readonly fits?: typeof Fits.Type;
}

/** Those that have no answer yet. */
const openOf = <A extends Pick<Partial<Step>, "decision">>(steps: ReadonlyArray<A>) => steps.filter(({ decision }) => decision === undefined);

/** Whether this thread asked it, or may have: an older version did not keep that. */
const isOf = (asked: { readonly thread?: string }, thread: string | undefined) =>
  thread === undefined || asked.thread === undefined || asked.thread === thread;

/** `RelayPorts.workspace` without which start it is. */
const idOf = (workspace: string) => workspace.split(" ")[0];

/** More than anyone refuses. */
const MOST_REFUSED = 200;
/** What the owner refused, or may have: they can do that when nobody here can read it anymore. */
const refusedIn = ({ refused = [], before, steps }: Known) => {
  const own = [...before, ...steps].filter(({ decision }) => decision === "refused" || decision === "unknown");
  return [...new Set([...refused, ...own.map(({ command }) => command.trim())])].slice(-MOST_REFUSED);
};

/** What the other side shows as it is, so nothing in it can hide or move something on that screen. */
const plain = (text: string, longest = LONGEST) => {
  const simple = text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[\u2018\u2019\u201a\u2032]/gu, "'")
    .replace(/[\u201c\u201d\u201e\u2033]/gu, '"')
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .replace(/\s+/gu, " ")
    .replace(/[^\x20-\x7e]/gu, "?")
    .trim();
  return simple.length > longest ? `${simple.slice(0, longest - 3)}...` : simple;
};

// ---------------------------------------------------------------- messages: `<number> <hmac>`, and the encrypted text

type Keys = Pick<Open, "id" | "secret">;
/** `start` is only for whoever has the code, `in` for the other machine, and `out` for here. */
type Side = "start" | "in" | "out";
/** All that a session has in the bucket. The other machine gets its program there too: it may reach nothing else. */
const OBJECTS = ["relay.gz", "start", "in", "out"] as const;
const macOf = ({ id, secret }: Keys, side: Side, n: number, body: string) =>
  NodeCrypto.createHmac("sha256", NodeCrypto.createHash("sha256").update(`mac-${secret}`).digest())
    .update(`${id}|${side}|${n}|${body}`)
    .digest("hex");
/** As `openssl enc -aes-256-cbc -pbkdf2 -iter 10000 -md sha256` does it. The secret has 256 random bits. */
const keyOf = ({ secret }: Keys, salt: Buffer) => {
  const both = NodeCrypto.pbkdf2Sync(`enc-${secret}`, salt, 10_000, 48, "sha256");
  return ["aes-256-cbc", both.subarray(0, 32), both.subarray(32)] as const;
};
export const seal = (keys: Keys, n: number, text: string, side: Side = "in") => {
  const salt = NodeCrypto.randomBytes(8);
  const cipher = NodeCrypto.createCipheriv(...keyOf(keys, salt));
  const body = Buffer.concat([Buffer.from("Salted__"), salt, cipher.update(text), cipher.final()]).toString("base64");
  return `${n} ${macOf(keys, side, n, body)}\n${body}\n`;
};
/** What happened, and what came with it. Undefined if there is no answer to this number. */
const unseal = (
  keys: Keys,
  n: number,
  message: string | undefined,
): Effect.Effect<
  { readonly word: string; readonly code?: number; readonly isAuto?: boolean; readonly rest: Buffer } | undefined,
  RelayError
> => {
  // There is one for each command whose answer may not have been read yet.
  const lines = (message ?? "").split("\n");
  const at = lines.findIndex((line, i) => i % 2 === 0 && line.startsWith(`${n} `));
  if (at === -1) return Effect.succeed(undefined);
  const [mac, body] = [lines[at]!.slice(`${n} `.length), lines[at + 1] ?? ""];
  const [right, given] = [macOf(keys, "out", n, body), mac].map((one) => Buffer.from(one)) as [Buffer, Buffer];
  if (given.length !== right.length || !NodeCrypto.timingSafeEqual(given, right))
    return fail("Someone changed the answer in the storage. Do not go on, and tell the user.");
  const data = Buffer.from(body, "base64");
  return Effect.try({
    try: () => {
      const decipher = NodeCrypto.createDecipheriv(...keyOf(keys, data.subarray(8, 16)));
      const text = Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]);
      const end = text.indexOf("\n");
      const [word = "", code, by] = text.subarray(0, end).toString().split(" ");
      return { word, ...(code === undefined ? {} : { code: Number(code), isAuto: by === "auto" }), rest: text.subarray(end + 1) };
    },
    catch: () => new RelayError({ detail: "The answer is damaged. Ask the user what they saw." }),
  });
};

// ---------------------------------------------------------------- the code, and the secret that both sides make with it

/** What the other machine makes of the code. */
const stretch = (code: string, id: string) =>
  Effect.promise(() => promisify(NodeCrypto.pbkdf2)(code, Buffer.from(id, "hex"), STRETCH, 32, "sha256")).pipe(
    Effect.map((key) => key.toString("hex")),
  );
const publicOf = (key: NodeCrypto.KeyObject) =>
  NodeCrypto.createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64");
/**
 * What the owner runs on the other machine. Nobody can put another program in the bucket: the line has its checksum. That is
 * the one of the program itself, so that others can make the same one from the source, and compare.
 * It first removes an older one, because one that still runs cannot be written over.
 * The link is worth nothing without the code.
 */
const lineFor = (program: Uint8Array, from: string, link: string) =>
  [
    "rm -f roamspace-relay",
    `curl -fsS '${from}' | gunzip > roamspace-relay`,
    `echo '${NodeCrypto.createHash("sha256").update(program).digest("hex")}  roamspace-relay' | sha256sum -c --quiet`,
    "chmod +x roamspace-relay",
    `./roamspace-relay '${link}'`,
  ].join(" && ");

// ---------------------------------------------------------------- the second opinion

const waitFor = (n: number) => `\`away --relay --wait ${n}\``;
const IN_LINE =
  "The relay is busy with other commands now, so yours was not sent. Send it again in a minute. Are the others your own? Then first get their answers, with `away --relay --wait <number>`. If this goes on, tell the user.";
const REPLACED = "The user started another session. Nobody here knows whether your command ran. Ask them.";
const AWAY = "The storage cannot be reached now, so this was not sent. Try again later.";
const NOTES = { yes: "", no: "This is not what you asked for. ", unsure: "It is not clear that you asked for this. " };

/** Enough for what they talk about now. The reviewer reads all of it each time. */
const MESSAGES = 1000;
const LONGEST_OF = { user: 8_000, agent: 3_000 };
/** Apart, so that an agent that says much does not push out what the user said. */
const ALL_OF = { user: 40_000, agent: 25_000 };
const clip = (text: string, most: number) =>
  text.length <= most ? text : `${text.slice(0, most / 2)}\n[...part left out...]\n${text.slice(-most / 2)}`;
const time = (at: number) => new Date(at).toISOString();
/** The newest messages that fit. */
const newest = (chat: ReadonlyArray<Said>) => {
  const kept: Array<{ at: string; from: string; above?: number; text: string }> = [];
  const left = { ...ALL_OF };
  for (const { at, from, above, text } of chat.toReversed()) {
    const short = clip(text, LONGEST_OF[from]);
    // Once one does not fit, older ones of the same side do not either.
    if ((left[from] -= short.length) < 0) left[from] = 0;
    else if (short.trim() !== "") kept.unshift({ at: time(at), from, ...(above === undefined ? {} : { above }), text: short });
  }
  return kept;
};
const lastTyped = (chat: ReadonlyArray<Said>) => Math.max(0, ...chat.filter(({ from }) => from === "user").map(({ at }) => at));

/** For `RelayPorts.workspace`. Each start of a workspace has a new epoch. */
export const startOf = ({
  record,
  owned,
}: Pick<WorkspaceStatus, "record" | "owned">): Effect.Effect<string | undefined, RelayError> =>
  record === undefined
    ? fail("The storage does not answer now. Try again later.")
    : Effect.succeed(owned && record?.state === "active" ? `${record.workspace} ${record.epoch}` : undefined);

export interface RelayPorts {
  readonly root: string;
  /** How the owner knows this machine. */
  readonly machine: string;
  readonly objects: WorkspaceRecords["Service"]["objects"];
  /**
   * Names this start of a workspace that runs here now, so that a session ends when it stops, moves or is deleted.
   * Undefined if it does not run here. Fails if nobody knows.
   */
  readonly workspace: (name: string) => Effect.Effect<string | undefined, { readonly message: string }>;
  /** What the reviewer in the workspace says of a command. See `src/reviewer.ts`. */
  readonly review: (name: string, input: string) => Effect.Effect<Verdict, { readonly message: string }>;
  /** The last messages of a thread in the workspace. */
  readonly chat: (
    name: string,
    thread: string,
    most: number,
  ) => Effect.Effect<ReadonlyArray<Said>, { readonly message: string }>;
  /** How long an agent waits for the owner at a time. */
  readonly waitMs?: number;
  /** How long a question is open there before an agent has to tell the owner. */
  readonly tellAfterMs?: number;
  /** How long a command waits for others. */
  readonly lineMs?: number;
}

export const makeRelay = ({ root, machine, objects, workspace, review, chat, waitMs = WAIT_MS, tellAfterMs = TELL_AFTER_MS, lineMs = LINE_MS }: RelayPorts) => {
  /** The workspaces with a command that is being checked. Only the service adds commands, so this does not have to be on disk. */
  const checking = new Set<string>();
  const place = (name: string) => NodePath.join(root, name);
  const current = (name: string) => NodePath.join(place(name), "current");
  const objectOf = (id: string, one: (typeof OBJECTS)[number]) => `relay/${id}/${one}`;

  /** Undefined only if there is none. For any other trouble it throws, so that nobody takes it for gone. */
  const readText = (file: string) => {
    try {
      return NodeFS.readFileSync(file, "utf8");
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      return undefined;
    }
  };
  /** A damaged one throws. */
  const read = <A>(file: string, schema: Schema.Codec<A, unknown>): A | undefined => {
    const text = readText(file);
    return text === undefined ? undefined : Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text);
  };
  /**
   * Writes a file that is not there yet, all at once. False if someone else was first, or if the session is gone.
   * So a number never means two commands, also not after a crash.
   */
  const writeOnce = (file: string, value: unknown) => writeText(file, JSON.stringify(value));
  const writeText = (file: string, text: string) => {
    const next = `${file}.${NodeCrypto.randomUUID()}`;
    try {
      NodeFS.writeFileSync(next, text, { mode: 0o600, flush: true });
      NodeFS.linkSync(next, file);
      return true;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "EEXIST" && code !== "ENOENT") throw error;
      return false;
    } finally {
      NodeFS.rmSync(next, { force: true });
    }
  };
  /** Command 3 is in `3.asked.json`, and what the owner decided in `3.decided.json`. */
  const loadFrom = (folder: string): Known | undefined => {
    const session = read(NodePath.join(folder, "session.json"), Session);
    if (session === undefined) return undefined;
    const steps: Array<Step> = [];
    for (let n = 1; ; n += 1) {
      const asked = read(NodePath.join(folder, `${n}.asked.json`), Asked);
      if (asked === undefined) return { ...session, before: [session.before ?? []].flat(), folder, steps };
      steps.push({ n, ...asked, ...read(NodePath.join(folder, `${n}.decided.json`), Decided) });
    }
  };
  const load = (name: string) => {
    const id = readText(current(name));
    return id ? loadFrom(NodePath.join(place(name), id)) : undefined;
  };
  const secretOf = ({ folder }: Known) => readText(NodePath.join(folder, "secret"));
  const pairingOf = ({ folder }: Known) => read(NodePath.join(folder, "pairing.json"), Pairing);
  const thereOf = ({ folder }: Known) => read(NodePath.join(folder, "there.json"), There);
  /** False if it is over. */
  const isOpen = (session: Known) => secretOf(session) !== undefined || pairingOf(session) !== undefined;
  /** False if someone else wrote it first, and then that counts. */
  const decide = ({ folder }: Known, { n }: Step, decided: typeof Decided.Type) =>
    writeOnce(NodePath.join(folder, `${n}.decided.json`), decided);

  /** Undefined for a damaged one. */
  const loadIfWhole = (folder: string) => {
    try {
      return loadFrom(folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== undefined) throw error;
      return undefined;
    }
  };

  /**
   * One at a time uses the sessions of a workspace, and then looks first what is written down. The service and the
   * owner's commands are different processes, so this is a lock on disk.
   */
  const alone = <A, E>(name: string, use: Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => acquireLock(NodePath.join(place(name), "relay")),
        catch: (cause) => new RelayError({ detail: (cause as Error).message, isBusy: true }),
      }),
      () => use,
      (release) => Effect.sync(release),
    );
  // Everything below that takes a folder is only for whoever is `alone`.

  /**
   * Writes down the answers that are there. Gives what the other machine says of each command that has none yet, and
   * whether the owner stopped. "away" if the bucket is.
   */
  const gather = Effect.fn("relay.gather")(function* (session: Open) {
    const found = yield* Effect.result(objects.read(objectOf(session.id, "out")));
    if (found._tag === "Failure") return "away";
    const words = new Map<number, string>();
    const silent: Array<Step> = [];
    let hasLeft = (yield* unseal(session, session.steps.length + 1, found.success))?.word === "bye";
    for (const step of openOf(session.steps)) {
      const answer = yield* unseal(session, step.n, found.success);
      if (answer === undefined) {
        silent.push(step);
        continue;
      }
      const { word, code, isAuto, rest } = answer;
      // With "runs", they allowed it. The answer comes when it ended.
      if (isAsking(word) || word === "runs") {
        words.set(step.n, word);
        continue;
      }
      hasLeft ||= word === "bye";
      decide(
        session,
        step,
        Schema.decodeUnknownSync(Decided)({
          decision: word,
          ...(code === undefined ? {} : { code }),
          ...(isAuto === undefined ? {} : { isAuto }),
          ...(rest.length === 0 ? {} : { output: rest.toString("base64") }),
        }),
      );
    }
    // The program there says goodbye with a word for each command that it got. So it never got these.
    if (hasLeft) for (const step of silent) decide(session, step, { decision: "bye" });
    return { words, hasLeft };
  });
  /** The same, and ends the session if the owner stopped. Only reads if something has no answer yet. */
  const collect = Effect.fn("relay.collect")(function* (folder: string) {
    const none: ReadonlyMap<number, string> = new Map();
    const session = loadFrom(folder);
    const secret = session && secretOf(session);
    if (session === undefined || secret === undefined || openOf(session.steps).length === 0) return none;
    const got = yield* gather({ ...session, secret });
    if (got === "away") return got;
    if (got.hasLeft) yield* close(folder);
    return got.words;
  });
  /** True if the messages are gone. The other side sees that, and stops. */
  const clear = Effect.fn("relay.clear")(function* (id: string) {
    for (const one of OBJECTS)
      if ((yield* Effect.result(objects.remove(objectOf(id, one))))._tag === "Failure") return false;
    return true;
  });
  /**
   * What was decided stays, for the owner. True if the rest is gone. If not, such as when the bucket is away,
   * `tidy` tries again.
   */
  const close: (folder: string) => Effect.Effect<boolean> = Effect.fn("relay.close")(function* (folder: string) {
    const known = loadFrom(folder);
    if (known === undefined) return true;
    const secret = secretOf(known);
    // An answer can be there that nobody waited for.
    if (secret !== undefined && openOf(known.steps).length > 0)
      if ((yield* Effect.orElseSucceed(gather({ ...known, secret }), () => "changed")) === "away") return false;
    const session = loadFrom(folder)!;
    for (const step of openOf(session.steps)) decide(session, step, { decision: "unknown" });
    for (const file of ["secret", "pairing.json"]) NodeFS.rmSync(NodePath.join(folder, file), { force: true });
    const cleared = NodePath.join(folder, "cleared");
    if (NodeFS.existsSync(cleared)) return true;
    if (!(yield* clear(session.id))) return false;
    NodeFS.writeFileSync(cleared, "");
    return true;
  });

  /**
   * Makes the secret of the session once the owner typed the code on the other machine. After this, the code and its
   * link open nothing. "late" if that took too long: whoever comes then may have found the code by trying.
   */
  const join = Effect.fn("relay.join")(function* (session: Known) {
    const { id, folder } = session;
    const pairing = pairingOf(session);
    const isDone = secretOf(session) !== undefined;
    if (pairing !== undefined && !isDone) {
      const found = yield* Effect.result(objects.read(objectOf(id, "out")));
      if (found._tag === "Failure") return "away";
      if ((yield* Clock.currentTimeMillis) / 1000 > pairing.until + JOIN_LATE_S) return "late";
      const hello = yield* unseal({ id, secret: pairing.secret }, 0, found.success);
      if (hello === undefined) return "waiting";
      const [theirs = "", user = "", host = "", limit = ""] = hello.rest.toString().split("\n");
      const secret = yield* Effect.try({
        try: () => {
          const privateKey = NodeCrypto.createPrivateKey(pairing.key);
          const publicKey = NodeCrypto.createPublicKey({ key: Buffer.from(theirs, "base64"), format: "der", type: "spki" });
          return NodeCrypto.createHash("sha256")
            .update(NodeCrypto.diffieHellman({ privateKey, publicKey }))
            .update(`${id}|${publicOf(privateKey)}|${theirs}`)
            .digest("hex");
        },
        catch: () => new RelayError({ detail: "The other machine sent a key that does not work. Ask the user to start a new session." }),
      });
      const [name, place] = [plain(user, 60), plain(host, 60)];
      writeOnce(NodePath.join(folder, "there.json"), { user: name, host: place, limit: plain(limit, 9) });
      writeText(NodePath.join(folder, "secret"), secret);
    }
    if (pairing !== undefined) {
      NodeFS.rmSync(NodePath.join(folder, "pairing.json"), { force: true });
      // If this fails, its link still ends soon.
      for (const one of ["start", "relay.gz"] as const) yield* Effect.ignore(objects.remove(objectOf(id, one)));
    }
    return "done";
  });

  /**
   * Starts a session for a workspace that runs here, in place of an earlier one. Gives the line for the other machine,
   * and the code to type there.
   */
  const start = Effect.fn("relay.start")(function* (name: string, goal: string, program: Uint8Array) {
    if (goal.trim() === "" || goal.length > LONGEST)
      return yield* fail(`Say what you want done, in at most ${LONGEST} characters.`);
    // The other side shows only plain ones, and the reviewer has to judge the same words.
    const strange = [...new Set(goal.match(/[^\x20-\x7e]/gu))].map((one) => JSON.stringify(one));
    if (strange.length > 0)
      return yield* fail(`Use one line with plain letters and signs only, without: ${strange.slice(0, 10).join(" ")}`);
    const owner = yield* Effect.mapError(workspace(name), ({ message }) => new RelayError({ detail: message }));
    if (owner === undefined)
      return yield* fail(`${name} does not run on this machine. Do this where it runs. \`roamspace list\` shows that.`);
    const id = NodeCrypto.randomBytes(8).toString("hex");
    const code = Array.from({ length: 10 }, () => LETTERS[NodeCrypto.randomInt(LETTERS.length)]).join("");
    const secret = yield* stretch(code, id);
    const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const [until, joinUntil] = [now + HOURS * 3600, now + JOIN_MINUTES * 60];
    const links = [
      yield* objects.link("GET", objectOf(id, "in"), HOURS * 3600),
      yield* objects.link("PUT", objectOf(id, "out"), HOURS * 3600),
    ];
    const link = yield* objects.link("GET", objectOf(id, "start"), JOIN_MINUTES * 60);
    const from = yield* objects.link("GET", objectOf(id, "relay.gz"), JOIN_MINUTES * 60);
    yield* objects.write(objectOf(id, "relay.gz"), new Uint8Array(NodeZlib.gzipSync(program, { level: 9 })));
    // Without it, the other side knows that the session is over, or that the code was used.
    yield* objects.write(objectOf(id, "in"), "0\n");
    const first = [FORMAT, until, joinUntil, ...links, goal, publicOf(privateKey), ""].join("\n");
    yield* objects.write(objectOf(id, "start"), seal({ id, secret }, 0, first, "start"));
    const before = yield* alone(
      name,
      Effect.gen(function* () {
        const old = readText(current(name));
        const oldFolder = old ? NodePath.join(place(name), old) : undefined;
        // A damaged one must not be in the way.
        const isWhole = oldFolder !== undefined && loadIfWhole(oldFolder) !== undefined;
        if (isWhole) yield* close(oldFolder);
        const session = isWhole ? loadFrom(oldFolder) : undefined;
        // A deleted workspace can have had the same name.
        const mine = session !== undefined && idOf(session.workspace) === idOf(owner) ? session : undefined;
        const refused = mine === undefined ? [] : refusedIn(mine);
        // All that had no answer yet when it ended are in these.
        const before = (mine?.steps.length ? mine.steps.slice(-MOST) : (mine?.before ?? [])).map(
          ({ n, command, thread, decision = "unknown" as const, code, output }) => ({
            command,
            decision,
            ...(n === undefined ? {} : { n }),
            ...(thread === undefined ? {} : { thread }),
            ...(code === undefined ? {} : { code }),
            ...(output === undefined ? {} : { output }),
          }),
        );
        const folder = NodePath.join(place(name), id);
        NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
        writeOnce(NodePath.join(folder, "session.json"), { id, most: MOST, workspace: owner, goal, until, ...(before.length > 0 && { before }), ...(refused.length > 0 && { refused }) });
        const key = privateKey.export({ format: "pem", type: "pkcs8" });
        writeOnce(NodePath.join(folder, "pairing.json"), { secret, key, until: joinUntil });
        NodeFS.writeFileSync(`${current(name)}.next`, id, { flush: true });
        NodeFS.renameSync(`${current(name)}.next`, current(name));
        return before;
      }),
    );
    return {
      id,
      line: lineFor(program, from, link),
      code: `${code.slice(0, 5)}-${code.slice(5)}`,
      minutes: JOIN_MINUTES,
      hours: HOURS,
      /** The last commands before this of which nobody knows whether they ran. */
      unknown: before.filter(({ decision }) => decision === "unknown").map(({ command }) => command),
    };
  });

  /**
   * The session that an agent of this workspace can use. "away" if the bucket cannot tell whose it is. To only look
   * back, one from before the workspace started again counts too.
   */
  const find = Effect.fn("relay.find")(function* (name: string, toLookBack = false) {
    const session = load(name);
    const owner = yield* Effect.orElseSucceed(workspace(name), () => "away" as const);
    const isMine =
      session !== undefined &&
      (owner === "away" ||
        owner === session.workspace ||
        (toLookBack && owner !== undefined && idOf(owner) === idOf(session.workspace)));
    if (!isMine)
      return yield* fail(
        `There is no session. Only the user can start one. Tell them how: in a terminal on ${machine}, they run \`roamspace relay ${name} "<what they want done>"\`. That shows one line to paste on the other machine, and a short code to type there. Nothing has to be installed, but that machine needs HTTPS to the user's bucket.`,
      );
    return { session, isAway: owner === "away" };
  });

  /** Without an answer the risk is unknown, and the owner decides as always. */
  const judge = Effect.fn("relay.judge")(function* (name: string, session: Known, { why, command, thread }: Wanted) {
    const earlier = [...session.before, ...session.steps.slice(-20)].map(
      ({ command, decision = "none yet: it runs now, or waits for the person", code, output, ...step }) => ({
        ...("at" in step && step.at !== undefined ? { at: time(step.at * 1000) } : {}),
        command: clip(command, 1000),
        decision,
        code,
        // Never what a command printed, which can try to mislead the reviewer.
        ...((decision === "refused" || decision === "withheld") && output !== undefined ? { said: plain(Buffer.from(output, "base64").toString()) } : {}),
      }),
    );
    const listen = Effect.suspend(() => (thread === undefined ? Effect.succeed([]) : chat(name, thread, MESSAGES))).pipe(
      Effect.tapError((error) => Effect.logInfo("The chat cannot be read", { name, error: error.message.slice(-300) })),
      Effect.orElseSucceed((): ReadonlyArray<Said> => []),
    );
    const said = yield* listen;
    const heard = newest(said);
    const { user, host } = thereOf(session) ?? {};
    const asked = { at: time((session.until - HOURS * 3600) * 1000), text: session.goal };
    const input = { asked, chat: heard, where: { host, user }, earlier, why, command };
    const verdict = yield* review(name, JSON.stringify(input)).pipe(
      Effect.timeout(REVIEW_MS),
      Effect.tapError((error) => Effect.logInfo("The reviewer gave no answer", { name, error: String(error.message).slice(-300) })),
      Effect.orElseSucceed(() => undefined),
    );
    if (verdict === undefined)
      return {
        risk: "unknown" as const,
        fits: "unknown" as const,
        reason: "Not checked, so treat it as high. The reviewer gave no answer. Is Claude Code or Codex signed in, in the workspace?",
      };
    const { risk, reason, ...judged } = verdict;
    // They can have changed their mind there, also just now. So nothing runs by itself if the reviewer did not see their
    // last words, or if they refused the same before.
    const isHeard = heard.some(({ from }) => from === "user") && lastTyped(yield* listen) === lastTyped(said);
    const isRefused = refusedIn(session).includes(command.trim());
    const fits = judged.fits === "yes" && (!isHeard || isRefused) ? "unsure" : judged.fits;
    return {
      risk: fits === "no" ? ("high" as const) : fits === "unsure" && risk === "low" ? ("medium" as const) : risk,
      fits,
      reason: plain(`${NOTES[fits]}${reason}`),
    };
  });

  /** Such a session is closed at once, unless the service stopped just then. */
  const hasStopped = ({ steps }: Known) => steps.some(({ decision }) => decision === "bye");
  /** Whether the owner is there and can get a next command. Writes down what became of those before it. */
  const ready = Effect.fn("relay.ready")(function* (name: string, id: string) {
    const session = load(name);
    const over = fail("The session is over, so this was not sent. Ask the user to start a new one.");
    if (session?.id !== id || !isOpen(session) || (yield* Clock.currentTimeMillis) / 1000 > session.until) return yield* over;
    const joined = yield* join(session);
    if (joined === "away") return yield* fail(AWAY);
    if (joined === "waiting")
      return yield* fail("The user is not there yet. They first paste the line on the other machine, and type the code there.");
    const secret = secretOf(session);
    if (joined === "late" || secret === undefined) {
      yield* close(session.folder);
      return yield* over;
    }
    const got = yield* gather({ ...session, secret });
    if (got === "away") return yield* fail(AWAY);
    if (got.hasLeft || hasStopped(session)) {
      yield* close(session.folder);
      return yield* fail("The user stopped the session, so this was not sent. Ask them to start a new one.");
    }
    return { open: { ...loadFrom(session.folder)!, secret }, n: session.steps.length + 1 };
  });
  /** Waits until there is room for a command. Then this one is the only one that is being checked. */
  const turn = Effect.fn("relay.turn")(function* (name: string, { command, thread }: Wanted) {
    const end = (yield* Clock.currentTimeMillis) + lineMs;
    while (true) {
      const { session: found, isAway } = yield* find(name);
      // That took a while. From here to `checking.add`, nothing comes in between.
      const session = load(name) ?? found;
      const open = openOf(session.steps);
      const same = open.find((step) => step.thread === thread && step.command === command);
      if (same !== undefined)
        return yield* fail(`You already sent this, as #${same.n}, and it has no answer yet. So it was not sent again. Use ${waitFor(same.n)}.`);
      if (isAway) return yield* fail(AWAY);
      const isFull = open.length >= (session.most ?? 1);
      if (!isFull && !checking.has(name)) {
        checking.add(name);
        return session;
      }
      // Their threads may not look for the answers now. Once those are written down, a thread can still get its own.
      if (isFull) {
        yield* alone(name, collect(session.folder)).pipe(
          Effect.catch((error) => (error.isBusy === true ? Effect.void : Effect.fail(error))),
        );
        if (openOf(loadFrom(session.folder)?.steps ?? []).length < open.length) continue;
      }
      if ((yield* Clock.currentTimeMillis) > end) return yield* new RelayError({ detail: IN_LINE, again: true });
      yield* Effect.sleep(LOOK_EVERY);
    }
  });
  const add = Effect.fn("relay.add")(function* (name: string, wanted: Wanted) {
    const session = yield* turn(name, wanted);
    return yield* Effect.ensuring(check(name, session, wanted), Effect.sync(() => checking.delete(name)));
  });
  const check = Effect.fn("relay.check")(function* (name: string, { id, folder }: Known, wanted: Wanted) {
    const { open: known } = yield* alone(name, ready(name, id));
    const { risk, fits, reason } = yield* judge(name, known, wanted);
    const { why, command, thread } = wanted;
    // That took a while, so everything can be different.
    if ((yield* find(name)).isAway) return yield* fail(AWAY);
    return yield* alone(
      name,
      Effect.gen(function* () {
        const { open, n } = yield* ready(name, id);
        const at = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const message = seal(open, n, ["command", at, risk, fits, reason, why, command, ""].join("\n"));
        // First here. `wait` sends it.
        writeOnce(NodePath.join(folder, `${n}.asked.json`), { command, risk, fits, reason, at, message, ...(thread === undefined ? {} : { thread }) });
        return { folder, n, fits };
      }),
    );
  });

  const outcomeOf = (
    { n, command, decision, code = 0, output = "" }: typeof Before.Type | Step,
    about: string,
  ) => {
    const tell = (text: string) => fail(`${about}${text}`);
    const said = Buffer.from(output, "base64").toString();
    switch (decision) {
      case "ran":
        return Effect.succeed({ command, code, output });
      case "withheld":
        return tell(`It ran with exit code ${code}, but the user keeps the output to themselves.${said ? ` They say: "${said}".` : ""}`);
      case "refused":
        return tell(
          `The user refused this, and it did not run. ${said ? `They say: "${said}". Do what they say, and no more than that.` : "Do not try to get the same thing done in another way. Ask the user."}`,
        );
      case "expired":
        return tell("This waited for more than 15 minutes, and did not run. Ask the user.");
      case "bye":
        return tell(
          // Until then, the same text works in a second place.
          n === 1
            ? "The user stopped the session, and this command did not run there. If they had relay open twice, ask them."
            : "The user stopped the session. This command did not run.",
        );
      default:
        return tell(
          "The session is over, and there was no answer. The command may have run, and may still run. Do not repeat it. Ask the user to look on the other side.",
        );
    }
  };

  /**
   * Waits for the answer to a command, or gives the one that was there already. Without `asked`, it is about the
   * command of this thread with this number, or its last one. If the user has to hear about it first, this only waits until they are asked there.
   */
  const wait = Effect.fn("relay.wait")(function* (name: string, asked: Target | undefined, { thread, number }: Question, end: number) {
    // Whoever only waits can have been stopped before their own command was written down.
    const aboutThe = ({ command }: { readonly command: string }, when = "") =>
      asked === undefined ? `About ${number === undefined ? "the last command" : `#${number}`}, \`${command}\`${when}: ` : "";
    let target = asked;
    if (target === undefined) {
      const { session } = yield* find(name, true);
      const isIt = (step: { readonly thread?: string; readonly n?: number }) => isOf(step, thread) && (number === undefined || step.n === number);
      const last = session.steps.findLast(isIt);
      if (last === undefined) {
        const before = session.before.findLast(isIt);
        return yield* before === undefined
          ? fail(`This thread asked ${number === undefined ? "nothing" : `no #${number}`} in this session. If it sent a command before that, ask the user whether it ran.`)
          : outcomeOf(before, aboutThe(before, ", in a session before this one"));
      }
      target = { folder: session.folder, n: last.n };
    }
    const { folder, n } = target;
    /** Only for who asked it just now: after that they know. */
    const isNew = target.fits !== undefined;
    let sentAt: number | undefined;
    /** That it runs, or did. Also what the user did not ask for, if they gave Full access. */
    let hasBegun = false;
    let asking: { readonly word: keyof typeof ASKS; readonly at: number } | undefined;
    /** Ends with true if something was written down. */
    const look = Effect.fn("relay.look")(function* (step: Step, now: number) {
      const words = yield* collect(folder);
      if (words === "away") return false;
      const session = loadFrom(folder);
      if (session?.steps[n - 1]?.decision !== undefined || session === undefined) return true;
      const word = words.get(n) ?? "";
      asking = !isAsking(word) ? undefined : asking?.word === word ? asking : { word, at: now };
      hasBegun = word === "runs" || word === "asks-send";
      if (secretOf(session) === undefined || now / 1000 > session.until) return yield* close(folder);
      // The same message again changes nothing, and it may not have got there.
      if (sentAt !== undefined && now - sentAt < SEND_AGAIN_MS) return false;
      const owner = yield* Effect.orElseSucceed(workspace(name), () => "away" as const);
      if (owner === "away") return false;
      if (owner !== session.workspace || load(name)?.id !== session.id) return yield* close(folder);
      const message = openOf(session.steps).map(({ message }) => message).join("");
      if ((yield* Effect.result(objects.write(objectOf(session.id, "in"), message)))._tag === "Success") sentAt = now;
      return false;
    });
    while (true) {
      const step = loadFrom(folder)?.steps[n - 1];
      if (step === undefined)
        return yield* fail(REPLACED);
      // What is written down counts, whoever got it.
      if (step.decision !== undefined) return yield* outcomeOf(step, aboutThe(step));
      const now = yield* Clock.currentTimeMillis;
      const isDone = yield* Effect.catch(alone(name, look(step, now)), (error) =>
        error.isBusy === true ? Effect.succeed(false) : Effect.fail(error),
      );
      if (isDone) continue;
      const needsApproval = step.fits !== undefined && step.fits !== "yes" && !hasBegun;
      const waits = { step: `${NodePath.basename(folder)}/${n}`, tellUser: isNew && needsApproval };
      if (waits.tellUser && sentAt !== undefined && (asking?.word === "asks-run" || now - sentAt >= HEAR_MS))
        return yield* new RelayError({
          detail: `This ${step.fits === "unknown" ? "could not be compared with what the user asked" : "may not be what the user asked for"}, so it needs their approval${whereOf(folder)}. It waits for them there. Tell the user that now, before you wait: which command, what it does, and why you need it. Then go on with ${waitFor(n)}. Do not ask for the same in other words.`,
          waits,
        });
      // They may not look there, and only the chat reaches them. Once for each question.
      if (
        asking !== undefined &&
        now - asking.at >= tellAfterMs &&
        !(asking.word === "asks-run" && needsApproval) &&
        writeOnce(NodePath.join(folder, `${n}.${asking.word}`), now)
      )
        return yield* new RelayError({
          detail: `#${n}${whereOf(folder)} waits for the user: they have to ${ASKS[asking.word]}. Tell them that now, with the number and what the command does. Then go on with ${waitFor(n)}.`,
          waits: { ...waits, tellUser: true },
        });
      if (now > end)
        return yield* new RelayError({
          detail: `${aboutThe(step)}No answer yet. ${sentAt !== undefined ? "The user may still have to decide, or the command runs" : "The storage cannot be reached now, so nobody here knows whether the user saw it or ran it"}.${needsApproval ? ` It needs their approval${whereOf(folder)}. Tell them, if you did not yet.` : ""} Go on with ${waitFor(n)}.`,
          waits,
        });
      yield* Effect.sleep(LOOK_EVERY);
    }
  });

  /** The command that someone waits for, also if the owner started another session since. */
  const targetOf = Effect.fn("relay.targetOf")(function* (name: string, step: string) {
    const { session } = yield* find(name, true);
    const [id, n] = step.split("/") as [string, string];
    const folder = NodePath.join(place(name), id);
    const asked = loadIfWhole(folder);
    // A deleted workspace can have had the same name.
    if (asked === undefined || idOf(asked.workspace) !== idOf(session.workspace)) return yield* fail(REPLACED);
    return { folder, n: Number(n) };
  });
  const whereOf = (folder: string) => {
    const there = read(NodePath.join(folder, "there.json"), There);
    return there === undefined ? "" : ` on ${there.host}`;
  };

  const list = (folder: string) => (NodeFS.existsSync(folder) ? NodeFS.readdirSync(folder) : []);
  const sessionsOf = (name: string) => list(place(name)).filter((entry) => /^[0-9a-f]{16}$/u.test(entry));
  const tidyOne = Effect.fn("relay.tidyOne")(function* (name: string, id: string) {
    const folder = NodePath.join(place(name), id);
    const isLatest = readText(current(name)) === id;
    const session = loadIfWhole(folder);
    const now = yield* Clock.currentTimeMillis;
    if (isLatest) {
      // The owner replaces a damaged one.
      if (session === undefined || NodeFS.existsSync(NodePath.join(folder, "swept"))) return;
      if (isOpen(session) && !hasStopped(session) && now / 1000 < session.until) {
        const owner = yield* Effect.orElseSucceed(workspace(name), () => session.workspace);
        if (owner === session.workspace && (yield* join(session)) !== "late") {
          const secret = secretOf(session);
          // Maybe nobody waits for an answer, and then nobody else sees that they stopped.
          const got = secret === undefined ? "away" : yield* gather({ ...session, secret });
          if (got === "away" || !got.hasLeft) return;
        }
      }
    }
    if (session !== undefined && !(yield* close(folder))) return;
    // The other side can still write until its link ends. Then this looks once more.
    if (session !== undefined && now / 1000 < session.until + 60) return;
    if (!(yield* clear(id))) return;
    if (isLatest) return NodeFS.writeFileSync(NodePath.join(folder, "swept"), "");
    NodeFS.rmSync(folder, { recursive: true, force: true });
  });

  return {
    start,
    /**
     * Waits until the owner typed the code, so that nobody else can use it after them. Gives where commands go, or
     * undefined if this session is over.
     */
    joined: Effect.fn("relay.joined")(function* (name: string, id: string) {
      while (true) {
        const look = Effect.gen(function* () {
          const session = loadFrom(NodePath.join(place(name), id));
          if (session === undefined || !isOpen(session)) return undefined;
          const state = yield* join(session);
          return state === "done" ? thereOf(session) : state === "late" ? undefined : state;
        });
        const found = yield* Effect.catch(alone(name, look), (error) =>
          error.isBusy === true ? Effect.succeed("waiting" as const) : Effect.fail(error),
        );
        if (typeof found !== "string") return found;
        yield* Effect.sleep("2 seconds");
      }
    }),
    /** Ends sessions that are over, and removes all but the latest of each workspace. */
    tidy: Effect.gen(function* () {
      for (const name of yield* Effect.sync(() => list(root)))
        yield* Effect.gen(function* () {
          for (const id of sessionsOf(name))
            yield* Effect.catchCause(alone(name, tidyOne(name, id)), (cause) => Effect.logWarning(cause, { name }));
          if (list(place(name)).length === 0) NodeFS.rmdirSync(place(name));
        }).pipe(Effect.catchCause((cause) => Effect.logWarning(cause, { name })));
    }),
    /** For a workspace that was deleted. Leaves only what `tidy` needs to clean up the bucket. */
    forget: Effect.fn("relay.forget")(function* (name: string) {
      if (!NodeFS.existsSync(place(name))) return;
      yield* alone(
        name,
        Effect.gen(function* () {
          NodeFS.rmSync(current(name), { force: true });
          for (const id of sessionsOf(name)) {
            const folder = NodePath.join(place(name), id);
            const session = loadIfWhole(folder);
            for (const file of list(folder)) if (file !== "cleared") NodeFS.rmSync(NodePath.join(folder, file));
            if (session !== undefined)
              writeOnce(NodePath.join(folder, "session.json"), { id, workspace: "", goal: "", until: session.until });
            yield* clear(id);
          }
        }),
      );
    }),
    /** The latest session of a workspace, for its owner. */
    history: Effect.fn("relay.history")(function* (name: string) {
      const read = Effect.try({
        try: () => load(name),
        catch: (cause) => new RelayError({ detail: `What is kept of the latest session cannot be read: ${(cause as Error).message}` }),
      });
      const session = yield* read;
      if (session === undefined) return undefined;
      // An answer can be there that no agent waited for.
      const state = yield* Effect.orElseSucceed(alone(name, collect(session.folder)), () => "away");
      const known = (yield* read)!;
      return { ...known, there: thereOf(known), isAway: state === "away" };
    }),
    /** Where commands go, for an agent. Undefined without a session. */
    about: (name: string) =>
      Effect.map(find(name), ({ session }) => {
        const there = thereOf(session);
        const until = `${time(session.until * 1000).slice(11, 16)} UTC`;
        if (!isOpen(session) || hasStopped(session)) return undefined;
        if (there === undefined)
          return "The user started a session. As far as this machine knows, they still have to type the code on the other machine.";
        return `Commands with \`away --relay\` run as ${there.user} on ${there.host}, ${there.limit} seconds each at most, until ${until}. ${session.most === undefined ? "One runs" : `Up to ${session.most} run`} at a time.`;
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined))),
    /** Asks for a command, or without one waits on for the answer to one of this thread. */
    answer: (
      name: string,
      question: Question & { readonly why?: string; readonly command?: string; readonly step?: string },
      reply: (answer: Answer) => Effect.Effect<void>,
    ) =>
      Effect.gen(function* () {
        const end = (yield* Clock.currentTimeMillis) + waitMs;
        yield* reply({ state: "working" });
        let asked = question.step === undefined ? undefined : yield* targetOf(name, question.step);
        if (question.command !== undefined) {
          const why = plain(question.why ?? "");
          if (why === "") return yield* fail("Say why. The user sees that.");
          const { command, thread } = question;
          asked = yield* add(name, { why, command, ...(thread === undefined ? {} : { thread }) });
          // Not the score: an agent that sees it can look for words that make it lower.
          yield* reply({ state: "working", text: `This is #${asked.n}. The user may have to look at it.` });
        }
        yield* reply({ state: "done", relay: yield* wait(name, asked, question, end) });
      }).pipe(
        Effect.catch((error) =>
          reply({
            state: "refused",
            text: error.message,
            ...(error.waits === undefined ? {} : { waits: error.waits }),
            ...(error.again === undefined ? {} : { again: error.again }),
          }),
        ),
        // Whoever asked waits for an answer, also after a mistake in here.
        Effect.catchCause((cause) =>
          Effect.andThen(
            Effect.logWarning(cause, { name }),
            reply({ state: "failed", text: "The service could not answer. The owner's log says why." }),
          ),
        ),
      ),
  };
};
