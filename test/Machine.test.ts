import * as NodeCryptoCore from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Command } from "effect/cli";
import { HttpClient, HttpClientResponse } from "effect/http";

import { command } from "../src/cli.ts";
import * as WorkspaceMachine from "../src/Machine.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import { seal, unseal } from "../src/secrets.ts";

const rental = (cloud: string) => ({
  ...{ name: "demo", label: "rented-small", workspace: "w", machine: "roamspace-1a2b3c4d", cloud, id: "1", until: 9e15, startBy: 9e15 },
  ...{ idleMs: 1, access: null, ending: false, stop: false, seenAt: 0, problem: null },
});

const GOOGLE_KEY = JSON.stringify({
  ...{ project_id: "p", client_email: "machine-test@example.com" },
  private_key: NodeCryptoCore.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }),
});
const sku = (description: string) => ({
  ...{ description, category: { usageType: "OnDemand" }, serviceRegions: ["europe-west4"] },
  pricingInfo: [{ pricingExpression: { tieredRates: [{ unitPrice: { nanos: 1_000_000 } }] } }],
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
    /** Runs `roamspace cloud budget` with these options. Gives what it printed, or why not. */
    readonly budget: (...args: ReadonlyArray<string>) => Effect.Effect<string>;
  }) => Effect.Effect<A, E>,
) => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "roamspace-machine-"));
  const write = (file: string, value: unknown) => NodeFS.writeFileSync(NodePath.join(home, file), JSON.stringify(value));
  write("machine.json", { name: "home", engine: ["true"], dns: [] });
  const key = "the save key";
  NodeFS.writeFileSync(NodePath.join(home, "save.key"), key);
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
      const budget = /\/settings\/budgets\/(\w+)\.json/u.exec(asked.url)?.[1];
      if (budget !== undefined && asked.method === "PUT") {
        budgets.set(budget, JSON.parse(unseal(key, new TextDecoder().decode(asked.body._tag === "Uint8Array" ? asked.body.body : undefined), `settings budgets/${budget}`)!));
        return reply(200, {});
      }
      if (budget !== undefined) return budgets.has(budget) ? reply(200, JSON.parse(seal(key, JSON.stringify(budgets.get(budget)), `settings budgets/${budget}`))) : reply(404, {});
      // Up to 0.31.0, they were here.
      if (asked.url.includes("/budgets/")) return reply(404, {});
      const name = /\/(?:workspaces|records)\/([\w-]+)\.json/u.exec(asked.url)?.[1];
      if (name !== undefined) return records.has(name) ? reply(200, records.get(name)) : reply(404, {});
      if (asked.url.includes("oauth2.googleapis")) return reply(200, { access_token: "t", expires_in: 3600 });
      if (asked.url.includes("/skus"))
        return reply(200, { skus: ["E2 Instance Core in", "E2 Instance Ram in", "Balanced PD Capacity in"].map(sku) });
      if (asked.url.includes("compute.googleapis")) return reply(asked.url.includes("/instances/") ? 404 : 200, {});
      const bearer = asked.headers.authorization?.slice("Bearer ".length) ?? "";
      if (!keys.has(bearer)) return reply(401, { message: "No." });
      if (asked.url.includes("/servers")) return reply(200, { servers: servers.get(bearer) ?? [] });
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
  const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Layer.succeed(HttpClient.HttpClient, http));
  const budget = (...args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const lines: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
      const done = yield* Effect.result(
        Command.runWith(command, { version: "test" })(["cloud", "budget", "--home", home, ...args]),
      );
      log.mockRestore();
      return done._tag === "Success" ? lines.join("\n") : `error: ${(done.failure as Error).message}`;
    }).pipe(Effect.provide(platform)) as Effect.Effect<string>;
  return Effect.gen(function* () {
    const machine = yield* WorkspaceMachine.WorkspaceMachine;
    return yield* use({
      machine,
      ...{ keys, servers, budgets, budget },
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

it.live("a command that is wrong changes nothing, and each one does one thing", () =>
  withMachine(({ budgets, record, budget }) =>
    Effect.gen(function* () {
      const limits = { month: 5_000_000, sizes: ["small"], hours: 2 };
      record("demo");
      assert.include(yield* budget(), "Add a cloud provider first");
      budgets.set("boat", { policies: [{ name: "demo", workspace: "w", ...limits }], rentals: [] });
      assert.include(yield* budget("--total", "8", "--for", "demo"), "demo: $8.00 per month, of which $0.00 is used.");
      const before = JSON.stringify([...budgets]);
      for (const [args, why] of [
        [["boat", "--total", "9", "--for", "demo"], "Leave out boat"],
        [["--total", "none"], "with --for"],
        [["--total", "0", "--for", "demo"], "0.01 to 10000"],
        [["--total", "lots", "--for", "demo"], "0.01 to 10000"],
        [["--total", "9", "--for", "nobody"], "no workspace nobody"],
        [["boat", "--month", "1", "--sizes", "small", "--for", "demo", "--total", "none"], "one at a time"],
        [["--off", "--total", "none", "--for", "demo"], "one at a time"],
        [["--off", "--hours", "2"], "one at a time"],
        [["boat", "--month", "0", "--sizes", "small", "--for", "demo"], "0.01 to 10000"],
        [["boat", "--month", "1", "--for", "demo"], "--month, --sizes and --for together"],
        [["--for", "demo"], "Use --for together with"],
        [["google"], "no key and no budget for google"],
      ] as const)
        assert.include(yield* budget(...args), why, args.join(" "));
      assert.strictEqual(JSON.stringify([...budgets]), before);
      // This machine has no key for it, and still shows what there is.
      const shown = yield* budget();
      assert.include(shown, "Agents may rent from boat in:\n  demo: $5.00 per month");
      assert.include(shown, "There is no key for boat here");
      // A name with a mistake in it ends nothing, and this says so.
      assert.include(yield* budget("--off", "--for", "dmeo"), "These still may: demo at boat.");
      assert.include(yield* budget("--off", "--for", "demo"), "Nobody else may.");
      assert.deepStrictEqual(budgets.get("boat"), { policies: [], rentals: [] });
      yield* budget("--total", "none", "--for", "demo");
      assert.deepStrictEqual(budgets.get("total"), { caps: [] });
    }),
  ),
);

it.live("a maximum of an earlier workspace with the same name does not go unnoticed", () =>
  withMachine(({ machine, budgets, record }) =>
    Effect.gen(function* () {
      record("demo");
      yield* machine.setTotal(["demo"], 1_000_000);
      // It was deleted and made again.
      record("demo");
      assert.isFalse(JSON.stringify(budgets.get("total")).includes("undefined"));
      yield* machine.addCloud("google", GOOGLE_KEY, "europe-west4-a");
      const limits = { month: 5_000_000, sizes: ["e2-standard-2"], hours: 2 };
      assert.include((yield* Effect.flip(machine.setBudget("google", ["demo"], limits))).message, "from an earlier workspace with that name");
      yield* machine.setTotal(["demo"], 1_000_000);
      yield* machine.setBudget("google", ["demo"], limits);
      assert.lengthOf((yield* machine.totals), 1);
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
