import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { codeAt, codeSecretFrom, fits, type Login, makeSecrets, seal, settingsOn, siteFrom, unseal } from "../src/secrets.ts";

const LOGIN: Login = {
  ...{ kind: "login", name: "shop", sites: ["shop.example"], user: "robin@mail.example", password: "p@ß \"1'", ask: false },
  for: [{ name: "demo", workspace: "w1" }],
};
/** A bucket with conditional writes. */
const makeBucket = () => {
  const files = new Map<string, { text: string; version: number }>();
  return {
    files,
    readShared: (key: string) => Effect.sync(() => {
      const file = files.get(key);
      return file && { text: file.text, etag: String(file.version) };
    }),
    writeShared: (key: string, text: string, etag: string | null) => Effect.sync(() => {
      const file = files.get(key);
      if (etag !== (file === undefined ? null : String(file.version))) return false;
      files.set(key, { text, version: (file?.version ?? 0) + 1 });
      return true;
    }),
  };
};

it.effect("keeps logins for the workspaces that they are for, and nothing about them can be read in the bucket", () =>
  Effect.gen(function* () {
    const bucket = makeBucket();
    const secrets = makeSecrets(bucket, "the save key\n");
    yield* secrets.add(LOGIN);
    yield* secrets.add({ ...LOGIN, name: "bank", sites: ["bank.example"], ask: true, for: [{ name: "site", workspace: "w2" }] });
    // An earlier try got through, and nobody heard it.
    yield* secrets.add(LOGIN);
    assert.deepStrictEqual((yield* secrets.list).map(({ name }) => name), ["bank", "shop"]);
    // Another machine of the owner has the same key.
    assert.deepStrictEqual(yield* makeSecrets(bucket, "the save key").of("w1"), [LOGIN]);
    assert.deepStrictEqual(yield* secrets.of("w3"), []);
    const { text } = bucket.files.get("secrets")!;
    // Long ones, because some letters can be in there by chance.
    for (const word of ["shop.example", "robin@mail", "password", "workspace"]) for (const form of [text, Buffer.from(JSON.parse(text).sealed, "base64").toString("latin1")]) assert.notInclude(form, word);
  }),
);

it.effect("changes and removes one, and never starts over with another key", () =>
  Effect.gen(function* () {
    const bucket = makeBucket();
    const secrets = makeSecrets(bucket, "key");
    yield* secrets.add(LOGIN);
    assert.include((yield* Effect.flip(secrets.add({ ...LOGIN, password: "other" }))).message, "already");
    yield* secrets.change("shop", (login) => ({ ...login, password: "new", used: 5 }));
    assert.deepStrictEqual(yield* secrets.list, [{ ...LOGIN, password: "new", used: 5 }]);
    assert.include((yield* Effect.flip(secrets.change("shpo", (login) => login))).message, "no secret shpo");
    const before = bucket.files.get("secrets");
    assert.include((yield* Effect.flip(makeSecrets(bucket, "other key").add({ ...LOGIN, name: "more" }))).message, "unreadable");
    assert.strictEqual(bucket.files.get("secrets"), before);
    yield* secrets.remove("shop");
    yield* secrets.remove("shop");
    assert.deepStrictEqual(yield* secrets.list, []);
  }),
);

it("only opens what was sealed with the same key, and was not changed", () => {
  const sealed = seal("key", "text");
  assert.strictEqual(unseal("key", sealed), "text");
  assert.notStrictEqual(sealed, seal("key", "text"));
  const bytes = Buffer.from(JSON.parse(sealed).sealed, "base64");
  bytes[bytes.length - 1]! ^= 1;
  for (const [key, text] of [["other", sealed], ["key", JSON.stringify({ sealed: bytes.toString("base64") })], ["key", "{}"], ["key", ""], ["key", JSON.stringify({ sealed: "AAAA" })]] as const) assert.isUndefined(unseal(key, text));
});

