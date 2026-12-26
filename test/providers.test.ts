import { execFileSync } from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import { firstStart } from "../src/clouds.ts";
import { CLOUDS, forAgents } from "../src/providers.ts";
import { bootScript } from "../src/rented.ts";

const NAME = "roamspace-1a2b3c4d";
const request = { name: NAME, size: "some-size", seconds: 7200, boot: "echo hi" };

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}
type Reply = { readonly status?: number; readonly body: unknown };

/** A provider that `answer` plays, and what it was sent. */
const play = (name: string, key: string, region: string, answer: (sent: Sent) => Reply) => {
  const sent: Sent[] = [];
  const http = HttpClient.make((asked) =>
    Effect.sync(() => {
      const bytes = asked.body._tag === "Uint8Array" ? asked.body.body : new Uint8Array();
      const url = new URL(asked.url);
      for (const [name, value] of asked.urlParams.params) url.searchParams.append(name, String(value));
      const one = {
        ...{ method: asked.method, url: url.toString(), headers: asked.headers },
        body: new TextDecoder().decode(bytes),
      };
      sent.push(one);
      const { status = 200, body } = answer(one);
      const text = typeof body === "string" ? body : JSON.stringify(body);
      return HttpClientResponse.fromWeb(asked, new Response(status === 204 ? null : text, { status }));
    }),
  );
  const cloud = Effect.provideService(CLOUDS[name]!.connect(key, region), HttpClient.HttpClient, http);
  return { sent, cloud };
};
const patiently = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    let done = false;
    const running = yield* Effect.forkChild(Effect.ensuring(effect, Effect.sync(() => (done = true))));
    // Signing takes real time, so the code can start to wait after the clock has moved.
    // How often depends on how fast this machine is. If it never ends, the test's own time limit tells.
    while (!done) {
      yield* TestClock.adjust("5 seconds");
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
    }
    return yield* Fiber.join(running);
  });

const bootOf = (first: string) =>
  Buffer.from(/<<< (\S+)$/mu.exec(first)![1]!, "base64").toString();

it("agents can rent only where a machine ends without anyone at home", () => {
  assert.deepStrictEqual(
    Object.entries(CLOUDS).map(([name, { ownerOnly }]) => [name, ownerOnly === null]),
    [
      ["boat", true],
      ["aws", true],
      ["google", true],
      ["hetzner", false],
      ["digitalocean", false],
    ],
  );
  assert.deepStrictEqual(forAgents(["hetzner", "aws", "google", "digitalocean", "unknown", "boat"]), ["aws", "google", "boat"]);
});

const hetzner = (answer: (sent: Sent) => Reply) => play("hetzner", "token", "fsn1", answer);

it.effect("Hetzner makes one machine, also if it does not say so", () =>
  Effect.gen(function* () {
    let there = false;
    const { sent, cloud } = hetzner(({ method }) => {
      if (method === "GET") return { body: { servers: there ? [{ id: 42 }] : [] } };
      there = true;
      return { status: 504, body: {} };
    });
    const { create, find } = yield* cloud;
    assert.isUndefined(yield* find(NAME));
    assert.deepStrictEqual(yield* patiently(create(request)), { id: "42", seconds: 7200 });
    const posts = sent.filter(({ method }) => method === "POST");
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0]!.headers.authorization, "Bearer token");
    const body = JSON.parse(posts[0]!.body);
    assert.deepInclude(body, { name: NAME, location: "fsn1", server_type: "some-size" });
    assert.strictEqual(bootOf(body.user_data), "echo hi");
  }),
);

it.effect("a refusal is final, and no answer leaves open whether there is a machine", () =>
  Effect.gen(function* () {
    let status = 403;
    const { sent, cloud } = hetzner(({ method }) =>
      method === "GET"
        ? { body: { servers: [] } }
        : { status, body: { error: { code: "resource_limit_exceeded", message: "Limit reached." } } },
    );
    const { create } = yield* cloud;
    const no = yield* Effect.flip(create(request));
    assert.isTrue(no.refused);
    assert.include(no.message, "Limit reached.");
    assert.strictEqual(sent.length, 1);
    status = 500;
    assert.isFalse((yield* patiently(Effect.flip(create(request)))).refused);
  }),
);

