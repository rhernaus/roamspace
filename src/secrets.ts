/**
 * The logins and keys that the owner saved for agents. One object in the bucket for all machines, which is encrypted as a whole: also names and
 * sites are nobody's business there. It is never a file in a workspace, so it is not in saves either. A login only goes to the
 * extension that fills it in (image/sign-in.js), and no command or answer has its password. A key goes to one command (image/saves.mjs).
 */
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { StorageUnavailableError } from "./Records.ts";
import { makeShared, type SharedRecords } from "./shared.ts";

/** A new workspace with an old name is another one. */
const Whose = Schema.Struct({ name: Schema.NonEmptyString, workspace: Schema.NonEmptyString });

const Passkey = Schema.Struct({
  id: Schema.NonEmptyString,
  /** PKCS 8, in base64url like the rest. */
  key: Schema.NonEmptyString,
  /** The website that it is for, in its own words. */
  rp: Schema.NonEmptyString,
  /** What the website calls the account. It wants that back. */
  user: Schema.String,
});
export type Passkey = typeof Passkey.Type;
const Login = Schema.Struct({
  kind: Schema.Literal("login"),
  name: Schema.NonEmptyString,
  /** Hosts, such as `github.com`. Those below it fit too. */
  sites: Schema.Array(Schema.NonEmptyString),
  user: Schema.String,
  /** Without one, it only has a passkey. */
  password: Schema.optionalKey(Schema.NonEmptyString),
  /** What an app makes codes from, in base32. */
  code: Schema.optionalKey(Schema.NonEmptyString),
  /** A third field that some sites have, such as AWS. */
  account: Schema.optionalKey(Schema.NonEmptyString),
  /** One of its own, that a website made for the agents. Only the service has the private key: see src/passkeys.ts. */
  passkey: Schema.optionalKey(Passkey),
  /** The user approves each time. */
  ask: Schema.Boolean,
  for: Schema.Array(Whose),
  /** In milliseconds since 1970. */
  used: Schema.optionalKey(Schema.Finite),
});
export type Login = typeof Login.Type;
/** For a command, such as an API key or a token. */
const Value = Schema.Struct({
  kind: Schema.Literal("value"),
  name: Schema.NonEmptyString,
  /** The variable that the command gets it in. */
  env: Schema.NonEmptyString,
  value: Schema.NonEmptyString,
  /** The variable has the path of a file with it, as for the JSON of a service account. */
  file: Schema.Boolean,
  for: Schema.Array(Whose),
  used: Schema.optionalKey(Schema.Finite),
});
export type Value = typeof Value.Type;
const Secret = Schema.Union([Login, Value]);
export type Secret = typeof Secret.Type;
const Store = Schema.Struct({ secrets: Schema.Array(Secret) });
export const isLogin = (one: Secret): one is Login => one.kind === "login";
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/u;

