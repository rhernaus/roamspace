import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import { CLOUDS } from "../src/clouds.ts";
import { WorkspaceRecord } from "../src/Records.ts";
import { giveBackNow, limitStorage, REACH_IMAGES, reachWorkspace } from "../src/rented.ts";

const request = { name: "roamspace-1", size: undefined, seconds: 3600, boot: "echo hi" };
const sandbox = (state: string) => ({ id: "bx_1", name: "roamspace-1", state });

/** Boat with these answers, and what it was sent. */
const boat = (answers: Array<{ readonly status: number; readonly body: unknown }>) => {
  const sent: Array<{ readonly key: string | undefined; readonly body: string }> = [];
  const http = HttpClient.make((asked) =>
    Effect.sync(() => {
      const { status, body } = answers.shift()!;
      const sentBody = asked.body._tag === "Uint8Array" ? asked.body.body : new Uint8Array();
      sent.push({
        key: asked.headers["idempotency-key"],
        body: new TextDecoder().decode(sentBody),
      });
      return HttpClientResponse.fromWeb(asked, new Response(JSON.stringify(body), { status }));
    }),
  );
  return { sent, cloud: Effect.provideService(CLOUDS.boat!("key"), HttpClient.HttpClient, http) };
};

it.effect("asking Boat again after no answer names the same machine", () =>
  Effect.gen(function* () {
    const { sent, cloud } = boat([
      { status: 504, body: {} },
      { status: 409, body: { message: "in progress" } },
      { status: 202, body: { ttlSeconds: 1800, sandbox: sandbox("provisioning") } },
    ]);
    const asking = yield* Effect.forkChild((yield* cloud).create(request));
    yield* TestClock.adjust("1 minute");
    assert.deepStrictEqual(yield* Fiber.join(asking), { id: "bx_1", seconds: 1800 });
    assert.deepStrictEqual(
      sent.map(({ key }) => key),
      Array(3).fill("roamspace-1"),
    );
    assert.strictEqual(new Set(sent.map(({ body }) => body)).size, 1);
    assert.deepInclude(JSON.parse(sent[0]!.body), {
      noEnv: true,
      visibility: "private",
      snapshots: false,
      ttlSeconds: 3600,
    });
  }),
);

it.effect("Boat's refusal is final, and a stopped machine is gone", () =>
  Effect.gen(function* () {
    const { sent, cloud } = boat([
      { status: 403, body: { message: "Your plan does not include it." } },
      { status: 200, body: { sandboxes: [sandbox("archived")] } },
      { status: 200, body: { sandboxes: [sandbox("idle")] } },
    ]);
    const { create, find } = yield* cloud;
    const error = yield* Effect.flip(create(request));
    assert.isTrue(error.refused);
    assert.include(error.message, "Your plan does not include it.");
    assert.strictEqual(sent.length, 1);
    assert.isUndefined(yield* find("roamspace-1"));
    assert.strictEqual(yield* find("roamspace-1"), "bx_1");
  }),
);

it.effect("a refusal after no answer leaves open whether there is a machine", () =>
  Effect.gen(function* () {
    const { cloud } = boat([
      { status: 504, body: {} },
      { status: 429, body: { message: "Too many." } },
      { status: 202, body: { ttlSeconds: null, sandbox: sandbox("provisioning") } },
    ]);
    const { create } = yield* cloud;
    const asking = yield* Effect.forkChild(Effect.flip(create(request)));
    yield* TestClock.adjust("1 minute");
    assert.isFalse((yield* Fiber.join(asking)).refused);
    // Without an end, it does not keep to any time.
    assert.strictEqual((yield* create(request)).seconds, 0);
  }),
);

it("a rented machine gives back when it is asked, idle or out of time", () => {
  const rented = { until: 100 * 60_000, idleMs: 30 * 60_000 };
  const at = (minute: number, seen: Partial<Parameters<typeof giveBackNow>[1]>) =>
    giveBackNow(rented, { recall: false, busy: false, activeAt: 0, ...seen }, minute * 60_000);
  assert.isUndefined(at(29, {}));
  assert.deepStrictEqual(at(30, {}), { cut: false });
  assert.isUndefined(at(30, { busy: true }));
  assert.deepStrictEqual(at(1, { recall: true }), { cut: false });
  assert.isUndefined(at(1, { recall: true, busy: true }));
  assert.isUndefined(at(89, { busy: true }));
  assert.deepStrictEqual(at(90, { busy: true }), { cut: true });
});

it("a rented machine's key names only its own workspace", () => {
  const storage = {
    endpoint: `https://${"a".repeat(32)}.eu.r2.cloudflarestorage.com`,
    bucket: "b",
    prefix: "home",
    region: "auto",
    accessKeyId: "id",
    secretAccessKey: "secret",
  };
  const claims = (limited: ReturnType<typeof limitStorage>) => {
    const token = Buffer.from(limited!.sessionToken!, "base64").toString().slice("jwt/".length);
    const [head, payload, signature] = token.split(".");
    assert.strictEqual(
      signature,
      NodeCrypto.createHmac("sha256", "secret").update(`${head}.${payload}`).digest("base64url"),
    );
    return JSON.parse(Buffer.from(payload!, "base64url").toString());
  };
  assert.deepInclude(claims(limitStorage(storage, reachWorkspace("demo", "w1"), 5000, 60)), {
    bucket: "b",
    scope: "object-read-write",
    paths: { prefixPaths: ["home/saves-w1/"], objectPaths: ["home/workspaces/demo.json"] },
    exp: 65,
  });
  assert.deepInclude(claims(limitStorage(storage, REACH_IMAGES, 0, 60)), {
    scope: "object-read-only",
    paths: { prefixPaths: ["home/images/"], objectPaths: [] },
  });
  assert.isUndefined(limitStorage({ ...storage, sessionToken: "t" }, REACH_IMAGES, 0, 60));
  assert.isUndefined(
    limitStorage({ ...storage, endpoint: "https://s3.example.com" }, REACH_IMAGES, 0, 60),
  );
});

it("a record cannot carry an option for a command", () => {
  const decode = Schema.decodeUnknownExit(WorkspaceRecord);
  const record = {
    version: 1,
    workspace: NodeCrypto.randomUUID(),
    epoch: 1,
    claim: "c",
    machine: "m",
    image: "registry.example.com:5000/me/work-space:1.2@sha256:ab",
    state: "saved",
    snapshot: "ab".repeat(32),
    savedAt: null,
  };
  assert.strictEqual(decode(record)._tag, "Success");
  for (const bad of [
    { snapshot: "--password-command=id" },
    { snapshot: "latest" },
    { image: "--privileged" },
    { image: "a b" },
    { workspace: "../other" },
  ])
    assert.strictEqual(decode({ ...record, ...bad })._tag, "Failure", JSON.stringify(bad));
});