it.effect("Hetzner's prices have the address and VAT in them, and only fit this location", () =>
  Effect.gen(function* () {
    const price = (gross: string, location = "fsn1") => ({
      location,
      price_hourly: { net: "0", gross },
    });
    const type = (name: string, change: object = {}) => ({
      ...{ name, cores: 4, memory: 8, disk: 80, architecture: "x86", prices: [price("9", "hel1"), price("0.0119000000000000")] },
      locations: [{ name: "fsn1", available: true }],
      ...change,
    });
    const { cloud } = hetzner(({ url }) =>
      url.includes("/pricing")
        ? {
            body: {
              pricing: {
                currency: "EUR",
                primary_ips: [{ type: "ipv4", prices: [price("0.0009520000000000")] }],
              },
            },
          }
        : {
            body: {
              // The rest is on the next page.
              meta: { pagination: { next_page: url.endsWith("page=1") ? 2 : null } },
              server_types: url.endsWith("page=1") ? [type("cpx32")] : [
                type("full", { locations: [{ name: "fsn1", available: false }] }),
                type("arm", { architecture: "arm" }),
                type("elsewhere", { locations: [{ name: "hel1", available: true }] }),
                type("tiny", { memory: 2 }),
                type("full-soon", { disk: 25 }),
                type("free", { prices: [] }),
              ],
            },
          },
    );
    const { currency, offers } = yield* (yield* cloud).offers;
    assert.strictEqual(currency, "€");
    assert.deepStrictEqual(
      offers.map(({ size, price, unavailable }) => [size, price, unavailable]),
      [
        ["cpx32", 12_852, null],
        ["full", 12_852, "Hetzner has none left in fsn1."],
        ["free", null, null],
      ],
    );
  }),
);

it.effect("Hetzner says where a machine is, and deletes it once", () =>
  Effect.gen(function* () {
    let ip: unknown = { ip: "203.0.113.4" };
    let status = 200;
    const { cloud } = hetzner(({ method }) =>
      method === "DELETE"
        ? { status, body: status === 200 ? { action: {} } : { error: { message: "no" } } }
        : { body: { server: { public_net: { ipv4: ip } } } },
    );
    const { address, remove } = yield* cloud;
    assert.deepStrictEqual(yield* address("42"), { host: "203.0.113.4", port: 22, user: "roamspace" });
    ip = null;
    yield* Effect.flip(address("42"));
    yield* remove("42");
    status = 404;
    yield* remove("42");
    status = 423;
    yield* Effect.flip(remove("42"));
  }),
);