export class SecretsError extends Schema.TaggedError<SecretsError>()("SecretsError", {
  detail: Schema.String,
  /** The answer is no. Otherwise it is not known whether the change was made. */
  refused: Schema.Boolean,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}
const refuse = (detail: string) => new SecretsError({ detail, refused: true });

/** What is encrypted with a key made from the save key. In `aboutOf`, so that nobody can put one of them in the place of another. */
type Purpose = "secrets" | "lending" | "moved" | `settings ${string}`;
const aboutOf = (purpose: Purpose) => Buffer.from(`roamspace ${purpose} 1`);
const keyFrom = (saveKey: string, purpose: Purpose) => NodeCrypto.createHmac("sha256", saveKey.trim()).update(purpose).digest();

export const seal = (saveKey: string, text: string, purpose: Purpose = "secrets") => {
  const nonce = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", keyFrom(saveKey, purpose), nonce).setAAD(aboutOf(purpose));
  const sealed = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return JSON.stringify({ sealed: Buffer.concat([nonce, cipher.getAuthTag(), sealed]).toString("base64") });
};
/** Undefined if it was made with another key, or changed since. */
export const unseal = (saveKey: string, text: string, purpose: Purpose = "secrets"): string | undefined => {
  try {
    const all = Buffer.from(JSON.parse(text).sealed, "base64");
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", keyFrom(saveKey, purpose), all.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(aboutOf(purpose)).setAuthTag(all.subarray(12, 28));
    return decipher.update(all.subarray(28), undefined, "utf8") + decipher.final("utf8");
  } catch {
    return undefined;
  }
};

/** Objects that only the owner's machines can read or write. What cannot be opened is no JSON, so nobody writes over it. */
export const sealed = (records: SharedRecords, saveKey: Effect.Effect<string, StorageUnavailableError>, purpose: Purpose): SharedRecords => ({
  readShared: (key) => Effect.flatMap(saveKey, (own) => Effect.map(records.readShared(key), (stored) => stored && { ...stored, text: unseal(own, stored.text, purpose) ?? "" })),
  writeShared: (key, text, etag) => Effect.flatMap(saveKey, (own) => records.writeShared(key, seal(own, text, purpose), etag)),
});

/**
 * What the owner chose for all machines, such as budgets. Up to 0.31.0, it was not encrypted, and whoever could write in the bucket could change it.
 * Each of those is taken over once: `isDone` says that this machine, or the one that added it, did that for all. After that, the older ones count
 * for nothing, also if someone deletes the new ones.
 */
export const settingsOn = (records: SharedRecords, saveKey: Effect.Effect<string, StorageUnavailableError>, isDone: Effect.Effect<boolean>): SharedRecords => {
  const own = (key: string) => sealed(records, saveKey, `settings ${key}`);
  const at = (key: string) => `settings/${key}`;
  const readShared: SharedRecords["readShared"] = Effect.fnUntraced(function* (key) {
    const stored = yield* own(key).readShared(at(key));
    if (stored !== undefined || (yield* isDone)) return stored;
    const before = yield* records.readShared(key);
    if (before === undefined) return undefined;
    // Another machine can be first. Then that one counts.
    yield* own(key).writeShared(at(key), before.text, null);
    return yield* own(key).readShared(at(key));
  });
  return { readShared, writeShared: (key, text, etag) => own(key).writeShared(at(key), text, etag) };
};

/** The host of what someone typed or copied, such as `https://github.com/login`. Undefined if it is none. */
export const siteFrom = (text: string): string | undefined => {
  try {
    const { protocol, hostname, port } = new URL(/^[a-z]+:\/\//iu.test(text.trim()) ? text.trim() : `https://${text.trim()}`);
    // Not an address of numbers, and not a whole ending such as `com`.
    return protocol === "https:" && port === "" && /^(?=.*[a-z])[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(hostname) ? hostname : undefined;
  } catch {
    return undefined;
  }
};
/** `origin` is what the browser says, such as `https://gist.github.com`. */
export const fits = (origin: string, { sites }: Pick<Login, "sites">) => {
  const host = siteFrom(origin);
  return host !== undefined && sites.some((site) => host === site || host.endsWith(`.${site}`));
};

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** The secret from what a site shows beside its QR code, or from the address in that code. Undefined if codes cannot be made from it. */
export const codeSecretFrom = (text: string): string | undefined => {
  let secret = text;
  if (/^otpauth:/iu.test(text.trim())) {
    try {
      const { host, searchParams } = new URL(text.trim());
      // Others are rare, and would give codes that never work.
      if (host !== "totp" || !["SHA1", null].includes(searchParams.get("algorithm")) || !["6", null].includes(searchParams.get("digits")) || !["30", null].includes(searchParams.get("period"))) return undefined;
      secret = searchParams.get("secret") ?? "";
    } catch {
      return undefined;
    }
  }
  secret = secret.replace(/[\s-]/gu, "").replace(/=+$/u, "").toUpperCase();
  return /^[A-Z2-7]{16,}$/u.test(secret) ? secret : undefined;
};
/** RFC 6238, as every app for codes. */
export const codeAt = (secret: string, now: number): string => {
  const bits = [...secret].map((sign) => BASE32.indexOf(sign).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/gu)!.map((byte) => Number.parseInt(byte, 2)));
  const count = Buffer.alloc(8);
  count.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const hash = NodeCrypto.createHmac("sha1", key).update(count).digest();
  return String((hash.readUInt32BE(hash.at(-1)! & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
};

const isSame = (one: Secret, other: Secret) => JSON.stringify(one) === JSON.stringify(other);
/** In the order of the schema, so that two can be compared. */
const tidy = (secret: Secret) => Schema.decodeUnknownSync(Secret)(secret);

export const makeSecrets = (records: SharedRecords, saveKey: string) => {
  const store = makeShared({
    records: sealed(records, Effect.succeed(saveKey), "secrets"),
    key: "secrets",
    what: "list of secrets",
    schema: Store,
    empty: { secrets: [] },
    failed: (detail, refused, cause) => new SecretsError({ detail, refused, cause }),
  });
  const list = Effect.map(store.read, ({ secrets }) => secrets);
  const unknown = (name: string) => refuse(`There is no secret ${name}. See \`roamspace secret list\`.`);
  return {
    list,
    /** Those that agents in this workspace may use. */
    of: (workspace: string) => Effect.map(list, (all) => all.filter((one) => one.for.some((whose) => whose.workspace === workspace))),
    add: (given: Secret) => {
      const secret = tidy(given);
      return store.change((value) => {
        const known = value.secrets.find(({ name }) => name === secret.name);
        if (known === undefined) return Effect.succeed({ secrets: [...value.secrets, secret].sort((a, b) => a.name.localeCompare(b.name)) });
        // An earlier try got through.
        return isSame(known, secret) ? Effect.succeed(value) : Effect.fail(refuse(`There is a secret ${secret.name} already. Use \`roamspace secret change ${secret.name}\`, or choose another name.`));
      });
    },
    change: (name: string, next: (secret: Secret) => Secret) =>
      store.change((value) => {
        const known = value.secrets.find((one) => one.name === name);
        if (known === undefined) return Effect.fail(unknown(name));
        const changed = tidy(next(known));
        return Effect.succeed(isSame(known, changed) ? value : { secrets: value.secrets.map((one) => (one === known ? changed : one)) });
      }),
    /** The same if it is gone already: an earlier try can have got through. */
    remove: (name: string) =>
      store.change((value) => Effect.succeed(value.secrets.some((one) => one.name === name) ? { secrets: value.secrets.filter((one) => one.name !== name) } : value)),
  };
};
export type Secrets = ReturnType<typeof makeSecrets>;
