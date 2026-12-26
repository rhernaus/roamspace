/** Hetzner Cloud: https://docs.hetzner.cloud/reference/cloud. It has no time limit for a machine. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";

import {
  Address,
  api,
  type Cloud,
  CloudError,
  firstStart,
  makeOnce,
  millionths,
  type Provider,
  USER,
} from "./clouds.ts";

/** With VAT, if the owner pays that. */
const Price = Schema.Struct({
  location: Schema.String,
  price_hourly: Schema.Struct({ gross: Schema.String }),
});
const Types = Schema.Struct({
  meta: Schema.Struct({ pagination: Schema.Struct({ next_page: Schema.NullOr(Schema.Int) }) }),
  server_types: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      cores: Schema.Finite,
      memory: Schema.Finite,
      architecture: Schema.String,
      prices: Schema.Array(Price),
      locations: Schema.Array(Schema.Struct({ name: Schema.String, available: Schema.Boolean })),
    }),
  ),
});
const Pricing = Schema.Struct({
  pricing: Schema.Struct({
    currency: Schema.String,
    primary_ips: Schema.Array(Schema.Struct({ type: Schema.String, prices: Schema.Array(Price) })),
  }),
});
const Server = Schema.Struct({ id: Schema.Int });

const connect = Effect.fn("hetzner.connect")(function* (key: string, location: string) {
  const http = yield* HttpClient.HttpClient;
  const provide = Effect.provideService(HttpClient.HttpClient, http);
  const call = api("Hetzner", "https://api.hetzner.cloud/v1", { authorization: `Bearer ${key}` });
  const find = (name: string) =>
    call(
      "GET",
      `/servers?name=${encodeURIComponent(name)}`,
      Schema.Struct({ servers: Schema.Array(Server) }),
    ).pipe(
      Effect.map((reply) => reply!.servers[0]?.id.toString()),
      provide,
    );
  const priceHere = (prices: ReadonlyArray<typeof Price.Type>) => {
    const price = Number(prices.find((one) => one.location === location)?.price_hourly.gross);
    return Number.isFinite(price) ? price : null;
  };
  return {
    create: ({ name, size, seconds, boot }) =>
      makeOnce(
        call("POST", "/servers", Schema.Struct({ server: Server }), {
          body: {
            name,
            location,
            server_type: size,
            image: "ubuntu-24.04",
            user_data: firstStart(boot),
            public_net: { enable_ipv4: true, enable_ipv6: true },
          },
        }).pipe(Effect.map((reply) => reply!.server.id.toString())),
        find(name),
      ).pipe(
        Effect.map((id) => ({ id, seconds })),
        provide,
      ),
    offers: Effect.gen(function* () {
      const server_types: Array<(typeof Types.Type)["server_types"][number]> = [];
      for (let page: number | null = 1; page !== null; ) {
        const reply: typeof Types.Type = (yield* call("GET", `/server_types?per_page=50&page=${page}`, Types))!;
        server_types.push(...reply.server_types);
        page = reply.meta.pagination.next_page;
      }
      const { pricing } = (yield* call("GET", "/pricing", Pricing))!;
      const address = priceHere(pricing.primary_ips.find(({ type }) => type === "ipv4")?.prices ?? []);
      return {
        currency: { EUR: "€", USD: "$" }[pricing.currency] ?? `${pricing.currency} `,
        offers: server_types.flatMap(({ name, cores, memory, architecture, prices, locations }) => {
          const here = locations.find((one) => one.name === location);
          if (architecture !== "x86" || here === undefined || memory < 4) return [];
          const price = priceHere(prices);
          return [
            {
              size: name,
              cpus: cores,
              memoryGb: memory,
              price: price === null || address === null ? null : millionths(price + address),
              unavailable: here.available ? null : `Hetzner has none left in ${location}.`,
            },
          ];
        }),
        left: null,
      };
    }).pipe(provide),
    address: (id) =>
      call(
        "GET",
        `/servers/${encodeURIComponent(id)}`,
        Schema.Struct({
          server: Schema.Struct({
            public_net: Schema.Struct({ ipv4: Schema.NullOr(Schema.Struct({ ip: Schema.String })) }),
          }),
        }),
      ).pipe(
        Effect.flatMap((reply) =>
          Schema.decodeUnknownEffect(Address)({
            host: reply!.server.public_net.ipv4?.ip,
            port: 22,
            user: USER,
          }),
        ),
        Effect.mapError((cause) =>
          cause instanceof CloudError
            ? cause
            : new CloudError({ detail: "Hetzner did not say where the machine is.", cause }),
        ),
        provide,
      ),
    find,
    remove: (id) =>
      call("DELETE", `/servers/${encodeURIComponent(id)}`, Schema.Struct({}), {
        accept: [404],
      }).pipe(Effect.asVoid, provide),
  } satisfies Cloud as Cloud;
});

export const hetzner: Provider = {
  region: "a location, such as fsn1, nbg1 or hel1",
  endsItself: false,
  connect,
};