it.effect("DigitalOcean makes one machine, with a name that others can have too", () =>
  Effect.gen(function* () {
    let there = false;
    const { sent, cloud } = play("digitalocean", "token", "fra1", ({ method, url }) => {
      if (method === "DELETE") return { status: 204, body: null };
      if (url.includes("/sizes"))
        return {
          body: {
            links: url.endsWith("&page=1") ? { pages: { next: "https://api.digitalocean.com/v2/sizes?page=2" } } : {},
            sizes: (url.endsWith("&page=1") ? [["s-8vcpu-16gb", 8, 16384, 0.14286, ["fra1"], true]] : [
              ["s-4vcpu-8gb", 4, 8192, 0.07143, ["fra1"], true],
              ["c-8", 8, 16384, 0.25, ["fra1"], false],
              ["s-1vcpu-1gb", 1, 1024, 0.009, ["fra1"], true],
              ["c-4", 4, 8192, 0.125, ["nyc3"], true],
              ["c-2", 2, 4096, 0.0625, ["fra1"], true],
              ["gpu-h100x1-80gb", 20, 245760, 3.39, ["fra1"], true],
            ]).map(([slug, vcpus, memory, price_hourly, regions, available]) => ({
              ...{ slug, vcpus, memory, price_hourly, regions, available, disk: slug === "c-2" ? 25 : 80 },
            })),
          },
        };
      if (url.endsWith("/droplets/7"))
        return {
          body: {
            droplet: {
              networks: {
                v4: [
                  { ip_address: "10.0.0.2", type: "private" },
                  { ip_address: "203.0.113.7", type: "public" },
                ],
              },
            },
          },
        };
      if (method === "GET")
        return {
          body: { droplets: [{ id: 6, name: NAME.toUpperCase() }, ...(there ? [{ id: 7, name: NAME }] : [])] },
        };
      there = true;
      return { status: 500, body: { id: "server_error", message: "Unexpected" } };
    });
    const { create, offers, address, remove } = yield* cloud;
    assert.deepStrictEqual(yield* patiently(create(request)), { id: "7", seconds: 7200 });
    assert.strictEqual(sent.filter(({ method }) => method === "POST").length, 1);
    assert.deepStrictEqual(
      (yield* offers).offers.map(({ size, memoryGb, price, unavailable }) => [size, memoryGb, price, unavailable]),
      [
        ["s-8vcpu-16gb", 16, 142_860, null],
        ["s-4vcpu-8gb", 8, 71_430, null],
        ["c-8", 16, 250_000, "DigitalOcean does not offer it now."],
      ],
    );
    assert.strictEqual((yield* address("7")).host, "203.0.113.7");
    yield* remove("7");
  }),
);

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const account = (email: string) =>
  JSON.stringify({
    type: "service_account",
    project_id: "my-project",
    client_email: email,
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  });
/** Google with these answers, apart from the sign-in. */
const google = (email: string, zone: string, answer: (sent: Sent) => Reply) =>
  play("google", account(email), zone, (sent) =>
    sent.url.startsWith("https://oauth2.") ? { body: { access_token: "ya29", expires_in: 3599 } } : answer(sent),
  );

it.effect("Google deletes the machine on time, and it has no account of the owner", () =>
  Effect.gen(function* () {
    let looks = 0;
    const { sent, cloud } = google("a@example.com", "europe-west4-a", ({ method, url }) => {
      if (url.includes("/firewalls")) return method === "GET" ? { status: 404, body: {} } : { body: { name: "rule", status: "RUNNING" } };
      if (url.endsWith("/global/operations/rule")) return { body: { name: "rule", status: "DONE" } };
      if (url.includes("/operations/")) return { body: { name: "op", status: (looks += 1) < 3 ? "RUNNING" : "DONE" } };
      return { body: { name: "op", status: "RUNNING" } };
    });
    assert.deepStrictEqual(yield* patiently((yield* cloud).create(request)), { id: NAME, seconds: 7200 });
    const signIns = sent.filter(({ url }) => url.startsWith("https://oauth2."));
    assert.strictEqual(signIns.length, 1);
    const [head, claims, signature] = new URLSearchParams(signIns[0]!.body).get("assertion")!.split(".");
    assert.isTrue(
      NodeCrypto.verify("sha256", Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(signature!, "base64url")),
    );
    const rule = sent.find(({ method, url }) => method === "POST" && url.endsWith("/firewalls"))!;
    assert.deepInclude(JSON.parse(rule.body), { targetTags: ["roamspace"] });
    assert.isTrue(sent.some(({ url }) => url.endsWith("/global/operations/rule")));
    const made = sent.find(({ method, url }) => method === "POST" && url.endsWith("/instances"))!;
    assert.strictEqual(made.headers.authorization, "Bearer ya29");
    const body = JSON.parse(made.body);
    assert.deepStrictEqual(body.scheduling, {
      maxRunDuration: { seconds: "7200" },
      instanceTerminationAction: "DELETE",
      automaticRestart: false,
    });
    assert.isTrue(body.disks[0].autoDelete);
    assert.deepStrictEqual(body.serviceAccounts, []);
    assert.deepStrictEqual(body.tags.items, ["roamspace"]);
  }),
);