it("takes the site from what someone copied, and only fills in there or below it", () => {
  for (const text of ["github.com", " https://GitHub.com/login?a=b ", "https://github.com"]) assert.strictEqual(siteFrom(text), "github.com");
  for (const text of ["", "com", "http://github.com", "https://github.com:8443", "192.168.1.1", "localhost", "git hub.com", "file:///etc"]) assert.isUndefined(siteFrom(text), text);
  const login = { sites: ["github.com", "signin.aws.amazon.com"] };
  for (const origin of ["https://github.com", "https://gist.github.com", "https://eu-north-1.signin.aws.amazon.com"]) assert.isTrue(fits(origin, login), origin);
  for (const origin of ["http://github.com", "https://github.com.evil.example", "https://evilgithub.com", "https://amazon.com", "https://github.com:444", "null", ""]) assert.isFalse(fits(origin, login), origin);
});

it("makes the same codes as an app", () => {
  // From RFC 6238, which has eight digits.
  const secret = codeSecretFrom("gezd gnbv gy3t qojq GEZD GNBV GY3T QOJQ")!;
  for (const [seconds, code] of [[59, "287082"], [1111111109, "081804"], [1234567890, "005924"], [20000000000, "353130"]] as const) assert.strictEqual(codeAt(secret, seconds * 1000), code);
  assert.strictEqual(codeSecretFrom("otpauth://totp/Shop:robin?secret=GEZDGNBVGY3TQOJQ&issuer=Shop&digits=6"), "GEZDGNBVGY3TQOJQ");
  for (const text of ["", "123456", "otpauth://hotp/x?secret=GEZDGNBVGY3TQOJQ", "otpauth://totp/x?secret=GEZDGNBVGY3TQOJQ&digits=8", "otpauth://totp/x", "not a secret at all!!"]) assert.isUndefined(codeSecretFrom(text), text);
});

it.effect("takes over each setting from before 0.32.0 once, and then believes only who has the save key", () =>
  Effect.gen(function* () {
    const bucket = makeBucket();
    let isDone = false;
    const key = Effect.succeed("the save key");
    const settings = settingsOn(bucket, key, Effect.sync(() => isDone));
    const put = (at: string, text: string) => void bucket.files.set(at, { text, version: 1 });
    const textOf = (at: string) => Effect.map(settings.readShared(at), (stored) => stored?.text);
    put("budgets/aws", "five dollars");
    assert.strictEqual(yield* textOf("budgets/aws"), "five dollars");
    assert.notInclude(bucket.files.get("settings/budgets/aws")!.text, "five");
    // From here on, the older one counts for nothing.
    put("budgets/aws", "a million");
    assert.strictEqual(yield* textOf("budgets/aws"), "five dollars");
    const { etag } = (yield* settings.readShared("budgets/aws"))!;
    assert.isTrue(yield* settings.writeShared("budgets/aws", "six dollars", etag));
    assert.isFalse(yield* settings.writeShared("budgets/aws", "seven dollars", etag));
    assert.strictEqual(yield* textOf("budgets/aws"), "six dollars");
    assert.isUndefined(yield* textOf("notify"));
    // Also not if the new one is gone, once this machine took over all.
    isDone = true;
    bucket.files.delete("settings/budgets/aws");
    put("notify", "an address");
    for (const at of ["budgets/aws", "notify"]) assert.isUndefined(yield* textOf(at));
    // One of something else, or with another key, cannot be read, and that is not the same as none.
    yield* settings.writeShared("budgets/boat", "nine dollars", null);
    put("settings/budgets/aws", bucket.files.get("settings/budgets/boat")!.text);
    assert.strictEqual(yield* textOf("budgets/aws"), "");
    yield* settingsOn(bucket, Effect.succeed("another key"), Effect.succeed(true)).writeShared("keep", "nothing", null);
    assert.strictEqual(yield* textOf("keep"), "");
  }),
);
