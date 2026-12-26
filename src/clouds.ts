import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

export class CloudError extends Schema.TaggedError<CloudError>()("CloudError", {
  detail: Schema.String,
  /** The provider said no. Without this, what was asked may have happened. */
  refused: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export const Address = Schema.Struct({
  // They end up in an SSH configuration.
  host: Schema.String.check(Schema.isPattern(/^[\w.:-]+$/u)),
  port: Schema.Int,
  user: Schema.String.check(Schema.isPattern(/^[\w-]+$/u)),
});
export type Address = typeof Address.Type;

/** A machine size that a provider rents out, in the provider's own words. */
export interface Offer {
  readonly size: string;
  readonly cpus: number;
  readonly memoryGb: number;
  /** The most that an hour can cost, in millionths of the currency. Null if nobody knows. */
  readonly price: number | null;
  /** Why the owner's account cannot rent it now. */
  readonly unavailable: string | null;
  /** For agents: that is only because it goes over the budget, so the user can approve it. */
  readonly asks?: boolean;
  /** For a machine that also does other things: how many of its CPUs have work now, and its memory. */
  readonly busy?: number;
  /** Its load over 1, 5 and 15 minutes. This also counts what waits for a CPU or a disk. */
  readonly load?: ReadonlyArray<number>;
  readonly memory?: Memory;
}
/** In gigabytes. */
export interface Memory {
  readonly total: number;
  readonly used: number;
}
export interface Offers {
  /** What prices are in, such as "$". Budgets are in the same currency. */
  readonly currency: string;
  readonly offers: ReadonlyArray<Offer>;
  /** What is left at the provider, in words. */
  readonly left: string | null;
  /** Nobody can say beforehand what data that leaves the machine costs, so it is not in the prices. */
  readonly withoutTraffic?: boolean;
}

/** All that a provider has to offer. The machine sets itself up, so an adapter needs no image of ours. */
export interface Cloud {
  /**
   * Rents an x86_64 Linux machine that only the owner of the key can enter. It runs `boot` once with
   * bash, as a user who can use systemd, `sudo` without a password, and Docker. The provider ends it
   * after `seconds`, also when nobody asks, or after the number that this returns.
   *
   * `boot` can hold a key that reads the workspace images for an hour or so, and no other secret.
   */
  readonly create: (input: {
    readonly name: string;
    /** In the provider's own words. */
    readonly size: string | undefined;
    readonly seconds: number;
    readonly boot: string;
  }) => Effect.Effect<{ readonly id: string; readonly seconds: number }, CloudError>;
  /** Agents rent only what has a price here. It must include all that a rental can cost, or say `withoutTraffic`. */
  readonly offers: Effect.Effect<Offers, CloudError>;
  /** Where its SSH server answers, as the user that ran `boot`. */
  readonly address: (id: string) => Effect.Effect<Address, CloudError>;
  /** Finds a machine that can still do something. One that stopped for good does not count. */
  readonly find: (name: string) => Effect.Effect<string | undefined, CloudError>;
  /** Deletes the machine and its disk. Also succeeds if it is gone already. */
  readonly remove: (id: string) => Effect.Effect<void, CloudError>;
}

/** A provider that `roamspace cloud add` takes. */
export interface Provider {
  /** What `--region` needs, such as "a region, such as eu-central-1". Null if there is nothing to choose. */
  readonly region: string | null;
  /**
   * Why only the owner rents here, and not agents. Null if a machine ends on time without anyone at
   * home, and that was seen to work. Without that, an agent's budget would be no limit.
   */
  readonly ownerOnly: string | null;
  readonly connect: (
    key: string,
    region: string,
  ) => Effect.Effect<Cloud, CloudError, HttpClient.HttpClient>;
}

/** For a provider without a time limit of its own. */
export const NO_LIMIT =
  "It does not end a machine by itself: this machine deletes it. If this one is off then, the rented one costs money until it is back.";

const messageIn = (text: string): string | undefined => {
  try {
    const { message, error } = JSON.parse(text) as {
      readonly message?: unknown;
      readonly error?: { readonly message?: unknown };
    };
    const known = message ?? error?.message;
    return typeof known === "string" ? known : undefined;
  } catch {
    return undefined;
  }
};

/** In millionths, rounded up. The small part is for amounts that a computer cannot write exactly. */
export const millionths = (amount: number) => Math.ceil(amount * 1_000_000 - 1e-6);

/** Of the shortest month, so that a price per month is never too low per hour. */
export const MONTH_HOURS = 28 * 24;

export const send = (provider: string, request: HttpClientRequest.HttpClientRequest) =>
  Effect.flatMap(HttpClient.HttpClient, (http) => http.execute(request)).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.text, (text) => ({ status: response.status, text })),
    ),
    Effect.timeout("90 seconds"),
    Effect.mapError((cause) => new CloudError({ detail: `${provider} does not answer.`, cause })),
  );