it.effect("Google's refusal can come later, and the owner's own rule for SSH stays", () =>
  Effect.gen(function* () {
    const { sent, cloud } = google("b@example.com", "europe-west4-a", ({ url }) =>
      url.includes("/firewalls")
        ? { body: { name: "roamspace-ssh" } }
        : { body: { name: "op", status: "DONE", error: { errors: [{ code: "QUOTA", message: "Quota exceeded." }] } } },
    );
    const no = yield* Effect.flip((yield* cloud).create(request));
    assert.isTrue(no.refused);
    assert.include(no.message, "Quota exceeded.");
    assert.isFalse(sent.some(({ method, url }) => method === "POST" && url.includes("/firewalls")));
  }),
);

it.effect("Google made the machine, also if it does not say how that goes", () =>
  Effect.gen(function* () {
    const { cloud } = google("f@example.com", "europe-west4-a", ({ method, url }) => {
      if (url.includes("/firewalls")) return { body: {} };
      if (url.includes("/operations/")) return { status: 403, body: { error: { message: "No." } } };
      return { body: { name: method === "POST" ? "op" : NAME, status: "RUNNING" } };
    });
    assert.deepStrictEqual(yield* patiently((yield* cloud).create(request)), { id: NAME, seconds: 7200 });
  }),
);

it.effect("Google has not made a machine while it is still busy, so that one is looked for", () =>
  Effect.gen(function* () {
    let looked = 0;
    const { cloud } = google("g@example.com", "europe-west4-a", ({ method, url }) => {
      if (url.includes("/firewalls")) return { body: {} };
      if (url.endsWith(`/instances/${NAME}`)) return (looked += 1) < 3 ? { status: 404, body: {} } : { body: { name: NAME } };
      return { body: { name: "op", status: "RUNNING", method } };
    });
    assert.strictEqual((yield* patiently((yield* cloud).create(request))).id, NAME);
    assert.strictEqual(looked, 3);
  }),
);

it.effect("Google's prices have the disk and address in them, and are unknown if a part is missing", () =>
  Effect.gen(function* () {
    const sku = (description: string, nanos: number, change: object = {}) => ({
      description,
      category: { usageType: "OnDemand" },
      serviceRegions: ["europe-west4"],
      pricingInfo: [
        { pricingExpression: { tieredRates: [{ unitPrice: { units: "0", nanos: 0 } }, { unitPrice: { units: "0", nanos } }] } },
      ],
      ...change,
    });
    const first = [
      sku("E2 Instance Core running in Netherlands", 20_000_000),
      sku("E2 Instance Core running in Iowa", 90_000_000, { serviceRegions: ["us-central1"] }),
      sku("Spot Preemptible E2 Instance Core running in Netherlands", 90_000_000),
      sku("E2 Instance Core running in Netherlands", 90_000_000, { category: { usageType: "Commit1Yr" } }),
      sku("E2 Custom Instance Core running in Netherlands", 90_000_000),
    ];
    const second = [
      sku("E2 Instance Ram running in Netherlands", 3_000_000),
      sku("Regional Balanced PD Capacity in Netherlands", 900_000_000),
      { description: "Something without a price", serviceRegions: ["europe-west4"] },
    ];
    const disk = sku("Balanced PD Capacity in Netherlands", 112_000_000);
    const list = (last: ReadonlyArray<object>, region: string) => ({ url }: Sent): Reply =>
      url.includes("/skus")
        ? {
            body: url.endsWith("pageToken=")
              ? { skus: first.map((one) => ({ ...one, serviceRegions: one.serviceRegions.map((at) => at.replace("europe-west4", region)) })), nextPageToken: "2" }
              : { skus: last.map((one) => ({ ...one, serviceRegions: [region] })), nextPageToken: "" },
          }
        : { body: {} };
    const { sent, cloud } = google("c@example.com", "europe-west4-a", list([...second, disk], "europe-west4"));
    const { offers } = yield* cloud;
    const known = yield* offers;
    // 4 × 0.02 + 16 × 0.003 + 60 × 0.112 / 672 + 0.005
    assert.deepInclude(known.offers[1], { size: "e2-standard-4", cpus: 4, memoryGb: 16, price: 143_000 });
    yield* offers;
    // The list is long, and hardly changes.
    assert.strictEqual(sent.filter(({ url }) => url.includes("/skus")).length, 2);
    const other = google("c@example.com", "europe-west3-a", list(second, "europe-west3"));
    assert.isTrue((yield* (yield* other.cloud).offers).offers.every(({ price }) => price === null));
  }),
);

