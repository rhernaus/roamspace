/**
 * How `away` in a workspace asks the service for something. It writes a small file into a folder that
 * both can reach. The answer comes in a second folder that the workspace can only read, so nothing in a
 * workspace decides where the service writes.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { Offer } from "./clouds.ts";
import { ENV_NAME } from "./secrets.ts";
import { THREAD_ID } from "./t3.ts";

/** Where the container finds the folders. */
export const ASKS = "/run/away";
/** `away` touches a file in here, named after the machine, while a command runs there. */
export const USED = "used";
/** Beside the answers: files and folders from a save, each in a folder with the name of the question. */
export const RESTORED = "restored";
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

/** What someone calls a save: one line, without signs that hide something on a screen. image/saves.mjs has the same. */
const NOTE = /^(?=.*\S)[^\p{C}\p{Zl}\p{Zp}]{1,200}$/u;

/** The owner has to see exactly what it is, so nothing in it can hide or move something on a screen. */
const Command = Schema.String.check(Schema.isPattern(/^(?=\s*\S)[\n\x20-\x7e]{1,16000}$/u));

const Login = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000)));
const Ask = Schema.Struct({
  at: Schema.Finite,
  /** `borrow` is for a free machine of the owner. It never rents. `overview` is what `roamspace status` says in a workspace, and `update` is its `roamspace update --all`. `restart` names the thread that asks, whose turn ends. */
  ask: Schema.Literals(["status", "rent", "borrow", "stop", "relay", "save", "saves", "missing", "restore", "restored", "restart", "cancel-restart", "overview", "update", "sign-in", "secret-list", "secret-add", "secret-change", "secret-use", "secret-passkey", "passkey"]),
  /** For `sign-in`: the number of the screen of the agent. */
  screen: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 }))),
  /** For `sign-in` and the next ones: the name of a login. */
  secret: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u))),
  /** For `sign-in`: with the password, although there is a passkey. */
  noPasskey: Schema.optionalKey(Schema.Boolean),
  /** For `passkey`: what a website asks in the browser of a screen, as Chrome says it. */
  passkey: Schema.optionalKey(Schema.Struct({ op: Schema.Literals(["create", "get"]), details: Schema.String.check(Schema.isMaxLength(100_000)) })),
  /** For `secret-use`: what one command gets, and what only the one who asked can open the answer with. */
  names: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(40)))),
  key: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
  /** For `secret-add` and `secret-change` of what a command needs: its variable, and if that has the path of a file with it. */
  env: Schema.optionalKey(Schema.String.check(Schema.isPattern(ENV_NAME))),
  file: Schema.optionalKey(Schema.Boolean),
  value: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100_000))),
  /** For `secret-add`: where it is filled in, and if the user approves that each time. */
  site: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
  approve: Schema.optionalKey(Schema.Boolean),
  /** What the user typed on a card. This file is gone within a second or two, and never was on the disk of the workspace. */
  login: Schema.optionalKey(Schema.Struct({ user: Login, password: Login, code: Login, account: Login })),
  /** For `restart`: the whole workspace, and not only T3 Code. */
  all: Schema.optionalKey(Schema.Boolean),
  /** For `update`: then also restart all workspaces. */
  restart: Schema.optionalKey(Schema.Boolean),
  /** For `status`: without sizes and prices, so that nobody waits for a provider. An older `away` does not ask for this. */
  brief: Schema.optionalKey(Schema.Boolean),
  /** A size of a provider, or the name of a machine. */
  size: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.-]{1,40}$/u))),
  /** Also if this workspace has one of that size already. */
  another: Schema.optionalKey(Schema.Boolean),
  hours: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 72 })),
  ),
  /** Only one that has more CPUs left than this. */
  above: Schema.optionalKey(Schema.Int),
  /** For `relay`. Without `command`, it waits on for the answer to one of `thread`: that with `number`, or the last. */
  why: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^(?=.*\S).{1,500}$/su))),
  command: Schema.optionalKey(Command),
  /**
   * The thread of T3 Code that it is for. What the user wrote there says what they want, and what they approved.
   * An older `away` leaves it out when it only waits for an answer.
   */
  thread: Schema.optionalKey(Schema.String.check(Schema.isPattern(THREAD_ID))),
  number: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999_999 }))),
  /** Waits on for this command, as an earlier answer named it. */
  step: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}\/[1-9]\d{0,5}$/u))),
  /** For `saves` and `restore`: a file or folder. */
  path: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\/.{0,4096}$/su))),
  /** For `restore`, instead of `path`: all of these, from one save. */
  paths: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(/^\/.{0,4096}$/su)))),
  /** For `restore` and `missing`: the save that it comes from, or the start of its name. */
  save: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{8,64}$/u))),
  /** For `restore`: only saves until then, in milliseconds. */
  before: Schema.optionalKey(Schema.Finite),
  /** For `save`. */
  note: Schema.optionalKey(Schema.String.check(Schema.isPattern(NOTE))),
  /** For `restored`: the question whose files are copied. */
  id: Schema.optionalKey(Schema.String.check(Schema.isPattern(ID))),
});
export type Ask = typeof Ask.Type;
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Ask));