/**
 * For a provider that could make a second machine if it is asked again. After an answer that says
 * nothing about the machine, this looks for it instead.
 */
export const makeOnce = Effect.fn("clouds.makeOnce")(function* <R, S>(
  make: Effect.Effect<string, CloudError, R>,
  find: Effect.Effect<string | undefined, CloudError, S>,
) {
  const made = yield* Effect.result(make);
  if (made._tag === "Success") return made.success;
  if (made.failure.refused === true) return yield* made.failure;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const found = yield* Effect.orElseSucceed(find, () => undefined);
    if (found !== undefined) return found;
    yield* Effect.sleep("5 seconds");
  }
  return yield* new CloudError({ detail: made.failure.detail, refused: false });
});

/** Who runs `boot` on a machine that had only root. */
export const USER = "roamspace";
/** For providers where it is not part of the size. */
export const DISK_GB = 60;
/** For the others. The workspace image and a project have to fit. */
export const LEAST_DISK_GB = 40;

/** Where a machine answers that started with `firstStart`. */
export const addressOf = (provider: string, host: string | undefined) =>
  Schema.decodeUnknownEffect(Address)({ host, port: 22, user: USER }).pipe(
    Effect.mapError(
      (cause) => new CloudError({ detail: `${provider} did not say where the machine is.`, cause }),
    ),
  );

/**
 * The first start of a plain Ubuntu machine, as root: makes it what `Cloud.create` promises, and runs
 * `boot`. With `seconds`, it shuts itself down after that, also after a restart. That comes first, so
 * that nothing that goes wrong later can prevent it.
 */
export const firstStart = (boot: string, seconds?: number): string => `#!/bin/bash
${
  seconds === undefined
    ? ""
    : `cat > /usr/local/sbin/roamspace-end <<END
#!/bin/bash
while [ "\\$(date +%s)" -lt $(($(date +%s) - $(cut -d. -f1 /proc/uptime) + ${seconds})) ]; do sleep 10; done
systemctl poweroff
END
chmod 755 /usr/local/sbin/roamspace-end
cat > /etc/systemd/system/roamspace-end.service <<'END'
[Unit]
Description=Ends this rented machine on time
StartLimitIntervalSec=0
[Service]
ExecStart=/usr/local/sbin/roamspace-end
OOMScoreAdjust=-1000
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
END
systemctl daemon-reload
systemctl enable --now roamspace-end.service || shutdown -P +${Math.ceil(seconds / 60)}
`
}# Some providers set a password for root, and send it by email.
passwd -l root
printf 'PasswordAuthentication no\\nKbdInteractiveAuthentication no\\nPermitRootLogin no\\n' > /etc/ssh/sshd_config.d/00-first.conf
systemctl try-restart ssh
export DEBIAN_FRONTEND=noninteractive
useradd -m -s /bin/bash ${USER}
echo '${USER} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/90-${USER}
chmod 440 /etc/sudoers.d/90-${USER}
for _ in 1 2 3 4 5; do
  apt-get -o DPkg::Lock::Timeout=300 update -q &&
    apt-get -o DPkg::Lock::Timeout=300 install -qy docker.io docker-buildx curl libatomic1 && break
  sleep 10
done
usermod -aG docker ${USER}
# The provider shows this script there, to anyone on the machine. Port 53 has to stay open for Google's DNS.
for _ in $(seq 60); do
  # Docker makes this list when it starts.
  iptables -I DOCKER-USER -d 169.254.169.254 -p tcp --dport 80 -j REJECT && break
  sleep 1
done
base64 -d > /home/${USER}/boot <<< ${Buffer.from(boot).toString("base64")}
chown ${USER}: /home/${USER}/boot
chmod 600 /home/${USER}/boot
# Not with sudo: that refuses while the password that a provider gave root has to be changed.
exec runuser -l ${USER} -c "bash /home/${USER}/boot"
`;