it.effect("Google finds a machine by its name, and where it is", () =>
  Effect.gen(function* () {
    let there = true;
    const { cloud } = google("d@example.com", "europe-west4-a", ({ method }) =>
      there
        ? { body: { name: NAME, networkInterfaces: [{ accessConfigs: [{ natIP: "203.0.113.5" }] }] } }
        : { status: 404, body: { error: { message: `not found: ${method}` } } },
    );
    const { find, address, remove } = yield* cloud;
    assert.strictEqual(yield* find(NAME), NAME);
    assert.strictEqual((yield* address(NAME)).host, "203.0.113.5");
    there = false;
    assert.isUndefined(yield* find(NAME));
    yield* remove(NAME);
  }),
);

const AWS_KEY = "[default]\naws_access_key_id = AKIAEXAMPLE\naws_secret_access_key = se/cret+1\n";
const actionOf = ({ body }: Sent) => new URLSearchParams(body).get("Action");
const awsError = (code: string, message = "Why.") =>
  `<Response><Errors><Error><Code>${code}</Code><Message>${message}</Message></Error></Errors></Response>`;
const GROUP = "<r><securityGroupInfo><item><groupId>sg-1</groupId><ipPermissions><item><fromPort>22</fromPort></item></ipPermissions></item></securityGroupInfo></r>";

it.effect("a machine at AWS ends itself, and what runs there cannot read its start script", () =>
  Effect.gen(function* () {
    let group = "<r><securityGroupInfo/></r>";
    const { sent, cloud } = play("aws", AWS_KEY, "eu-central-1", (one) => {
      const action = actionOf(one);
      if (action === "CreateSecurityGroup") group = GROUP.replace(/<fromPort>.*<\/fromPort>/u, "");
      if (action === "DescribeSecurityGroups" || action === "CreateSecurityGroup") return { body: group };
      return { body: "<r><instancesSet><item><instanceId>i-0abc</instanceId></item></instancesSet></r>" };
    });
    assert.deepStrictEqual(yield* patiently((yield* cloud).create(request)), { id: "i-0abc", seconds: 7200 });
    assert.deepStrictEqual(sent.map(actionOf), [
      "DescribeSecurityGroups",
      "CreateSecurityGroup",
      "AuthorizeSecurityGroupIngress",
      "RunInstances",
    ]);
    const last = sent.at(-1)!;
    assert.strictEqual(last.url, "https://ec2.eu-central-1.amazonaws.com/");
    assert.match(last.headers.authorization!, /Credential=AKIAEXAMPLE\/\d{8}\/eu-central-1\/ec2\/aws4_request/u);
    const run = new URLSearchParams(last.body);
    assert.strictEqual(run.get("InstanceInitiatedShutdownBehavior"), "terminate");
    assert.strictEqual(run.get("ClientToken"), NAME);
    assert.strictEqual(run.get("SecurityGroupId.1"), "sg-1");
    assert.strictEqual(run.get("BlockDeviceMapping.1.Ebs.DeleteOnTermination"), "true");
    assert.strictEqual(run.get("MetadataOptions.HttpPutResponseHopLimit"), "1");
    const first = Buffer.from(run.get("UserData")!, "base64").toString();
    // A minute earlier, for shutting down.
    assert.include(first, "+ 7140)) ]");
    assert.strictEqual(bootOf(first), "echo hi");
  }),
);

