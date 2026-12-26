import * as NodeCryptoCore from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as WorkspaceMachine from "../src/Machine.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";

const rental = (cloud: string) => ({
  ...{ name: "demo", workspace: "w", machine: "roamspace-1a2b3c4d", cloud, id: "1", until: 9e15, startBy: 9e15 },
  ...{ idleMs: 1, access: null, ending: false, stop: false, seenAt: 0, problem: null },
});

/** A machine that is set up, with a Hetzner and a DigitalOcean where only `keys` work. */
const withMachine = <A, E>(
  use: (world: {
    readonly machine: WorkspaceMachine.WorkspaceMachine["Service"];
    readonly keys: Set<string>;
    readonly servers: Map<string, ReadonlyArray<{ readonly id: number }>>;
    readonly budgets: Map<string, unknown>;
    /** Makes a workspace with this name. */
    readonly record: (name: string) => void;
    readonly added: () => unknown;
    readonly rents: (cloud: string) => void;
  }) => Effect.Effect<A, E>,
) => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "roamspace-machine-"));
  const write = (file: string, value: unknown) => NodeFS.writeFileSync(NodePath.join(home, file), JSON.stringify(value));
  write("machine.json", { name: "home", engine: ["true"], dns: [] });
  write("storage.json", {
    ...{ endpoint: "https://s3.example.com", bucket: "b", prefix: "p", region: "auto" },
    ...{ accessKeyId: "id", secretAccessKey: "secret" },
  });
  const keys = new Set(["one", "two"]);
  const servers = new Map<string, ReadonlyArray<{ readonly id: number }>>();
  const budgets = new Map<string, unknown>();
  const records = new Map<string, unknown>();
  const http = HttpClient.make((asked) =>
    Effect.sync(() => {
      const reply = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(asked, new Response(JSON.stringify(body), { status, headers: { etag: '"1"' } }));
      const budget = /\/budgets\/(\w+)\.json/u.exec(asked.url)?.[1];
      if (budget !== undefined && asked.method === "PUT") {
        budgets.set(budget, JSON.parse(new TextDecoder().decode(asked.body._tag === "Uint8Array" ? asked.body.body : undefined)));
        return reply(200, {});
      }
      if (budget !== undefined) return budgets.has(budget) ? reply(200, budgets.get(budget)) : reply(404, {});
      const name = /\/(?:workspaces|records)\/([\w-]+)\.json/u.exec(asked.url)?.[1];
      if (name !== undefined) return records.has(name) ? reply(200, records.get(name)) : reply(404, {});
      const key = asked.headers.authorization?.slice("Bearer ".length) ?? "";
      if (!keys.has(key)) return reply(401, { message: "No." });
      if (asked.url.includes("/servers")) return reply(200, { servers: servers.get(key) ?? [] });
      if (asked.url.includes("/pricing"))
        return reply(200, {
          pricing: {
            currency: "EUR",
            primary_ips: [
              { type: "ipv4", prices: ["fsn1", "hel1"].map((location) => ({ location, price_hourly: { gross: "0.001" } })) },
            ],
          },
        });
      return reply(200, {
        meta: { pagination: { next_page: null } },
        server_types: [
          {
            ...{ name: "cpx32", cores: 4, memory: 8, disk: 160, architecture: "x86" },
            prices: ["fsn1", "hel1"].map((location) => ({ location, price_hourly: { gross: "0.01" } })),
            locations: ["fsn1", "hel1"].map((name) => ({ name, available: true })),
          },
        ],
      });
    }),
  );
  return Effect.gen(function* () {
    const machine = yield* WorkspaceMachine.WorkspaceMachine;
    return yield* use({
      machine,
      ...{ keys, servers, budgets },
      record: (name) =>
        records.set(name, {
          ...{ version: 1, workspace: NodeCryptoCore.randomUUID(), epoch: 1, claim: "c", machine: "home", image: "i" },
          ...{ state: "active", snapshot: null, savedAt: null },
        }),
      added: () => {
        const file = NodePath.join(home, "clouds.json");
        return NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : {};
      },
      rents: (cloud) => {
        NodeFS.mkdirSync(NodePath.join(home, "rentals"), { recursive: true });
        write("rentals/roamspace-1a2b3c4d.json", rental(cloud));
      },
    });
  }).pipe(
    Effect.provide(
      WorkspaceMachine.layer({ home }).pipe(
        Layer.provide(ProcessRunner.layer),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(home, { recursive: true, force: true }))),
  );
};