/** Sends and reads JSON. An answer that is not 2xx is an error, except those in `accept`. */
export const api = (provider: string, base: string, headers: Record<string, string>) =>
  Effect.fn("clouds.api")(function* <A, I>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    reply: Schema.Codec<A, I>,
    options: {
      readonly body?: unknown;
      readonly headers?: Record<string, string>;
      readonly accept?: ReadonlyArray<number>;
    } = {},
  ) {
    const request = HttpClientRequest.make(method)(`${base}${path}`, {
      headers: { ...headers, ...options.headers },
    });
    const { status, text } = yield* send(
      provider,
      options.body === undefined
        ? request
        : HttpClientRequest.bodyText(request, JSON.stringify(options.body), "application/json"),
    );
    if (options.accept?.includes(status)) return undefined;
    if (status < 200 || status > 299)
      return yield* new CloudError({
        detail: `${provider} answered: ${messageIn(text) ?? `HTTP ${status} ${text.slice(0, 300)}`}`,
        // A timeout, a conflict with an earlier try, or trouble of its own says nothing about that try.
        refused: status < 500 && status !== 408 && status !== 409,
      });
    return yield* Schema.decodeEffect(Schema.fromJsonString(reply))(text).pipe(
      Effect.mapError(
        (cause) => new CloudError({ detail: `${provider}'s answer was unreadable.`, cause }),
      ),
    );
  });

const BoatSandbox = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NullOr(Schema.String),
  state: Schema.String,
});
/** Its disk is erased by then, because it has no snapshots. */
const BOAT_ENDED = ["archived", "error", "cancelled"];

const BoatCreated = Schema.Struct({
  ttlSeconds: Schema.NullOr(Schema.Finite),
  sandbox: BoatSandbox,
});

/** Its API has only the price of `default`. The rest is from https://docs.boat.dev/pricing, 2026-12-23. */
const BOAT_SIZES = [
  { size: "small", cpus: 2, memoryGb: 4, factor: 0.5 },
  { size: "default", cpus: 4, memoryGb: 8, factor: 1 },
  { size: "large", cpus: 8, memoryGb: 16, factor: 2 },
  { size: "xlarge", cpus: 16, memoryGb: 32, factor: 50 / 9 },
];
const BoatLimits = Schema.Struct({
  canStart: Schema.Boolean,
  /** Null if starts above the plan's number fail. Otherwise they cost money. */
  startLimitsWithWallet: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  overagePrices: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ vmHourDollars: Schema.Finite })),
  ),
  planIncluded: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ vmHours: Schema.Finite, vmHoursRemaining: Schema.Finite })),
  ),
  machineTypes: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      available: Schema.Boolean,
      reason: Schema.NullOr(Schema.String),
    }),
  ),
});