it.effect("AWS without room made nothing, and the owner's own rule for SSH stays", () =>
  Effect.gen(function* () {
    let code = "InsufficientInstanceCapacity";
    const { sent, cloud } = play("aws", AWS_KEY, "eu-central-1", (one) => {
      if (actionOf(one) === "DescribeSecurityGroups") return { body: GROUP };
      if (actionOf(one) === "DescribeInstances") return { body: "<r><reservationSet/></r>" };
      return { status: 500, body: awsError(code) };
    });
    const { create, find } = yield* cloud;
    const no = yield* Effect.flip(create(request));
    assert.isTrue(no.refused);
    assert.include(no.message, "InsufficientInstanceCapacity");
    assert.isFalse(sent.some((one) => actionOf(one) === "AuthorizeSecurityGroupIngress"));
    code = "InternalError";
    assert.isFalse((yield* patiently(Effect.flip(create(request)))).refused);
    assert.isUndefined(yield* find(NAME));
  }),
);

it.effect("AWS deletes a machine that it did not know at first, and a closed group stays closed", () =>
  Effect.gen(function* () {
    let asked = 0;
    const { sent, cloud } = play("aws", AWS_KEY, "eu-central-1", (one) => {
      if (actionOf(one) === "DescribeSecurityGroups")
        return { body: "<r><groupId>sg-1</groupId><ipPermissions/><ipPermissionsEgress><item><fromPort>1</fromPort></item></ipPermissionsEgress></r>" };
      return (asked += 1) < 3 ? { status: 400, body: awsError("InvalidInstanceID.NotFound") } : { body: "<r/>" };
    });
    const { create, remove } = yield* cloud;
    yield* patiently(remove("i-1"));
    assert.strictEqual(asked, 3);
    const no = yield* patiently(Effect.flip(create(request)));
    assert.isTrue(no.refused);
    assert.include(no.message, "lets nobody in");
    assert.strictEqual(actionOf(sent.at(-1)!), "DescribeSecurityGroups");
  }),
);

it.effect("AWS gets the rule for a new group, also if it does not know that group at first", () =>
  Effect.gen(function* () {
    let tries = 0;
    const { sent, cloud } = play("aws", AWS_KEY, "eu-central-1", (one) => {
      const action = actionOf(one);
      if (action === "DescribeSecurityGroups") return { body: "<r><securityGroupInfo/></r>" };
      if (action === "CreateSecurityGroup") return { body: "<r><groupId>sg-1</groupId></r>" };
      if (action === "AuthorizeSecurityGroupIngress" && (tries += 1) < 3)
        return { status: 400, body: awsError("InvalidGroup.NotFound") };
      return { body: "<r><instanceId>i-3</instanceId></r>" };
    });
    const { create, find } = yield* cloud;
    assert.strictEqual((yield* patiently(create(request))).id, "i-3");
    assert.strictEqual(tries, 3);
    yield* find(NAME);
    assert.strictEqual(new URLSearchParams(sent.at(-1)!.body).get("Filter.1.Name"), "client-token");
  }),
);

it.effect("AWS keeps the owner's rule for all ports, and finds a machine after an empty page", () =>
  Effect.gen(function* () {
    const { sent, cloud } = play("aws", AWS_KEY, "eu-central-1", (one) => {
      if (actionOf(one) === "DescribeSecurityGroups")
        return {
          body: "<r><groupId>sg-1</groupId><ipPermissions>\n<item><ipProtocol>-1</ipProtocol></item></ipPermissions></r>",
        };
      if (actionOf(one) === "RunInstances") return { status: 500, body: awsError("InternalError") };
      return {
        body: new URLSearchParams(one.body).get("NextToken") === "2=="
          ? "<r><instanceId>i-2</instanceId></r>"
          : "<r><reservationSet/><nextToken>2==</nextToken></r>",
      };
    });
    assert.strictEqual((yield* patiently((yield* cloud).create(request))).id, "i-2");
    assert.isFalse(sent.some((one) => actionOf(one) === "AuthorizeSecurityGroupIngress"));
  }),
);

