import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

export class CloudError extends Schema.TaggedError<CloudError>()("CloudError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * All that a provider has to offer. The machine sets itself up and talks to the bucket only, so an
 * adapter needs no way in, no snapshots and no image of ours.
 */
export interface Cloud {
  /**
   * Rents an x86_64 Linux machine and returns its ID. It runs `boot` once with bash, as a user who
   * can use systemd, `sudo` without a password, and Docker. The provider ends it after `seconds`,
   * also when nobody asks.
   *
   * `boot` holds keys. A provider that lets every process on the machine read it back, as many do at
   * 169.254.169.254, needs another way to pass them.
   */
  readonly create: (input: {
    readonly name: string;
    /** In the provider's own words. */
    readonly size: string | undefined;
    readonly seconds: number;
    readonly boot: string;
  }) => Effect.Effect<string, CloudError>;
  /** Finds a machine whose creation got no answer, and confirms that one is gone. */
  readonly find: (name: string) => Effect.Effect<string | undefined, CloudError>;
  /** Deletes the machine and its disk. Also succeeds if it is gone already. */
  readonly remove: (id: string) => Effect.Effect<void, CloudError>;
}

const messageIn = (text: string): string | undefined => {
  try {
    const { message } = JSON.parse(text) as { readonly message?: unknown };
    return typeof message === "string" ? message : undefined;
  } catch {
    return undefined;
  }
};

/** Sends JSON and reads JSON. An answer that is not 2xx is an error, except those in `accept`. */
const api = (provider: string, base: string, headers: Record<string, string>) =>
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
    const http = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.make(method)(`${base}${path}`, {
      headers: { ...headers, ...options.headers },
    });
    const { status, text } = yield* http
      .execute(
        options.body === undefined
          ? request
          : HttpClientRequest.bodyText(request, JSON.stringify(options.body), "application/json"),
      )
      .pipe(
        Effect.flatMap((response) =>
          Effect.map(response.text, (body) => ({ status: response.status, text: body })),
        ),
        Effect.timeout("90 seconds"),
        Effect.mapError(
          (cause) => new CloudError({ detail: `${provider} does not answer.`, cause }),
        ),
      );
    if (options.accept?.includes(status)) return undefined;
    if (status < 200 || status > 299)
      return yield* new CloudError({
        detail: `${provider} refused: ${messageIn(text) ?? `HTTP ${status} ${text.slice(0, 300)}`}`,
      });
    return yield* Schema.decodeEffect(Schema.fromJsonString(reply))(text).pipe(
      Effect.mapError(
        (cause) => new CloudError({ detail: `${provider}'s answer was unreadable.`, cause }),
      ),
    );
  });

const BoatSandbox = Schema.Struct({ id: Schema.NonEmptyString, name: Schema.NullOr(Schema.String) });

const boat = Effect.fn("clouds.boat")(function* (key: string) {
  const http = yield* HttpClient.HttpClient;
  const call = api("Boat", "https://boat.dev/api/v1", { authorization: `Bearer ${key}` });
  const provide = Effect.provideService(HttpClient.HttpClient, http);
  return {
    create: ({ name, size, seconds, boot }) =>
      call("POST", "/sandboxes", Schema.Struct({ sandbox: BoatSandbox }), {
        headers: { "idempotency-key": name },
        body: {
          name,
          ...(size === undefined ? {} : { type: size }),
          ttlSeconds: seconds,
          setupScript: boot,
          // None of the account's own secrets, no copies of the disk, no logs of what it prints.
          noEnv: true,
          snapshots: false,
          monitoring: false,
        },
      }).pipe(
        Effect.map((reply) => reply!.sandbox.id),
        provide,
      ),
    find: (name) =>
      call(
        "GET",
        `/sandboxes?name=${encodeURIComponent(name)}`,
        Schema.Struct({ sandboxes: Schema.Array(BoatSandbox) }),
      ).pipe(
        Effect.map((reply) => reply!.sandboxes.find((one) => one.name === name)?.id),
        provide,
      ),
    remove: (id) =>
      call("DELETE", `/sandboxes/${encodeURIComponent(id)}`, Schema.Struct({}), {
        headers: { "x-ascii-confirm-delete": id },
        accept: [404],
      }).pipe(Effect.asVoid, provide),
  } satisfies Cloud as Cloud;
});

/** By the name that `roamspace cloud add` takes. */
export const CLOUDS: Readonly<
  Record<string, (key: string) => Effect.Effect<Cloud, never, HttpClient.HttpClient>>
> = { boat };
