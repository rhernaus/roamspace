/** Google Cloud: https://docs.cloud.google.com/compute/docs/reference/rest/v1. It deletes a machine on time. */
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import {
  Address,
  api,
  type Cloud,
  CloudError,
  DISK_GB,
  firstStart,
  makeOnce,
  millionths,
  MONTH_HOURS,
  type Provider,
  send,
  USER,
} from "./clouds.ts";

/** They exist in every zone. The memory is 4 GB for each CPU. */
const CPUS = [2, 4, 8, 16, 32];
/** Dollars per hour: https://cloud.google.com/vpc/network-pricing#ipaddress, 2026-12-26. */
const ADDRESS_PRICE = 0.005;
const SSH_RULE = "roamspace-ssh";
const DAY_MS = 24 * 3_600_000;

/** The file that Google gives for a service account. */
const ServiceAccount = Schema.Struct({
  project_id: Schema.String.check(Schema.isPattern(/^[\w.:-]+$/u)),
  client_email: Schema.NonEmptyString,
  private_key: Schema.NonEmptyString,
});
const Operation = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  error: Schema.optionalKey(
    Schema.Struct({ errors: Schema.Array(Schema.Struct({ message: Schema.optionalKey(Schema.String) })) }),
  ),
});
const Rate = Schema.Struct({
  unitPrice: Schema.optionalKey(
    Schema.Struct({
      units: Schema.optionalKey(Schema.String),
      nanos: Schema.optionalKey(Schema.Finite),
    }),
  ),
});
/** Thousands of products. Google leaves out what is empty. */
const Skus = Schema.Struct({
  nextPageToken: Schema.optionalKey(Schema.String),
  skus: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        description: Schema.String,
        category: Schema.optionalKey(Schema.Struct({ usageType: Schema.optionalKey(Schema.String) })),
        serviceRegions: Schema.optionalKey(Schema.Array(Schema.String)),
        pricingInfo: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              pricingExpression: Schema.optionalKey(
                Schema.Struct({ tieredRates: Schema.optionalKey(Schema.Array(Rate)) }),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});

interface Prices {
  readonly cpu: number | undefined;
  readonly memory: number | undefined;
  readonly disk: number | undefined;
}
// The service makes an adapter for each look at a machine, and the price list is many megabytes.
const tokens = new Map<string, { readonly token: string; readonly until: number }>();
const priceLists = new Map<string, { readonly prices: Prices; readonly until: number }>();

const connect = Effect.fn("google.connect")(function* (key: string, zone: string) {
  const http = yield* HttpClient.HttpClient;
  const provide = Effect.provideService(HttpClient.HttpClient, http);
  const account = yield* Schema.decodeEffect(Schema.fromJsonString(ServiceAccount))(key).pipe(
    Effect.mapError(
      () => new CloudError({ detail: "Google needs the JSON key file of a service account.", refused: true }),
    ),
  );
  if (!/^[a-z]+-[a-z]+\d+-[a-z]$/u.test(zone))
    return yield* new CloudError({ detail: `${zone} is no zone, such as europe-west4-a.`, refused: true });
  const region = zone.slice(0, -2);

  const token = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const id = NodeCrypto.createHash("sha256").update(key).digest("hex");
    const known = tokens.get(id);
    if (known !== undefined && now < known.until) return known.token;
    const issued = Math.floor(now / 1000);
    const claims = [
      { alg: "RS256", typ: "JWT" },
      {
        iss: account.client_email,
        scope: "https://www.googleapis.com/auth/cloud-platform",
        aud: "https://oauth2.googleapis.com/token",
        iat: issued,
        exp: issued + 3600,
      },
    ]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".");
    const signature = yield* Effect.try({
      try: () => NodeCrypto.sign("sha256", Buffer.from(claims), account.private_key).toString("base64url"),
      catch: () => new CloudError({ detail: "The private key in Google's key file does not work.", refused: true }),
    });
    const form = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${claims}.${signature}`,
    });
    const { status, text } = yield* send(
      "Google",
      HttpClientRequest.bodyText(
        HttpClientRequest.make("POST")("https://oauth2.googleapis.com/token"),
        form.toString(),
        "application/x-www-form-urlencoded",
      ),
    );
    // Nothing was asked for yet, so there is nothing to look for either.
    if (status !== 200)
      return yield* new CloudError({ detail: `Google does not accept this key: ${text.slice(0, 300)}`, refused: true });
    const reply = yield* Schema.decodeEffect(
      Schema.fromJsonString(Schema.Struct({ access_token: Schema.String, expires_in: Schema.Finite })),
    )(text).pipe(
      Effect.mapError(() => new CloudError({ detail: "Google's answer was unreadable.", refused: true })),
    );
    tokens.set(id, { token: reply.access_token, until: now + (reply.expires_in - 300) * 1000 });
    return reply.access_token;
  });
  const signedIn = (base: string) => {
    const ask = api("Google", base, {});
    return <A, I>(
      method: "GET" | "POST" | "DELETE",
      path: string,
      reply: Schema.Codec<A, I>,
      options: { readonly body?: unknown; readonly accept?: ReadonlyArray<number> } = {},
    ) =>
      Effect.flatMap(token, (bearer) =>
        ask(method, path, reply, { ...options, headers: { authorization: `Bearer ${bearer}` } }),
      );
  };
  const compute = signedIn(`https://compute.googleapis.com/compute/v1/projects/${account.project_id}`);
  const billing = signedIn("https://cloudbilling.googleapis.com/v1");
  const instance = (name: string) => `/zones/${zone}/instances/${encodeURIComponent(name)}`;

  /** A name is unique in a zone, so it is also what `id` is here. */
  const find = (name: string) =>
    compute("GET", instance(name), Schema.Struct({ name: Schema.String }), { accept: [404] }).pipe(
      Effect.map((reply) => reply?.name),
      provide,
    );
  /** Only this says that the zone is full, or that the owner may not have more. */
  const finished = Effect.fnUntraced(function* (first: typeof Operation.Type, where: string) {
    let operation = first;
    for (let attempt = 0; operation.status !== "DONE" && attempt < 40; attempt += 1) {
      yield* Effect.sleep("2 seconds");
      operation = (yield* compute("GET", `${where}/operations/${encodeURIComponent(operation.name)}`, Operation).pipe(
        // It is under way, so this is no answer about what was asked.
        Effect.mapError(({ detail }) => new CloudError({ detail, refused: false })),
      ))!;
    }
    if (operation.error !== undefined)
      return yield* new CloudError({
        detail: `Google answered: ${operation.error.errors.map(({ message }) => message).join(" ")}`,
        refused: true,
      });
  });
  /** Lets SSH in, but only to machines from here. The owner can make it stricter afterwards. */
  const letIn = Effect.gen(function* () {
    const known = yield* compute("GET", `/global/firewalls/${SSH_RULE}`, Schema.Struct({}), { accept: [404] });
    if (known !== undefined) return;
    const asked = yield* compute("POST", "/global/firewalls", Operation, {
      // Someone else can have made it meanwhile.
      accept: [409],
      body: {
        name: SSH_RULE,
        network: "global/networks/default",
        direction: "INGRESS",
        sourceRanges: ["0.0.0.0/0"],
        allowed: [{ IPProtocol: "tcp", ports: ["22"] }],
        targetTags: [USER],
      },
    });
    if (asked !== undefined) yield* finished(asked, "/global");
  }).pipe(
    // There is no machine yet, whatever went wrong.
    Effect.mapError(({ detail }) => new CloudError({ detail, refused: true })),
  );
  const make = Effect.fnUntraced(function* (input: Parameters<Cloud["create"]>[0]) {
    const { name, size, seconds, boot } = input;
    const asked = (yield* compute("POST", `/zones/${zone}/instances`, Operation, {
      body: {
        name,
        machineType: `zones/${zone}/machineTypes/${size}`,
        scheduling: {
          maxRunDuration: { seconds: String(seconds) },
          instanceTerminationAction: "DELETE",
          automaticRestart: false,
        },
        disks: [
          {
            boot: true,
            autoDelete: true,
            initializeParams: {
              sourceImage: "projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64",
              diskSizeGb: String(DISK_GB),
              diskType: `zones/${zone}/diskTypes/pd-balanced`,
            },
          },
        ],
        networkInterfaces: [
          {
            network: "global/networks/default",
            accessConfigs: [{ type: "ONE_TO_ONE_NAT", name: "External NAT" }],
          },
        ],
        tags: { items: [USER] },
        // No account of the owner on the machine, and no keys of the project.
        serviceAccounts: [],
        metadata: {
          items: [
            { key: "user-data", value: firstStart(boot) },
            { key: "block-project-ssh-keys", value: "TRUE" },
            { key: "enable-oslogin", value: "FALSE" },
          ],
        },
      },
    }))!;
    yield* finished(asked, `/zones/${zone}`);
    return name;
  });
  /** Dollars per hour for a CPU and a GB of memory, and per month for a GB of disk. */
  const prices = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const known = priceLists.get(region);
    if (known !== undefined && now < known.until) return known.prices;
    const found = new Map<string, number>();
    let page: string | undefined = "";
    while (page !== undefined) {
      const reply: typeof Skus.Type = (yield* billing(
        "GET",
        `/services/6F81-5844-456A/skus?pageSize=5000&pageToken=${encodeURIComponent(page)}`,
        Skus,
      ))!;
      for (const { description, category, serviceRegions, pricingInfo } of reply.skus ?? []) {
        const what = /^(E2 Instance Core|E2 Instance Ram|Balanced PD Capacity)\b/u.exec(description)?.[1];
        if (what === undefined || category?.usageType !== "OnDemand" || !serviceRegions?.includes(region)) continue;
        const rates = (pricingInfo ?? []).flatMap(({ pricingExpression }) => pricingExpression?.tieredRates ?? []);
        for (const { unitPrice } of rates) {
          const price = Number(unitPrice?.units ?? 0) + (unitPrice?.nanos ?? 0) / 1e9;
          // The highest, so that a budget is never too low.
          if (price > (found.get(what) ?? 0)) found.set(what, price);
        }
      }
      page = reply.nextPageToken || undefined;
    }
    const result = {
      cpu: found.get("E2 Instance Core"),
      memory: found.get("E2 Instance Ram"),
      disk: found.get("Balanced PD Capacity"),
    };
    if (Object.values(result).every((price) => price !== undefined))
      priceLists.set(region, { prices: result, until: now + DAY_MS });
    return result;
  });

  return {
    create: (input) =>
      Effect.andThen(letIn, makeOnce(make(input), find(input.name))).pipe(
        Effect.map((id) => ({ id, seconds: input.seconds })),
        provide,
      ),
    offers: Effect.gen(function* () {
      // Says so if there is no such zone, or if this account may not see it.
      yield* compute("GET", `/zones/${zone}`, Schema.Struct({}));
      const { cpu, memory, disk } = yield* prices;
      return {
        currency: "$",
        offers: CPUS.map((cpus) => ({
          size: `e2-standard-${cpus}`,
          cpus,
          memoryGb: cpus * 4,
          price:
            cpu === undefined || memory === undefined || disk === undefined
              ? null
              : millionths(cpus * cpu + cpus * 4 * memory + (DISK_GB * disk) / MONTH_HOURS + ADDRESS_PRICE),
          unavailable: null,
        })),
        left: null,
        withoutTraffic: true,
      };
    }).pipe(provide),
    address: (id) =>
      compute(
        "GET",
        instance(id),
        Schema.Struct({
          networkInterfaces: Schema.Array(
            Schema.Struct({
              accessConfigs: Schema.optionalKey(
                Schema.Array(Schema.Struct({ natIP: Schema.optionalKey(Schema.String) })),
              ),
            }),
          ),
        }),
      ).pipe(
        Effect.flatMap((reply) =>
          Schema.decodeUnknownEffect(Address)({
            host: reply!.networkInterfaces[0]?.accessConfigs?.[0]?.natIP,
            port: 22,
            user: USER,
          }),
        ),
        Effect.mapError((cause) =>
          cause instanceof CloudError
            ? cause
            : new CloudError({ detail: "Google did not say where the machine is.", cause }),
        ),
        provide,
      ),
    find,
    remove: (id) =>
      compute("DELETE", instance(id), Schema.Struct({}), { accept: [404] }).pipe(Effect.asVoid, provide),
  } satisfies Cloud as Cloud;
});

export const google: Provider = {
  region: "a zone, such as europe-west4-a or us-central1-a",
  endsItself: true,
  connect,
};
