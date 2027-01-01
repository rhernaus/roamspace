/** The website is a stand-in here, and checks what a website has to check. test/screens.test.ts has a real browser. */
import * as crypto from "node:crypto";

import { assert, it } from "@effect/vitest";

import { isFor, makePasskey, signWith, type Wish, wishFrom } from "../src/passkeys.ts";

const sha256 = (data: Buffer | string) => crypto.createHash("sha256").update(data).digest();
const from = (origin: string, more: object = {}) => ({ extensions: { remoteDesktopClientOverride: { origin, sameOriginWithAncestors: true, ...more } } });
const creation = (origin = "https://login.shop.example", more: object = {}) =>
  JSON.stringify({ challenge: "Y2hhbGxlbmdl", rp: { id: "shop.example", name: "Shop" }, user: { id: "cm9iaW4", name: "robin", displayName: "Robin" }, pubKeyCredParams: [{ type: "public-key", alg: -257 }, { type: "public-key", alg: -7 }], excludeCredentials: [], ...from(origin), ...more });
const request = (origin = "https://login.shop.example", more: object = {}) => JSON.stringify({ challenge: "bmV4dA", rpId: "shop.example", allowCredentials: [], userVerification: "required", ...from(origin), ...more });
const create = (details = creation()) => wishFrom("create", details) as Wish & { op: "create" };
const get = (details = request()) => wishFrom("get", details) as Wish & { op: "get" };

it("makes a passkey, and signs in with it, as a website checks that", () => {
  const made = makePasskey(create(), undefined);
  if (typeof made === "string") return assert.fail(made);
  const registered = JSON.parse(made.answer);
  assert.notInclude(made.answer, made.passkey.key.slice(40, 80));
  const attested = Buffer.from(registered.response.attestationObject, "base64url");
  const data = Buffer.from(registered.response.authenticatorData, "base64url");
  assert.isTrue(attested.subarray(-data.length).equals(data));
  assert.isTrue(data.subarray(0, 32).equals(sha256("shop.example")));
  // The ID, and then the key in COSE: x and y are behind their two bytes for the length.
  assert.strictEqual(data.subarray(55, 71).toString("base64url"), registered.id);
  const cose = data.subarray(71);
  const key = crypto.createPublicKey({ key: Buffer.from(registered.response.publicKey, "base64url"), type: "spki", format: "der" });
  const { x, y } = key.export({ format: "jwk" });
  assert.deepStrictEqual([cose.subarray(10, 42).toString("base64url"), cose.subarray(45, 77).toString("base64url"), cose.length], [x, y, 77]);
  assert.deepStrictEqual(JSON.parse(Buffer.from(registered.response.clientDataJSON, "base64url").toString()), { type: "webauthn.create", challenge: "Y2hhbGxlbmdl", origin: "https://login.shop.example", crossOrigin: false });

  assert.isTrue(isFor(get(), made.passkey));
  const signed = JSON.parse(signWith(get(), made.passkey));
  const [said, about, signature] = ["clientDataJSON", "authenticatorData", "signature"].map((name) => Buffer.from(signed.response[name], "base64url")) as [Buffer, Buffer, Buffer];
  assert.isTrue(crypto.verify("sha256", Buffer.concat([about, sha256(said)]), key, signature));
  assert.deepInclude(JSON.parse(said.toString()), { type: "webauthn.get", challenge: "bmV4dA", origin: "https://login.shop.example" });
  assert.deepStrictEqual([signed.id, signed.response.userHandle, about[32]! & 0x05], [registered.id, "cm9iaW4", 0x05]);
});

it("is only for the website that it was made for", () => {
  const made = makePasskey(create(), undefined);
  if (typeof made === "string") return assert.fail(made);
  assert.isFalse(isFor(get(request("https://other.example", { rpId: "other.example" })), made.passkey));
  assert.isFalse(isFor(get(request(undefined, { allowCredentials: [{ id: "b3RoZXI", type: "public-key" }] })), made.passkey));
  assert.isTrue(isFor(get(request(undefined, { allowCredentials: [{ id: "b3RoZXI" }, { id: made.passkey.id }] })), made.passkey));
  // A website that names another one, a frame, no HTTPS, a whole ending, and nonsense.
  for (const wrong of [request("https://evil.example"), request("https://notshop.example"), JSON.stringify({ ...JSON.parse(request()), ...from("https://login.shop.example", { sameOriginWithAncestors: false }) }), request("http://login.shop.example"), request("https://shop.example", { rpId: "example" }), "{}", ""]) assert.isUndefined(wishFrom("get", wrong), wrong);
  assert.include(makePasskey(create(creation(undefined, { excludeCredentials: [{ id: made.passkey.id, type: "public-key" }] })), made.passkey), "already");
  assert.include(makePasskey(create(creation(undefined, { pubKeyCredParams: [{ type: "public-key", alg: -257 }] })), undefined), "takes no passkey");
});