it.live("a provider is only added with a key and a place that work", () =>
  withMachine(({ machine, added }) =>
    Effect.gen(function* () {
      for (const [cloud, key, region, why] of [
        ["nobody", "one", null, "cannot rent from nobody"],
        ["hetzner", "one", null, "Say where to rent, with --region"],
        ["boat", "one", "fsn1", "Leave out --region"],
        ["hetzner", "bad", "fsn1", "No."],
        ["hetzner", "one", "moon1", "has nothing to rent in moon1"],
      ] as const)
        assert.include((yield* Effect.flip(machine.addCloud(cloud, key, region))).message, why);
      assert.deepStrictEqual(added(), {});
      yield* machine.addCloud("hetzner", "one", "fsn1");
      assert.deepStrictEqual(added(), { hetzner: { key: "one", region: "fsn1" } });
    }),
  ),
);

it.live("another key or region has to find what is rented, or nothing would end that", () =>
  withMachine(({ machine, added, keys, servers, rents }) =>
    Effect.gen(function* () {
      yield* machine.addCloud("hetzner", "one", "fsn1");
      rents("digitalocean");
      yield* machine.addCloud("hetzner", "two", "fsn1");
      yield* machine.addCloud("hetzner", "one", "fsn1");
      rents("hetzner");
      assert.lengthOf(yield* machine.rentals, 1);
      // Of another project, whether the old one still works or not.
      for (const gone of [undefined, "one"]) {
        if (gone !== undefined) keys.delete(gone);
        const no = yield* Effect.flip(machine.addCloud("hetzner", "two", "fsn1"));
        assert.include(no.message, "roamspace-1a2b3c4d is still rented from hetzner");
      }
      assert.deepStrictEqual(added(), { hetzner: { key: "one", region: "fsn1" } });
      servers.set("two", [{ id: 1 }]);
      yield* machine.addCloud("hetzner", "two", "fsn1");
      assert.deepStrictEqual(added(), { hetzner: { key: "two", region: "fsn1" } });
      servers.clear();
      assert.include((yield* Effect.flip(machine.addCloud("hetzner", "two", "hel1"))).message, "in hel1");
      yield* machine.addCloud("hetzner", "two", "hel1", true);
      assert.deepStrictEqual(added(), { hetzner: { key: "two", region: "hel1" } });
    }),
  ),
);

it.live("agents can get a budget at each provider, and a maximum for all together", () =>
  withMachine(({ machine, budgets, record }) =>
    Effect.gen(function* () {
      const limits = { month: 5_000_000, sizes: ["small"], hours: 2 };
      budgets.set("boat", { policies: [{ name: "demo", workspace: "w", ...limits }], rentals: [] });
      // These get as far as the key, whatever there is at another provider.
      for (const cloud of ["google", "aws"])
        assert.include((yield* Effect.flip(machine.setBudget(cloud, ["demo"], limits))).message, `There is no key for ${cloud}`);
      assert.include((yield* Effect.flip(machine.setTotal(["nobody"], 1_000_000))).message, "There is no workspace nobody");
      record("demo");
      yield* machine.setTotal(["demo"], 7_000_000);
      const [total] = yield* machine.totals;
      assert.deepInclude(total, { name: "demo", month: 7_000_000, spent: 0 });
      yield* machine.setTotal(null, null);
      assert.deepStrictEqual(yield* machine.totals, []);
    }),
  ),
);

it.live("agents get no budget and no machine where only the owner rents, and an old budget can end", () =>
  withMachine(({ machine, budgets }) =>
    Effect.gen(function* () {
      const limits = { month: 5_000_000, sizes: ["cpx32"], hours: 2 };
      yield* machine.addCloud("hetzner", "one", "fsn1");
      for (const cloud of ["hetzner", "digitalocean"]) {
        const why = `Agents cannot rent from ${cloud}`;
        budgets.set(cloud, { policies: [{ name: "demo", workspace: "w", ...limits }], rentals: [] });
        assert.include((yield* Effect.flip(machine.setBudget(cloud, ["demo"], limits))).message, why);
        const rented = yield* Effect.flip(
          machine.burst({
            ...{ name: "demo", cloud, size: "cpx32", hours: 1, idleMinutes: 15, tell: () => Effect.void },
            agent: { size: "cpx32", price: 1 },
          }),
        );
        assert.include(rented.message, why);
        // That needs no key.
        yield* machine.setBudget(cloud, null, null);
        assert.deepStrictEqual(budgets.get(cloud), { policies: [], rentals: [] });
      }
    }),
  ),
);