/** What `away` prints from. An older one ignores what it does not know. */
export interface Answer {
  /** `working` is followed by one of the others. */
  readonly state: "done" | "working" | "ready" | "refused" | "failed";
  readonly text?: string;
  /** For `passkey`: what the website gets. */
  readonly passkey?: string;
  /** For `secret-use`: the variables, sealed with the key of the question. */
  readonly sealed?: string;
  /** What a command printed on the machine that only the owner can reach, in base64. */
  readonly relay?: { readonly command: string; readonly code: number; readonly output: string };
  /** With `refused`: there is no answer yet, and this is what to ask for. */
  readonly waits?: {
    readonly step: string;
    /** The user has to hear that this needs their approval, so nobody waits before they do. */
    readonly tellUser: boolean;
  };
  /** For `restart`: the whole workspace does, also if someone only asked for T3 Code. */
  readonly whole?: boolean;
  /** With `refused`: nothing was sent, because others were first. The same question can be asked again. */
  readonly again?: boolean;
  readonly saved?: { readonly until: number; readonly save?: string; readonly note?: string };
  /** `id` is the folder in `RESTORED`, and `name` what is in it. Empty for `paths`: then it has the folders of the save itself. */
  readonly restored?: {
    readonly id: string;
    readonly name: string;
    readonly kind: string;
    readonly save: string;
    readonly at: number;
  };
  readonly history?: {
    readonly kind: string;
    /** Of a file. */
    readonly versions: ReadonlyArray<{ readonly id: string; readonly at: number; readonly size: number; readonly note?: string }>;
    /** Of anything else: some of the saves that can have it. */
    readonly saves: ReadonlyArray<{ readonly id: string; readonly at: number; readonly note?: string }>;
    readonly more: boolean;
  };
  readonly status?: {
    readonly machine: string;
    /** The extra machines of this workspace. */
    readonly used: ReadonlyArray<{
      readonly label: string;
      /** The owner's own, so it is also in `own`. */
      readonly isOwn: boolean;
      readonly text: string;
    }>;
    /** Why agents may not rent, or null if they may. */
    readonly closed: string | null;
    /** All where agents can rent. Those without `month` have no budget for this workspace. */
    readonly providers: ReadonlyArray<{
      readonly cloud: string;
      /** Without this, it does not answer now. A brief answer always has it, because it asks no provider. */
      readonly currency?: string;
      /** Why it does not. */
      readonly problem?: string;
      /** In millionths of the currency. */
      readonly left?: number;
      readonly month?: number;
      readonly hours?: number;
      /** Empty in a brief answer. */
      readonly offers: ReadonlyArray<Offer>;
      /** Sizes that the budget does not allow. */
      readonly others?: ReadonlyArray<string>;
      readonly note?: string | null;
    }>;
    /** What all providers together may still cost. */
    readonly total?: { readonly left: number; readonly month: number; readonly currency: string };
    /** The owner's other machines. They are free, and need no budget. */
    readonly own?: ReadonlyArray<Offer>;
    /** Where commands with `--relay` go. */
    readonly relay?: string;
  };
}

const NAME = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/u;
/** `paths` can be many. See image/saves.mjs. */
const LARGEST = 600_000;
/** After this, whoever asked is gone. */
const FRESH_MS = 60_000;
const KEEP_ANSWERS_MS = 3 * 60_000;
/** Each one can lead to requests that cost the owner a little. */
const AT_ONCE = 5;

/** Everything in the first folder can be anything: a link, a pipe that never ends, or a million files. */
const readOne = (file: string): string | undefined => {
  let handle: number | undefined;
  try {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
    handle = NodeFS.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = NodeFS.fstatSync(handle);
    if (!stat.isFile() || stat.size > LARGEST) return undefined;
    const buffer = Buffer.alloc(LARGEST);
    return buffer.toString("utf8", 0, NodeFS.readSync(handle, buffer, 0, LARGEST, 0));
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) NodeFS.closeSync(handle);
  }
};

/** Not a folder with all that is in it: a link could take its place meanwhile. */
const discard = (file: string, isFolder: boolean) => {
  try {
    if (isFolder) NodeFS.rmdirSync(file);
    else NodeFS.unlinkSync(file);
  } catch {}
};

