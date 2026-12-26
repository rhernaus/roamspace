import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import { CLOUDS } from "../src/providers.ts";
import { WorkspaceRecord } from "../src/Records.ts";
import { Access, imagesOnly, sshFiles } from "../src/rented.ts";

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
  return { sent, cloud: Effect.provideService(CLOUDS.boat!.connect("key", ""), HttpClient.HttpClient, http) };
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

it.effect("Boat offers what the owner's plan allows, for the price above the plan", () =>
  Effect.gen(function* () {
    // As it answered on 2026-12-23.
    const limits = {
      ok: true,
      canStart: true,
      nextStartDollars: 0,
      startLimitsWithWallet: null,
      overagePrices: { vmHourDollars: 0.036, savedSnapshotDayDollars: 0.0448 },
      planIncluded: { vmHours: 555.56, vmHoursRemaining: 552.52, periodEnd: "2027-01-01T00:00:00.000Z" },
      machineTypes: [
        { type: "small", available: true, reason: null },
        { type: "default", available: true, reason: null },
        { type: "large", available: false, reason: "needs the $100/month plan or higher" },
      ],
    };
    const { cloud } = boat([
      { status: 200, body: limits },
      { status: 200, body: { ...limits, startLimitsWithWallet: { perMinute: 30 } } },
      { status: 200, body: { ...limits, canStart: false } },
      { status: 200, body: { ...limits, overagePrices: null, planIncluded: null } },
      { status: 200, body: { canStart: true, machineTypes: limits.machineTypes } },
      { status: 200, body: { ok: true } },
    ]);
    const { offers } = yield* cloud;
    const known = yield* offers;
    assert.deepStrictEqual(
      known.offers.map(({ size, cpus, price, unavailable }) => [size, cpus, price, unavailable]),
      [
        ["small", 2, 18_000, null],
        ["default", 4, 36_000, null],
        ["large", 8, 72_000, "needs the $100/month plan or higher"],
        ["xlarge", 16, 200_000, "Boat does not offer it."],
      ],
    );
    assert.strictEqual(known.left, "552 of 555 hours of default are left in the plan");
    // A start that can cost money is not in the price.
    assert.include((yield* offers).offers[0]!.unavailable, "boat billing extra-starts fail");
    assert.include((yield* offers).offers[0]!.unavailable, "starts no machine");
    assert.isNull((yield* offers).offers[0]!.price);
    // Not knowing whether a start costs extra is not the same as knowing that it does not.
    const unsaid = (yield* offers).offers[0]!;
    assert.isNull(unsaid.price);
    assert.include(unsaid.unavailable, "boat billing extra-starts fail");
    yield* Effect.flip(offers);
  }),
);

it.effect("Boat says where the machine answers", () =>
  Effect.gen(function* () {
    const at = (ip: string | null, sshEndpoint?: string | null) => ({
      status: 200,
      body: { sandbox: { ip, ...(sshEndpoint === undefined ? {} : { sshEndpoint }) } },
    });
    const { cloud } = boat([
      at("203.0.113.10"),
      at("2001:db8::1", "203.0.113.9:22001"),
      at(null),
      at("1.2.3.4 -oProxyCommand=id"),
    ]);
    const { address } = yield* cloud;
    assert.deepStrictEqual(yield* address("bx_1"), { host: "203.0.113.10", port: 22, user: "user" });
    assert.deepInclude(yield* address("bx_1"), { host: "203.0.113.9", port: 22001 });
    yield* Effect.flip(address("bx_1"));
    yield* Effect.flip(address("bx_1"));
  }),
);

it("what a machine reports cannot change the SSH configuration", () => {
  const decode = Schema.decodeUnknownExit(Access);
  const access = {
    address: { host: "2001:db8::1", port: 22, user: "user" },
    key: "KEY",
    hostKey: "ssh-ed25519 AAAA+/=",
  };
  assert.strictEqual(decode(access)._tag, "Success");
  for (const bad of [
    { hostKey: "ssh-ed25519 AAAA\n  ProxyCommand id" },
    { hostKey: "" },
    { address: { ...access.address, host: "x\n  ProxyCommand id" } },
    { address: { ...access.address, user: "-l" .concat(" root") } },
  ])
    assert.strictEqual(decode({ ...access, ...bad })._tag, "Failure", JSON.stringify(bad));
  const { ssh_config, known_hosts } = sshFiles(access, "/f");
  assert.include(ssh_config, "IdentityFile /f/id\n");
  assert.include(ssh_config, "StrictHostKeyChecking yes\n");
  assert.strictEqual(known_hosts, "there ssh-ed25519 AAAA+/=\n");
});

it("a rented machine's key reads the images and nothing else", () => {
  const storage = {
    endpoint: `https://${"a".repeat(32)}.eu.r2.cloudflarestorage.com`,
    bucket: "b",
    prefix: "home",
    region: "auto",
    accessKeyId: "id",
    secretAccessKey: "secret",
  };
  const limited = imagesOnly(storage, 5000, 60)!;
  const token = Buffer.from(limited.sessionToken!, "base64").toString().slice("jwt/".length);
  const [head, payload, signature] = token.split(".");
  assert.strictEqual(
    signature,
    NodeCrypto.createHmac("sha256", "secret").update(`${head}.${payload}`).digest("base64url"),
  );
  assert.deepInclude(JSON.parse(Buffer.from(payload!, "base64url").toString()), {
    bucket: "b",
    scope: "object-read-only",
    paths: { prefixPaths: ["home/images/"], objectPaths: [] },
    exp: 65,
  });
  assert.notInclude(JSON.stringify(limited), '"secret"');
  assert.isUndefined(imagesOnly({ ...storage, sessionToken: "t" }, 0, 60));
  assert.isUndefined(imagesOnly({ ...storage, endpoint: "https://s3.example.com" }, 0, 60));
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