const connectBoat = Effect.fn("clouds.boat")(function* (key: string) {
  const http = yield* HttpClient.HttpClient;
  const call = api("Boat", "https://boat.dev/api/v1", { authorization: `Bearer ${key}` });
  const provide = Effect.provideService(HttpClient.HttpClient, http);
  return {
    create: ({ name, size, seconds, boot }) => {
      let unclear = false;
      return call("POST", "/sandboxes", BoatCreated, {
        // The same key returns the same machine, so asking again is safe.
        headers: { "idempotency-key": name },
        body: {
          name,
          ...(size === undefined ? {} : { type: size }),
          ttlSeconds: seconds,
          setupScript: boot,
          // None of the account's own secrets, no copies of the disk, no logs of what it prints.
          noEnv: true,
          // Not for the other members of an organization.
          visibility: "private",
          snapshots: false,
          monitoring: false,
        },
      }).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            unclear ||= error.refused !== true;
          }),
        ),
        Effect.retry({
          times: 5,
          schedule: Schedule.spaced("5 seconds"),
          while: (error) => error.refused !== true,
        }),
        // A later refusal says nothing about the first try.
        Effect.mapError((error) =>
          unclear ? new CloudError({ detail: error.detail, refused: false }) : error,
        ),
        // Null means that it never ends.
        Effect.map((reply) => ({ id: reply!.sandbox.id, seconds: reply!.ttlSeconds ?? 0 })),
        provide,
      );
    },
    offers: call("GET", "/limits", BoatLimits).pipe(
      Effect.map((reply) => {
        const { canStart, startLimitsWithWallet, overagePrices, planIncluded, machineTypes } = reply!;
        const now = !canStart
          ? "Boat starts no machine for this account now."
          : startLimitsWithWallet !== null
            ? "Boat could charge extra for a start. The owner can turn that off with `boat billing extra-starts fail`."
            : null;
        return {
          currency: "$",
          offers: BOAT_SIZES.map(({ size, cpus, memoryGb, factor }) => {
            const type = machineTypes.find((one) => one.type === size);
            return {
              size,
              cpus,
              memoryGb,
              // Also when hours are included in the plan: the next ones are not.
              price:
                overagePrices
                  ? millionths(overagePrices.vmHourDollars * factor)
                  : null,
              unavailable:
                type?.available === true ? now : (type?.reason ?? "Boat does not offer it."),
            };
          }),
          left: planIncluded
            ? `${Math.floor(planIncluded.vmHoursRemaining)} of ${Math.floor(planIncluded.vmHours)} hours of default are left in the plan`
            : null,
        };
      }),
      provide,
    ),
    address: (id) =>
      call(
        "GET",
        `/sandboxes/${encodeURIComponent(id)}`,
        Schema.Struct({
          sandbox: Schema.Struct({
            ip: Schema.NullOr(Schema.String),
            sshEndpoint: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        }),
      ).pipe(
        Effect.flatMap((reply) => {
          const { ip, sshEndpoint } = reply!.sandbox;
          // IPv4 for a machine that has only IPv6. Not every owner has that.
          const [host, port] = sshEndpoint?.split(":") ?? [ip, "22"];
          return Schema.decodeUnknownEffect(Address)({ host, port: Number(port), user: "user" });
        }),
        Effect.mapError((cause) =>
          cause instanceof CloudError
            ? cause
            : new CloudError({ detail: "Boat did not say where the machine is.", cause }),
        ),
        provide,
      ),
    find: (name) =>
      call(
        "GET",
        `/sandboxes?name=${encodeURIComponent(name)}`,
        Schema.Struct({ sandboxes: Schema.Array(BoatSandbox) }),
      ).pipe(
        Effect.map(
          (reply) =>
            reply!.sandboxes.find((one) => one.name === name && !BOAT_ENDED.includes(one.state))?.id,
        ),
        provide,
      ),
    remove: (id) =>
      call("DELETE", `/sandboxes/${encodeURIComponent(id)}`, Schema.Struct({}), {
        headers: { "x-ascii-confirm-delete": id },
        accept: [404],
      }).pipe(Effect.asVoid, provide),
  } satisfies Cloud as Cloud;
});

export const boat: Provider = { region: null, ownerOnly: null, connect: connectBoat };