/** A copy takes much shorter. */
const KEEP_RESTORED_MS = 3_600_000;
/** The two folders of one workspace, which only this machine keeps. */
export const makeAsks = (root: string) => {
  const at = (name: string, side: "in" | "out") => NodePath.join(root, name, side);
  return {
    folders: (name: string) => ({ in: at(name, "in"), out: at(name, "out") }),
    /** Before the container starts. What an earlier one left would trouble this one too. */
    prepare: (name: string) =>
      Effect.sync(() => {
        for (const side of ["in", "out"] as const)
          NodeFS.mkdirSync(at(name, side), { recursive: true, mode: 0o700 });
        for (const left of NodeFS.readdirSync(at(name, "in"), { withFileTypes: true }))
          discard(NodePath.join(at(name, "in"), left.name), left.isDirectory());
        // How the last save went, before this start.
        NodeFS.rmSync(NodePath.join(at(name, "out"), "save"), { force: true });
      }),
    /** What came from a save, if nobody said that they copied it. */
    left: (name: string, now: number): Effect.Effect<ReadonlyArray<string>> =>
      Effect.sync(() => {
        const folder = NodePath.join(at(name, "out"), RESTORED);
        try {
          return NodeFS.readdirSync(folder).flatMap((one) => {
            // The moment that it got its name. The other time is from the save.
            const age = now - NodeFS.lstatSync(NodePath.join(folder, one)).ctimeMs;
            return age > KEEP_RESTORED_MS ? [NodePath.join(folder, one)] : [];
          });
        } catch {
          return [];
        }
      }),
    /**
     * Which roamspace runs this workspace, for `image/news.sh`, how its last save went, and what is wrong with the second copy, for
     * `image/health.sh`, and how its Docker is, for `image/doctor.sh` and `image/docker.sh`: `off`, `starting`, `ready`, or else
     * what is wrong. And in which folder T3 Code is, for `image/t3.sh`: empty for the one that the workspace started with.
     */
    tell: (name: string, what: "version" | "save" | "copy" | "docker" | "t3", text: string) =>
      Effect.sync(() => {
        const file = NodePath.join(at(name, "out"), what);
        if (!NodeFS.existsSync(at(name, "out"))) return;
        NodeFS.writeFileSync(`${file}.new`, `${text}\n`);
        NodeFS.renameSync(`${file}.new`, file);
      }),
    /** New questions, once. Null for one that makes no sense. */
    take: (
      name: string,
      now: number,
    ): Effect.Effect<ReadonlyArray<{ readonly id: string; readonly ask: Ask | null }>> =>
      Effect.sync(() => {
        const found: Array<{ id: string; ask: Ask | null }> = [];
        let folder: NodeFS.Dir;
        try {
          folder = NodeFS.opendirSync(at(name, "in"));
        } catch {
          return found;
        }
        try {
          for (let i = 0, entry; i < AT_ONCE && (entry = folder.readSync()) !== null; i += 1) {
            if (entry.name === USED) continue;
            const file = NodePath.join(at(name, "in"), entry.name);
            const id = NAME.exec(entry.name)?.[1];
            // `away` writes under another name first, and that one may still be growing.
            if (entry.name.endsWith(".new") && now - NodeFS.lstatSync(file).mtimeMs < FRESH_MS) continue;
            const text = id === undefined ? undefined : readOne(file);
            discard(file, entry.isDirectory());
            if (id === undefined || text === undefined) continue;
            try {
              const ask = decode(text);
              if (Math.abs(now - ask.at) < FRESH_MS) found.push({ id, ask });
            } catch {
              found.push({ id, ask: null });
            }
          }
        } catch {
        } finally {
          folder.closeSync();
        }
        return found;
      }),
    answer: (name: string, id: string, answer: Answer) =>
      Effect.sync(() => {
        const folder = at(name, "out");
        try {
          for (const old of NodeFS.readdirSync(folder)) {
            if (!/\.(?:json|new)$/u.test(old)) continue; // such as `version`
            const file = NodePath.join(folder, old);
            // This leaves the folder with the connection to a rented machine alone.
            if (Date.now() - NodeFS.statSync(file).mtimeMs > KEEP_ANSWERS_MS) discard(file, false);
          }
          const next = NodePath.join(folder, `${id}.new`);
          NodeFS.writeFileSync(next, JSON.stringify(answer), { mode: 0o600 });
          NodeFS.renameSync(next, NodePath.join(folder, `${id}.json`));
        } catch {}
      }),
  };
};
export type Asks = ReturnType<typeof makeAsks>;
