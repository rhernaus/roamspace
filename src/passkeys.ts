/**
 * Makes a passkey for a website, and signs in with it. The browser in the workspace only passes on what the website asks, and gets back what
 * it may see. So nobody there can take the private key. WebAuthn level 3, as passkeys that an app keeps have it: no counter, and nothing about
 * who made it.
 */
import * as NodeCrypto from "node:crypto";

import * as Schema from "effect/Schema";

import { type Passkey, siteFrom } from "./secrets.ts";

/** What Chrome gives an extension: the options of the website, and where it really is. */
const Common = {
  challenge: Schema.NonEmptyString,
  extensions: Schema.Struct({
    remoteDesktopClientOverride: Schema.Struct({ origin: Schema.String, sameOriginWithAncestors: Schema.Boolean }),
    credProps: Schema.optionalKey(Schema.Boolean),
  }),
};
const Descriptors = Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String })));
const Create = Schema.Struct({
  ...Common,
  rp: Schema.Struct({ id: Schema.optionalKey(Schema.String) }),
  user: Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String) }),
  pubKeyCredParams: Schema.Array(Schema.Struct({ alg: Schema.Finite })),
  excludeCredentials: Descriptors,
});
const Get = Schema.Struct({ ...Common, rpId: Schema.optionalKey(Schema.String), allowCredentials: Descriptors });
export type Wish = { readonly rp: string; readonly origin: string } & (
  | { readonly op: "create"; readonly options: typeof Create.Type }
  | { readonly op: "get"; readonly options: typeof Get.Type }
);

/** Undefined if a website may not ask this, or in a way that is not known here. */
export const wishFrom = (op: "create" | "get", details: string): Wish | undefined => {
  try {
    const given = JSON.parse(details);
    const options = op === "create" ? Schema.decodeUnknownSync(Create)(given) : Schema.decodeUnknownSync(Get)(given);
    const { origin, sameOriginWithAncestors } = options.extensions.remoteDesktopClientOverride;
    const host = siteFrom(origin);
    const rp = ("rp" in options ? options.rp.id : options.rpId) ?? host;
    // Chrome looks at this too. A frame of another website could ask in the name of its own.
    if (host === undefined || rp === undefined || siteFrom(rp) !== rp || !(host === rp || host.endsWith(`.${rp}`)) || !sameOriginWithAncestors) return undefined;
    return { op, options, rp, origin } as Wish;
  } catch {
    return undefined;
  }
};

const base64 = (data: Buffer | string) => Buffer.from(data).toString("base64url");
const sha256 = (data: Buffer | string) => NodeCrypto.createHash("sha256").update(data).digest();
/** ECDSA with P-256, which every website with passkeys takes. */
const ES256 = -7;
/** Bits: someone is there, and is who they say, and it is a passkey that is kept in more than one place. */
const FLAGS = 0x01 | 0x04 | 0x08 | 0x10;
const WITH_KEY = 0x40;
const about = (rp: string, flags: number, more = Buffer.alloc(0)) => Buffer.concat([sha256(rp), Buffer.from([flags, 0, 0, 0, 0]), more]);
const client = ({ op, options, origin }: Wish) => Buffer.from(JSON.stringify({ type: `webauthn.${op}`, challenge: options.challenge, origin, crossOrigin: false }));
const answer = (id: string, response: object, results: object) => JSON.stringify({ id, rawId: id, type: "public-key", authenticatorAttachment: "platform", clientExtensionResults: results, response });

/** The few forms of CBOR that this needs. */
const bytes = (data: Buffer) => Buffer.concat([data.length < 24 ? Buffer.from([0x40 | data.length]) : data.length < 256 ? Buffer.from([0x58, data.length]) : Buffer.from([0x59, data.length >> 8, data.length & 255]), data]);
const word = (text: string) => Buffer.concat([Buffer.from([0x60 | text.length]), Buffer.from(text)]);

/** A string says why not. */
export const makePasskey = (wish: Wish & { readonly op: "create" }, known: Passkey | undefined): { readonly passkey: Passkey; readonly answer: string } | string => {
  const { options, rp } = wish;
  if (!options.pubKeyCredParams.some(({ alg }) => alg === ES256)) return `${rp} takes no passkey of the kind that roamspace makes.`;
  if (known !== undefined && options.excludeCredentials?.some(({ id }) => id === known.id)) return `${rp} has the passkey of this login already.`;
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const id = NodeCrypto.randomBytes(16);
  const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]), bytes(Buffer.from(x!, "base64url")), Buffer.from([0x22]), bytes(Buffer.from(y!, "base64url"))]);
  const data = about(rp, FLAGS | WITH_KEY, Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]));
  const attestation = Buffer.concat([Buffer.from([0xa3]), word("fmt"), word("none"), word("attStmt"), Buffer.from([0xa0]), word("authData"), bytes(data)]);
  const spki = publicKey.export({ type: "spki", format: "der" });
  return {
    passkey: { id: base64(id), key: base64(privateKey.export({ type: "pkcs8", format: "der" })), rp, user: options.user.id },
    answer: answer(
      base64(id),
      { clientDataJSON: base64(client(wish)), attestationObject: base64(attestation), authenticatorData: base64(data), publicKey: base64(spki), publicKeyAlgorithm: ES256, transports: ["internal", "hybrid"] },
      options.extensions.credProps === true ? { credProps: { rk: true } } : {},
    ),
  };
};

/** Whether this one can answer what the website asks. */
export const isFor = (wish: Wish & { readonly op: "get" }, { id, rp }: Passkey) =>
  rp === wish.rp && (!wish.options.allowCredentials?.length || wish.options.allowCredentials.some((one) => one.id === id));

export const signWith = (wish: Wish & { readonly op: "get" }, passkey: Passkey) => {
  const [data, said] = [about(passkey.rp, FLAGS), client(wish)];
  const key = NodeCrypto.createPrivateKey({ key: Buffer.from(passkey.key, "base64url"), type: "pkcs8", format: "der" });
  const signature = NodeCrypto.sign("sha256", Buffer.concat([data, sha256(said)]), key);
  return answer(passkey.id, { clientDataJSON: base64(said), authenticatorData: base64(data), signature: base64(signature), userHandle: passkey.user }, {});
};
