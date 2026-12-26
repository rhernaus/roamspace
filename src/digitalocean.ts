/** DigitalOcean: https://docs.digitalocean.com/reference/api/. It has no time limit for a machine. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";

import {
  addressOf,
  api,
  type Cloud,
  firstStart,
  LEAST_DISK_GB,
  makeOnce,
  millionths,
  NO_LIMIT,
  type Provider,
} from "./clouds.ts";

/** Shared and dedicated CPUs. The other hundred sizes are variants of these, or have a GPU. */
const SIZES = /^(?:s-\d+vcpu-\d+gb|c-\d+)$/u;

const Droplet = Schema.Struct({ id: Schema.Int, name: Schema.String });

const Size = Schema.Struct({
  slug: Schema.String,
  vcpus: Schema.Finite,
  memory: Schema.Finite,
  disk: Schema.Finite,
  price_hourly: Schema.Finite,
  regions: Schema.Array(Schema.String),
  available: Schema.Boolean,
});
const Sizes = Schema.Struct({
  sizes: Schema.Array(Size),
  links: Schema.optionalKey(
    Schema.Struct({
      pages: Schema.optionalKey(Schema.Struct({ next: Schema.optionalKey(Schema.String) })),
    }),
  ),
});

const connect = Effect.fn("digitalocean.connect")(function* (key: string, region: string) {
  const http = yield* HttpClient.HttpClient;
  const provide = Effect.provideService(HttpClient.HttpClient, http);
  const call = api("DigitalOcean", "https://api.digitalocean.com/v2", {
    authorization: `Bearer ${key}`,
  });
  const find = (name: string) =>
    call(
      "GET",
      `/droplets?name=${encodeURIComponent(name)}`,
      Schema.Struct({ droplets: Schema.Array(Droplet) }),
    ).pipe(
      Effect.map((reply) => reply!.droplets.find((one) => one.name === name)?.id.toString()),
      provide,
    );
  return {
    create: ({ name, size, seconds, boot }) =>
      makeOnce(
        call("POST", "/droplets", Schema.Struct({ droplet: Droplet }), {
          body: {
            name,
            region,
            size,
            image: "ubuntu-24-04-x64",
            user_data: firstStart(boot),
            backups: false,
            monitoring: false,
            // It lets others of the owner's team in from the website.
            with_droplet_agent: false,
          },
        }).pipe(Effect.map((reply) => reply!.droplet.id.toString())),
        find(name),
      ).pipe(
        Effect.map((id) => ({ id, seconds })),
        provide,
      ),
    offers: Effect.gen(function* () {
      const sizes: Array<typeof Size.Type> = [];
      for (let page = 1, more = true; more; page += 1) {
        const reply = (yield* call("GET", `/sizes?per_page=200&page=${page}`, Sizes))!;
        sizes.push(...reply.sizes);
        more = reply.links?.pages?.next !== undefined;
      }
      return {
        currency: "$",
        offers: sizes
          .filter((one) => SIZES.test(one.slug) && one.regions.includes(region))
          .filter(({ memory, disk }) => memory >= 4096 && disk >= LEAST_DISK_GB)
          .map(({ slug, vcpus, memory, price_hourly, available }) => ({
            size: slug,
            cpus: vcpus,
            memoryGb: memory / 1024,
            price: millionths(price_hourly),
            unavailable: available ? null : "DigitalOcean does not offer it now.",
          })),
        left: null,
      };
    }).pipe(provide),
    address: (id) =>
      call(
        "GET",
        `/droplets/${encodeURIComponent(id)}`,
        Schema.Struct({
          droplet: Schema.Struct({
            networks: Schema.Struct({
              v4: Schema.Array(Schema.Struct({ ip_address: Schema.String, type: Schema.String })),
            }),
          }),
        }),
      ).pipe(
        Effect.flatMap((reply) =>
          addressOf("DigitalOcean", reply!.droplet.networks.v4.find(({ type }) => type === "public")?.ip_address),
        ),
        provide,
      ),
    find,
    remove: (id) =>
      call("DELETE", `/droplets/${encodeURIComponent(id)}`, Schema.Struct({}), {
        accept: [204, 404],
      }).pipe(Effect.asVoid, provide),
  } satisfies Cloud as Cloud;
});

export const digitalocean: Provider = {
  region: "a region, such as fra1, ams3 or nyc3",
  ownerOnly: NO_LIMIT,
  connect,
};
