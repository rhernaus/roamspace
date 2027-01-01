/** A website with passkeys, which checks what a website has to check, and the service for a browser that has no machine behind it. */
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import * as path from "node:path";

import * as Effect from "effect/Effect";

import { makeApprovals } from "../src/approvals.ts";
import { type Ask, makeAsks } from "../src/asks.ts";
import { makeSecrets } from "../src/secrets.ts";
import { answerSignIn } from "../src/signIns.ts";
import type { Said } from "../src/t3.ts";

const sha256 = (data: Buffer | string) => crypto.createHash("sha256").update(data).digest();
/** The title says how far it is. Two buttons, as in the settings of an account and on the page to sign in. */
const PAGE = `<!doctype html><meta charset=utf-8><title>Ready</title>
<button id=add style="position:fixed;left:0;top:0;width:400px;height:300px">Add a passkey</button><button id=use style="position:fixed;left:500px;top:0;width:400px;height:300px">Sign in with a passkey</button><script>
const bytes = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (sign) => sign.charCodeAt());
const post = async (path, body = {}) => (await fetch(path, { method: "POST", body: JSON.stringify(body) })).text();
const attempt = (work) => async () => { document.title = "Busy"; document.title = await work().catch((error) => error.name) };
add.onclick = attempt(async () => post("/add", await navigator.credentials.create({ publicKey: { challenge: bytes(await post("/challenge")), rp: { id: "shop.example", name: "Shop" },
  user: { id: bytes("cm9iaW4"), name: "robin", displayName: "Robin" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }], authenticatorSelection: { residentKey: "required", userVerification: "required" } } })));
use.onclick = attempt(async () => post("/use", await navigator.credentials.get({ publicKey: { challenge: bytes(await post("/challenge")), rpId: "shop.example", userVerification: "required" } })));
</script>`;

/** At https://login.shop.example, for a browser that gets `flags`. */
export const passkeySite = async (folder: string) => {
  const [key, cert] = [path.join(folder, "site.key"), path.join(folder, "site.crt")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=shop.example", "-keyout", key, "-out", cert], { stdio: "ignore" });
  let [challenge, registered, id] = ["", undefined as crypto.KeyObject | undefined, ""];
  const check = (kind: string, { clientDataJSON, authenticatorData }: { clientDataJSON: string; authenticatorData: string }) => {
    const said = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString());
    const data = Buffer.from(authenticatorData, "base64url");
    return said.type === kind && said.challenge === challenge && said.origin === "https://login.shop.example" && data.subarray(0, 32).equals(sha256("shop.example")) && (data[32]! & 5) === 5;
  };
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, async (request, response) => {
    let text = "";
    for await (const part of request) text += part;
    if (request.method === "GET") return void response.setHeader("content-type", "text/html").end(PAGE);
    if (request.url === "/challenge") return void response.end((challenge = crypto.randomBytes(32).toString("base64url")));
    const given = JSON.parse(text);
    if (request.url === "/add") {
      registered = crypto.createPublicKey({ key: Buffer.from(given.response.publicKey, "base64url"), type: "spki", format: "der" });
      id = given.id;
      return void response.end(check("webauthn.create", given.response) ? "Added" : "Wrong");
    }
    const { response: answer } = given;
    const signed = Buffer.concat([Buffer.from(answer.authenticatorData, "base64url"), sha256(Buffer.from(answer.clientDataJSON, "base64url"))]);
    const isRight = registered !== undefined && given.id === id && answer.userHandle === "cm9iaW4" && check("webauthn.get", answer) && crypto.verify("sha256", signed, registered, Buffer.from(answer.signature, "base64url"));
    response.end(isRight ? "Welcome" : "Wrong");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    flags: `--ignore-certificate-errors --host-resolver-rules='MAP login.shop.example:443 127.0.0.1:${(server.address() as AddressInfo).port}'`,
    url: "https://login.shop.example/",
    close: () => void server.close(),
  };
};

/** Answers what comes in `<folder>/in`, as the service on a machine. `fill` runs in the workspace. */
export const service = (folder: string, fill: (screen: number, question: string) => string) => {
  const files = new Map<string, { text: string; version: number }>();
  const secrets = makeSecrets(
    {
      readShared: (key) => Effect.sync(() => (files.has(key) ? { text: files.get(key)!.text, etag: String(files.get(key)!.version) } : undefined)),
      writeShared: (key, text) => Effect.sync(() => (files.set(key, { text, version: (files.get(key)?.version ?? 0) + 1 }), true)),
    },
    "key",
  );
  const asks = makeAsks(folder);
  Effect.runSync(asks.prepare("demo"));
  const chat: Said[] = [];
  const ports = {
    ...{ secrets: Effect.succeed(secrets), workspace: () => Effect.succeed("w-demo"), approvals: makeApprovals(), approved: new Map(), making: new Map(), chosen: new Map(), chat: () => Effect.succeed(chat) },
    fill: (_: string, screen: number, question: string) => Effect.sync(() => fill(screen, question)),
  };
  const ask = async (question: Partial<Ask> & Pick<Ask, "ask">) => {
    let said = "";
    await Effect.runPromise(answerSignIn(ports, "demo", { at: 0, thread: "t1", ...question }, (answer) => Effect.sync(() => void (said = answer.text ?? ""))));
    return said;
  };
  const timer = setInterval(() => {
    for (const { id, ask: question } of Effect.runSync(asks.take("demo", Date.now())))
      if (question !== null) void Effect.runPromise(answerSignIn(ports, "demo", question, (answer) => asks.answer("demo", id, answer)));
  }, 50);
  return {
    folders: asks.folders("demo"),
    ask,
    /** The user chooses what is on the card. */
    approve: (text: string) => {
      const label = /^ {2}(Approve .*)$/mu.exec(text)![1]!;
      chat.push({ at: Date.now() + 1000, from: "user", text: label, answers: [label] });
    },
    logins: () => Effect.runPromise(secrets.list),
    close: () => clearInterval(timer),
  };
};
