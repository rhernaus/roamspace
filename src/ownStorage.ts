/**
 * The storage that roamspace runs itself, for owners who name no bucket: a small S3 server on one of their machines.
 * It only listens on that machine. The others reach it through Tailscale, which encrypts it and lets in nobody else.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeDns from "node:dns/promises";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import * as Schema from "effect/Schema";

import type { WorkspaceStorage } from "./Records.ts";

/** Version 1.12.0. It has to support conditional writes, which `verify` in src/Records.ts proves at each setup. */
export const SERVER_IMAGE =
  "docker.io/versity/versitygw@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158";
export const SERVER_PATH = "/usr/local/bin/versitygw";
/** Part of the program's name, so that a newer one replaces it. */
export const SERVER_VERSION = "1.12.0";

const FIRST_PORT = 7171;
/** The ones that Tailscale can also put on the internet come first. */
const TAILSCALE_PORTS = [8443, 10000, 8444, 8445, 8446];

/** Kept next to the data, so that a copy of the folder is all that another machine needs. */
export const OwnStorage = Schema.Struct({
  /** Made once. It says which storage this is, wherever it runs. */
  bucket: Schema.String.check(Schema.isPattern(/^roamspace-[0-9a-f]{16}$/u)),
  port: Schema.Int,
  accessKeyId: Schema.String.check(Schema.isPattern(/^[0-9a-z]+$/u)),
  secretAccessKey: Schema.String.check(Schema.isPattern(/^[0-9a-f]+$/u)),
});
export type OwnStorage = typeof OwnStorage.Type;

export const makeOwnStorage = (port: number): OwnStorage => ({
  bucket: `roamspace-${NodeCrypto.randomBytes(8).toString("hex")}`,
  port,
  accessKeyId: "roamspace",
  secretAccessKey: NodeCrypto.randomBytes(32).toString("hex"),
});

const localOf = (port: number) => `http://127.0.0.1:${port}`;

/** How this machine itself uses it: directly, so that it needs no Tailscale for its own saves. */
export const storageOf = (own: OwnStorage): WorkspaceStorage => ({
  endpoint: localOf(own.port),
  bucket: own.bucket,
  prefix: "home",
  region: "us-east-1",
  accessKeyId: own.accessKeyId,
  secretAccessKey: own.secretAccessKey,
  own: true,
});

export const serverSettings = (own: OwnStorage) =>
  `ROOT_ACCESS_KEY=${own.accessKeyId}\nROOT_SECRET_KEY=${own.secretAccessKey}\n`;

/** What the server gets. Without `--fsync`, a record that it confirmed can be gone after a power cut. */
export const serverArgs = (own: OwnStorage, data: string) => [
  ...["--port", `127.0.0.1:${own.port}`, "--region", "us-east-1", "--quiet"],
  ...["posix", "--fsync", data],
];

/** One that nothing listens on now. */
export const freePort = async (): Promise<number> => {
  for (let port = FIRST_PORT; port < FIRST_PORT + 100; port += 1) {
    const isFree = await new Promise<boolean>((resolve) => {
      const server = NodeNet.createServer();
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
    });
    if (isFree) return port;
  }
  throw new Error(`Ports ${FIRST_PORT} to ${FIRST_PORT + 99} are all in use.`);
};

/** What `tailscale serve status --json` says, as far as it matters here. */
const ServeStatus = Schema.Struct({
  TCP: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  Web: Schema.optionalKey(
    Schema.NullOr(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          Handlers: Schema.optionalKey(
            Schema.NullOr(Schema.Record(Schema.String, Schema.Struct({ Proxy: Schema.optionalKey(Schema.String) }))),
          ),
        }),
      ),
    ),
  ),
});
const decodeStatus = Schema.decodeUnknownSync(Schema.fromJsonString(ServeStatus));

/** The address on the tailnet that leads to `port`, if there is one, and otherwise a port there that is free. */
export const readServe = (json: string, port: number) => {
  const { TCP, Web } = decodeStatus(json.trim() || "{}");
  const web = Object.entries(Web ?? {});
  // Not one that somebody made without HTTPS.
  const isSecure = (host: string) => (TCP?.[host.split(":").at(-1)!] as { HTTPS?: boolean } | undefined)?.HTTPS === true;
  const found = web.find(([host, { Handlers }]) => isSecure(host) && Handlers?.["/"]?.Proxy === localOf(port))?.[0];
  const taken = new Set([...Object.keys(TCP ?? {}), ...web.map(([host]) => host.split(":").at(-1)!)]);
  return {
    address: found === undefined ? undefined : `https://${found.replace(/:443$/u, "")}`,
    free: TAILSCALE_PORTS.find((one) => !taken.has(String(one))),
  };
};

export const portOf = (address: string) => Number(new URL(address).port || 443);
/** `serve` is for the tailnet, and `funnel` for everyone. */
export const serveCommand = (what: "serve" | "funnel", tailnetPort: number, port: number) =>
  ["tailscale", what, "--bg", `--https=${tailnetPort}`, localOf(port)] as const;

/**
 * Whether machines outside the tailnet can reach it. Funnel can be on for another port of the same name, and this
 * machine can be another one than where it was turned on. So this goes the way that they go: a public name server, and
 * then the public address.
 */
export const isOnInternet = async (address: string): Promise<boolean> => {
  const { hostname } = new URL(address);
  const resolver = new NodeDns.Resolver({ timeout: 3000, tries: 2 });
  resolver.setServers(["1.1.1.1", "8.8.8.8"]);
  const [host] = await resolver.resolve4(hostname).catch(() => []);
  if (host === undefined) return false;
  return new Promise((resolve) => {
    const asked = NodeHttps.request(
      { host, port: portOf(address), servername: hostname, headers: { host: new URL(address).host }, timeout: 10_000 },
      (answer) => {
        answer.resume();
        // Without a key, the storage refuses.
        resolve(answer.statusCode === 403);
      },
    );
    asked.on("timeout", () => asked.destroy());
    asked.on("error", () => resolve(false));
    asked.end();
  });
};