it.effect("AWS's prices have the disk and address in them, and are unknown where it has none", () =>
  Effect.gen(function* () {
    const product = (USD: string, usagetype = "EU-EBS:VolumeUsage.gp3") =>
      JSON.stringify({ product: { attributes: { usagetype } }, terms: { OnDemand: { a: { priceDimensions: { b: { pricePerUnit: { USD } } } } } } });
    const { sent, cloud } = play("aws", AWS_KEY, "eu-west-1", ({ body }) => {
      const wanted = Object.fromEntries(
        (JSON.parse(body).Filters as ReadonlyArray<{ Field: string; Value: string }>).map(({ Field, Value }) => [Field, Value]),
      );
      if (wanted.volumeApiName === "gp3") return { body: { PriceList: [product("0.1760000000", "EU-EBS:VolumeUsage.MULTI_AZ_1.gp3"), product("0.0880000000")] } };
      return {
        body: {
          PriceList:
            wanted.instanceType === "c7i.xlarge"
              ? [product("0.0000000000"), product("0.2000000000")]
              : wanted.instanceType === "c7i-flex.large"
                ? [product("0.0900000000")]
                : [],
        },
      };
    });
    const { offers } = yield* cloud;
    const known = yield* offers;
    // 0.2 + 60 × 0.088 / 672 + 0.005
    assert.deepInclude(known.offers[1], { size: "c7i.xlarge", price: 212_858, unavailable: null });
    // The one of the free plan.
    assert.deepInclude(known.offers[0], { size: "c7i-flex.large", cpus: 2, memoryGb: 4, price: 102_858 });
    assert.deepInclude(known.offers[2], { size: "c7i.2xlarge", price: null });
    assert.isTrue(known.withoutTraffic);
    assert.match(sent[0]!.headers.authorization!, /us-east-1\/pricing\/aws4_request/u);
    const before = sent.length;
    yield* offers;
    assert.strictEqual(sent.length, before);
  }),
);

it.effect("AWS says where a machine is, and deletes it once", () =>
  Effect.gen(function* () {
    let ip = "<ipAddress>203.0.113.6</ipAddress>";
    let gone = "InvalidInstanceID.NotFound";
    const { cloud } = play("aws", AWS_KEY, "eu-central-1", (one) =>
      actionOf(one) === "TerminateInstances"
        ? { status: 400, body: awsError(gone) }
        : { body: `<r><instanceId>i-1</instanceId><privateIpAddress>10.0.0.1</privateIpAddress>${ip}</r>` },
    );
    const { address, remove } = yield* cloud;
    assert.strictEqual((yield* address("i-1")).host, "203.0.113.6");
    ip = "";
    yield* Effect.flip(address("i-1"));
    yield* patiently(remove("i-1"));
    gone = "UnauthorizedOperation";
    assert.include((yield* Effect.flip(remove("i-1"))).message, "UnauthorizedOperation");
  }),
);

it.effect("a key or region that cannot be right is refused before anything is asked", () =>
  Effect.gen(function* () {
    for (const [name, key, region] of [
      ["aws", "AKIAEXAMPLE", "eu-central-1"],
      ["aws", AWS_KEY, "evil.example.com/"],
      ["google", "not json", "europe-west4-a"],
      ["google", account("e@example.com"), "europe-west4"],
    ] as const) {
      const { sent, cloud } = play(name, key, region, () => ({ body: {} }));
      assert.isTrue((yield* Effect.flip(cloud)).refused, `${name} ${region}`);
      assert.strictEqual(sent.length, 0);
    }
  }),
);

