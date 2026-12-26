/** DigitalOcean: https://docs.digitalocean.com/reference/api/. It has no time limit for a machine. */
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

/** Shared and dedicated CPUs. The other hundred sizes are variants of these, or have a GPU. */
const SIZES = /^(?:s-\d+vcpu-\d+gb|c-\d+)$/u;

const Droplet = Schema.Struct({ id: Schema.Int, name: Schema.String });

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
    offers: call(
      "GET",
      "/sizes?per_page=200",
      Schema.Struct({
        sizes: Schema.Array(
          Schema.Struct({
            slug: Schema.String,
            vcpus: Schema.Finite,
            memory: Schema.Finite,
            price_hourly: Schema.Finite,
            regions: Schema.Array(Schema.String),
            available: Schema.Boolean,
          }),
        ),
      }),
    ).pipe(
      Effect.map((reply) => ({
        currency: "$",
        offers: reply!.sizes
          .filter((one) => SIZES.test(one.slug) && one.regions.includes(region) && one.memory >= 4096)
          .map(({ slug, vcpus, memory, price_hourly, available }) => ({
            size: slug,
            cpus: vcpus,
            memoryGb: memory / 1024,
            price: millionths(price_hourly),
            unavailable: available ? null : "DigitalOcean does not offer it now.",
          })),
        left: null,
      })),
      provide,
    ),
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
          Schema.decodeUnknownEffect(Address)({
            host: reply!.droplet.networks.v4.find(({ type }) => type === "public")?.ip_address,
            port: 22,
            user: USER,
          }),
        ),
        Effect.mapError((cause) =>
          cause instanceof CloudError
            ? cause
            : new CloudError({ detail: "DigitalOcean did not say where the machine is.", cause }),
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
  endsItself: false,
  connect,
};