it("the first start sets the timer first, and runs what it was given", () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "roamspace-first-"));
  try {
    for (const one of ["bin", "etc/systemd/system", "etc/sudoers.d", "etc/ssh/sshd_config.d", "usr/local/sbin", "home/roamspace"])
      NodeFS.mkdirSync(NodePath.join(folder, one), { recursive: true });
    // They only tell that they were called.
    for (const one of ["systemctl", "useradd", "usermod", "passwd", "iptables", "apt-get", "chown", "runuser", "sleep"])
      NodeFS.writeFileSync(
        NodePath.join(folder, "bin", one),
        `#!/bin/bash\necho "${one} $*" >> ${folder}/calls\n`,
        { mode: 0o755 },
      );
    const script = firstStart("echo 'hi' $HOME\n", 7200).replaceAll(
      /(?<=\s)\/(?=etc\/|usr\/local\/|home\/)/gu,
      `${folder}/`,
    );
    execFileSync("bash", ["-s"], {
      input: script,
      env: { PATH: `${folder}/bin:${process.env.PATH}` },
    });
    const calls = NodeFS.readFileSync(`${folder}/calls`, "utf8").trim().split("\n");
    assert.deepStrictEqual(calls.slice(0, 5), [
      "systemctl daemon-reload",
      "systemctl enable --now roamspace-end.service",
      "passwd -l root",
      "systemctl try-restart ssh",
      "useradd -m -s /bin/bash roamspace",
    ]);
    assert.match(NodeFS.readFileSync(`${folder}/etc/ssh/sshd_config.d/00-first.conf`, "utf8"), /^PasswordAuthentication no$/mu);
    assert.match(calls.at(-1)!, /^runuser -l roamspace -c bash .*\/boot$/u);
    assert.strictEqual(NodeFS.readFileSync(`${folder}/home/roamspace/boot`, "utf8"), "echo 'hi' $HOME\n");
    const end = NodeFS.readFileSync(`${folder}/usr/local/sbin/roamspace-end`, "utf8");
    const at = Number(/^while \[ "\$\(date \+%s\)" -lt (\d+) \]/mu.exec(end)?.[1]);
    // From when the machine started, because that is when it starts to cost money.
    assert.closeTo(at, Date.now() / 1000 - NodeOS.uptime() + 7200, 30);
    // When its time has come.
    NodeFS.writeFileSync(`${folder}/end`, end.replace(String(at), "1"));
    execFileSync("bash", [`${folder}/end`], { env: { PATH: `${folder}/bin:${process.env.PATH}` } });
    assert.match(NodeFS.readFileSync(`${folder}/calls`, "utf8"), /\nsystemctl poweroff\n$/u);
  } finally {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
  assert.notInclude(firstStart("true"), "poweroff");
});

it("the key of a rental runs commands in the container, and nothing else", () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "roamspace-enter-"));
  try {
    const boot = bootScript({
      ...{ image: "i", tag: "t", program: { url: "u", sha256: "s" }, reportLink: "r", invite: "{}" },
      publicKey: "ssh-ed25519 AAAA roamspace",
    });
    const enter = /enter-away" <<'END'\n(.*?)\nEND\n/su.exec(boot)![1]!;
    // Runs in here what it would run in the container.
    NodeFS.writeFileSync(`${folder}/docker`, `#!/bin/bash\n[ "$1 $2 $3" = "exec -i away" ] || exit 9\nshift 3\nexec "$@"\n`, { mode: 0o755 });
    const run = (command: string) =>
      execFileSync("bash", ["-c", enter], {
        env: { PATH: `${folder}:${process.env.PATH}`, SSH_ORIGINAL_COMMAND: command },
        stdio: ["ignore", "pipe", "ignore"],
      }).toString();
    assert.strictEqual(run("docker exec -i away printf '%s|' 'a  b' c"), "a  b|c|");
    for (const command of ["", "true", "sudo true", "docker ps", "docker exec -i other true"])
      assert.throws(() => run(command), undefined, undefined, command);
    assert.include(boot, 'restrict,command=\\"$HOME/.local/bin/enter-away\\"');
  } finally {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
});

it("the start script fits in what each provider takes", () => {
  const boot = bootScript({
    image: `ghcr.io/someone/with-a-long-name/workspace:1.2.3@sha256:${"a".repeat(64)}`,
    tag: `localhost/roamspace:${"a".repeat(64)}`,
    program: { url: `https://example.com/${"a".repeat(150)}`, sha256: "a".repeat(64) },
    // A session token of the bucket makes links long.
    reportLink: `https://example.com/${"a".repeat(1500)}`,
    invite: "a".repeat(2500),
    publicKey: `ssh-ed25519 ${"A".repeat(68)} roamspace`,
  });
  // AWS allows the least: 16 KB.
  assert.isBelow(Buffer.byteLength(firstStart(boot, 259_200)), 16_384);
});
