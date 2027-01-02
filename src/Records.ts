import * as NodeCrypto from "node:crypto";

import { AwsV4Signer } from "aws4fetch";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

/** What someone calls a place. It is in the name of a file too. */
export const PlaceName = Schema.String.check(Schema.isPattern(/^[a-z0-9][\w.-]{0,62}$/iu));
export const WorkspaceStorage = Schema.Struct({
  /** Without encryption only on this machine itself. */
  endpoint: Schema.String.check(Schema.isPattern(/^(?:https:\/\/[^/?#\s]+|http:\/\/127\.0\.0\.1:\d+)$/u)),
  bucket: Schema.NonEmptyString,
  prefix: Schema.String.check(Schema.isPattern(/^[\w.-]+(?:\/[\w.-]+)*$/u)),
  region: Schema.NonEmptyString,
  accessKeyId: Schema.NonEmptyString,
  secretAccessKey: Schema.NonEmptyString,
  sessionToken: Schema.optionalKey(Schema.NonEmptyString),
  /** roamspace runs it, on one of the owner's machines. See src/ownStorage.ts. */
  own: Schema.optionalKey(Schema.Boolean),
  /** Where other machines reach it, if that is not the endpoint. */
  address: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^https:\/\/[^/?#\s]+$/u))),
  /** What the owner calls it. Without one, it is called after its bucket, or after the machine that keeps it. */
  name: Schema.optionalKey(PlaceName),
});
export type WorkspaceStorage = typeof WorkspaceStorage.Type;

/** Whoever has the bucket's key can write the record, and these end up in commands. */
const plain = (pattern: RegExp) => Schema.String.check(Schema.isPattern(pattern));

const IMAGE = /^\w[\w.:/@+-]*$/u;

/** Who may run a workspace. Exactly one conditional write wins each change. */
export const WorkspaceRecord = Schema.Struct({
  /**
   * 2 since each workspace has a disk of its own. A roamspace from before that cannot read it, and so never starts it empty. 3 with `storage`,
   * so that one from before 0.34.0 never looks for the saves in the wrong place.
   */
  version: Schema.Literals([1, 2, 3]),
  /** Made once, by `create`. A deleted name can be used again, its old copies and saves cannot. */
  workspace: plain(/^[0-9a-f-]{36}$/u),
  epoch: Schema.Int,
  claim: Schema.NonEmptyString,
  machine: Schema.NonEmptyString,
  image: plain(IMAGE),
  /** Of `codeOfImage`, for an image that is no release of T3 Code. Not there before 0.31.0. */
  imageCode: Schema.optionalKey(plain(/^[0-9a-f]{64}$/u)),
  /**
   * Whether containers work inside, with a helper beside it. Only `false` means no. It was `true` or nothing before 0.20.0. A
   * roamspace from before that starts it without Docker if there is nothing, and forgets a `false`. The volumes stay on the disk.
   */
  docker: Schema.optionalKey(Schema.Boolean),
  /** Gets KVM and the GPU of the machine where it runs, as far as that has them. */
  devices: Schema.optionalKey(Schema.Boolean),
  /** Has a folder for large files that no save has. Which one that is, each machine knows by itself. */
  local: Schema.optionalKey(Schema.Boolean),
  /** Such as `Europe/Amsterdam`. Without it, the container's own, which is UTC. */
  timeZone: Schema.optionalKey(plain(/^[A-Za-z][\w+-]*(?:\/[\w+-]+)*$/u)),
  /**
   * `deleting` still has saves to remove. `deleted` stays in the bucket, so a machine that was
   * away learns about it. `moved` is one of a storage that 0.32.0 or older moved to another place. It is `saved` there.
   */
  state: Schema.Literals(["active", "saved", "moved", "deleting", "deleted"]),
  snapshot: Schema.NullOr(plain(/^[0-9a-f]{64}$/u)),
  /** The save has the work until then. Before 0.19.0, it was when the upload was done. */
  savedAt: Schema.NullOr(Schema.String),
  /** Where its saves are, by the name of that place: see `makePrimaries` in src/copying.ts. Without this, they are beside this record. */
  storage: Schema.optionalKey(PlaceName),
  /** How many saves were published. Missing in a record of before 0.18.0. */
  saves: Schema.optionalKey(Schema.Int),
  /** The last claims before this one. So a machine knows whether an older copy of the storage is from before what it runs. */
  before: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** How many saves each of the last of those had when the next one came. The last is of the last claim. Not there before 0.34.0. */
  counts: Schema.optionalKey(Schema.Array(Schema.Int)),
  /** When the whole storage went to another place. Nobody reads it: it only changes the record, so that what someone writes over an older one fails. */
  closed: Schema.optionalKey(Schema.Finite),
});
/** Stricter than what a record can have, for what someone types: after a colon comes a port or a version. */
export const isImage = (image: string) => IMAGE.test(image) && !/:(?!\w)/u.test(image);
export type WorkspaceRecord = typeof WorkspaceRecord.Type;
/** The same workspace, with its saves in another place. */
export const placedIn = ({ storage: _, ...record }: WorkspaceRecord, storage: string | undefined): WorkspaceRecord =>
  storage === undefined ? { ...record, version: 2 } : { ...record, version: 3, storage };

/**
 * Says that someone with the save key chose this image for this workspace. All that a workspace has is open to the programs of its image, and
 * whoever has only the bucket can write another name in a record.
 */
export const codeOfImage = (saveKey: string, { workspace, image }: Pick<WorkspaceRecord, "workspace" | "image">) =>
  NodeCrypto.createHmac("sha256", saveKey.trim()).update(`image ${workspace} ${image}`).digest("hex");

const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkspaceRecord));
export const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(WorkspaceRecord));

const recordKey = (name: string) => `workspaces/${name}.json`;

/** The outcome of a write that fails this way is unknown. */
export class StorageUnavailableError extends Schema.TaggedError<StorageUnavailableError>()(
  "StorageUnavailableError",
  { detail: Schema.String, rejected: Schema.Boolean, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.rejected
      ? `The storage refused this machine's credentials (${this.detail}). Is the storage on another machine of yours? Then run \`roamspace machine add <this machine>\` there. With an S3 bucket, run \`roamspace setup --storage <file>\` here.`
      : `Cannot reach the storage of your workspaces (${this.detail}).`;
  }
}

export class StorageUnsafeError extends Schema.TaggedError<StorageUnsafeError>()(
  "StorageUnsafeError",
  { detail: Schema.String },
) {
  override get message(): string {
    return `This bucket cannot keep two machines from running one workspace: ${this.detail}`;
  }
}

export interface StoredRecord {
  readonly record: WorkspaceRecord;
  readonly etag: string;
}

/** In bytes. Its key is without the prefix of the storage. */
export interface StoredFile {
  readonly key: string;
  readonly size: number;
}
/** All that the storage has, as it is. For src/copying.ts. */
export interface StoredFiles {
  /** What is in this folder, which ends with a slash, or in all of it with "". */
  readonly all: (folder: string) => Effect.Effect<ReadonlyArray<StoredFile>, StorageUnavailableError>;
  /** What is at the top, and the names of the folders there, with a slash. */
  readonly top: Effect.Effect<{ readonly files: ReadonlyArray<StoredFile>; readonly folders: ReadonlyArray<string> }, StorageUnavailableError>;
  readonly read: (key: string) => Effect.Effect<Uint8Array | undefined, StorageUnavailableError>;
  /** In place of what was there. With the hash of what it has, the storage refuses it if it arrives damaged. */
  readonly write: (key: string, bytes: Uint8Array, sha256?: string) => Effect.Effect<void, StorageUnavailableError>;
  readonly remove: (key: string) => Effect.Effect<void, StorageUnavailableError>;
}

export class WorkspaceRecords extends Context.Service<
  WorkspaceRecords,
  {
    readonly read: (
      name: string,
    ) => Effect.Effect<StoredRecord | undefined, StorageUnavailableError>;
    /** Of all workspaces in the bucket, also deleted ones. */
    readonly names: Effect.Effect<ReadonlyArray<string>, StorageUnavailableError>;
    /** Of all that roamspace has in the bucket, in bytes: saves, images and records. */
    readonly size: Effect.Effect<number, StorageUnavailableError>;
    /** Replaces the version `etag` names, or creates it when null. False when another write won. */
    readonly write: (
      name: string,
      record: WorkspaceRecord,
      etag: string | null,
    ) => Effect.Effect<boolean, StorageUnavailableError>;
    /** Proves conditional create and replace. Some S3 services accept the headers and ignore them. */
    readonly verify: Effect.Effect<void, StorageUnavailableError | StorageUnsafeError>;
    /** A link that lets a machine without any key write its one report for `seconds`. */
    readonly reportLink: (
      machine: string,
      seconds: number,
    ) => Effect.Effect<string, StorageUnavailableError>;
    readonly report: (machine: string) => Effect.Effect<string | undefined, StorageUnavailableError>;
    readonly forgetReport: (machine: string) => Effect.Effect<void, StorageUnavailableError>;
    /** For src/relay.ts. Its messages are encrypted, and each is written over the one before. */
    readonly objects: {
      /** Lets a machine without any key do this one thing for `seconds`. */
      readonly link: (
        method: "GET" | "PUT",
        key: string,
        seconds: number,
      ) => Effect.Effect<string, StorageUnavailableError>;
      readonly read: (key: string) => Effect.Effect<string | undefined, StorageUnavailableError>;
      readonly write: (key: string, body: string | Uint8Array<ArrayBuffer>) => Effect.Effect<void, StorageUnavailableError>;
      readonly remove: (key: string) => Effect.Effect<void, StorageUnavailableError>;
    };
    readonly files: StoredFiles;
    /** See src/shared.ts. */
    readonly readShared: (
      key: string,
    ) => Effect.Effect<{ readonly text: string; readonly etag: string } | undefined, StorageUnavailableError>;
    /** Like `write`. */
    readonly writeShared: (
      key: string,
      text: string,
      etag: string | null,
    ) => Effect.Effect<boolean, StorageUnavailableError>;
  }
>()("roamspace/WorkspaceRecords") {}

const make = Effect.fn("WorkspaceRecords.make")(function* (storage: WorkspaceStorage) {
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;

  interface Asked {
    readonly body?: string | Uint8Array<ArrayBuffer>;
    readonly headers?: Record<string, string>;
    readonly url?: string;
  }
  const send = Effect.fn("WorkspaceRecords.send")(function* (method: "GET" | "PUT" | "DELETE", key: string, options?: Asked) {
    const signed = yield* Effect.tryPromise({
      try: () =>
        new AwsV4Signer({
          method,
          url: options?.url ?? `${storage.endpoint}/${storage.bucket}/${storage.prefix}/${key}`,
          // A compressed reply carries a weak ETag, which no conditional write matches.
          headers: { "accept-encoding": "identity", ...options?.headers },
          ...(options?.body === undefined ? {} : { body: options.body }),
          accessKeyId: storage.accessKeyId,
          secretAccessKey: storage.secretAccessKey,
          ...(storage.sessionToken === undefined ? {} : { sessionToken: storage.sessionToken }),
          service: "s3",
          region: storage.region,
        }).sign(),
      catch: (cause) =>
        new StorageUnavailableError({ detail: "request signing failed", rejected: false, cause }),
    });
    const base = HttpClientRequest.make(method)(signed.url.toString(), {
      headers: Object.fromEntries(signed.headers.entries()),
    });
    const { body } = options ?? {};
    return yield* http
      .execute(
        body === undefined
          ? base
          : typeof body === "string"
            ? HttpClientRequest.bodyText(base, body, "application/json")
            : HttpClientRequest.bodyUint8Array(base, body, "application/octet-stream"),
      )
      .pipe(Effect.mapError(silent));
  });
  const silent = (cause: unknown) => new StorageUnavailableError({ detail: "no answer", rejected: false, cause });
  const refusal = (status: number, text = "") => {
    const why = /<Message>([^<]+)</u.exec(text)?.[1];
    return new StorageUnavailableError({ detail: `HTTP ${status}${why === undefined ? "" : `: ${why}`}`, rejected: status === 401 || status === 403 });
  };

  const request = Effect.fn("WorkspaceRecords.request")(function* (method: "GET" | "PUT" | "DELETE", key: string, options?: Asked) {
    const response = yield* send(method, key, options).pipe(
      Effect.flatMap((reply) => Effect.map(reply.text, (text) => ({ status: reply.status, text, etag: reply.headers.etag }))),
      Effect.timeout("15 seconds"),
      Effect.mapError((cause) => (cause._tag === "StorageUnavailableError" ? cause : silent(cause))),
    );
    if ([200, 204, 404, 409, 412].includes(response.status)) return response;
    return yield* refusal(response.status);
  });

  const put = (key: string, body: string, etag: string | null) =>
    Effect.flatMap(
      request("PUT", key, {
        body,
        headers: etag === null ? { "if-none-match": "*" } : { "if-match": etag },
      }),
      ({ status }) =>
        // With an ETag, it can also mean that the object is gone.
        status === 404 && etag === null
          ? Effect.fail(new StorageUnavailableError({ detail: "there is no bucket with this name", rejected: false }))
          : Effect.succeed(status === 200 || status === 204),
    );

  const get = Effect.fn("WorkspaceRecords.get")(function* (key: string) {
    const reply = yield* request("GET", key);
    if (reply.status === 404) return undefined;
    if (reply.status !== 200 || !reply.etag)
      return yield* new StorageUnavailableError({
        detail: `unusable reply, HTTP ${reply.status}`,
        rejected: false,
      });
    return { text: reply.text, etag: reply.etag };
  });

  const read = Effect.fn("WorkspaceRecords.read")(function* (name: string) {
    const reply = yield* get(recordKey(name));
    if (reply === undefined) return undefined;
    const record = yield* decodeRecord(reply.text).pipe(
      Effect.mapError(
        (cause) =>
          new StorageUnavailableError({
            detail: `the ownership record of ${name} is unreadable`,
            rejected: false,
            cause,
          }),
      ),
    );
    return { record, etag: reply.etag };
  });

  const plainText = (text: string) =>
    text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/giu, (_, code: string) =>
      code.startsWith("#") ? String.fromCodePoint(Number(code.slice(1).replace(/^x/iu, "0x"))) : { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[code.toLowerCase()]!,
    );
  /** All that begins with this. With `isFlat`, a folder in it is one name, without all that it has. */
  const list = Effect.fn("WorkspaceRecords.list")(function* (folder: string, isFlat: boolean) {
    const start = `${storage.prefix}/`;
    const files: StoredFile[] = [];
    const folders: string[] = [];
    // A bucket gives 1,000 at a time.
    for (let token: string | undefined; ; ) {
      const url = new URL(`${storage.endpoint}/${storage.bucket}`);
      url.search = new URLSearchParams({
        ...{ "list-type": "2", prefix: `${start}${folder}`, ...(isFlat ? { delimiter: "/" } : {}) },
        ...(token === undefined ? {} : { "continuation-token": token }),
      }).toString();
      const { status, text } = yield* request("GET", "", { url: url.toString() });
      if (status !== 200) return yield* new StorageUnavailableError({ detail: `HTTP ${status}`, rejected: false });
      for (const [, one] of text.matchAll(/<Contents>(.*?)<\/Contents>/gsu))
        files.push({ key: plainText(/<Key>([^<]+)</u.exec(one!)?.[1] ?? "").slice(start.length), size: Number(/<Size>(\d+)</u.exec(one!)?.[1] ?? 0) });
      for (const [, one] of text.matchAll(/<CommonPrefixes>\s*<Prefix>([^<]+)</gu)) folders.push(plainText(one!).slice(start.length));
      if (!/<IsTruncated>\s*true\s*</u.test(text)) return { files, folders };
      const next = /<NextContinuationToken>([^<]+)</u.exec(text)?.[1];
      // Half a list would hide workspaces without a word.
      if (next === undefined || plainText(next) === token) return yield* new StorageUnavailableError({ detail: "its list breaks off", rejected: false });
      token = plainText(next);
    }
  });
  const names = Effect.map(list("workspaces/", true), ({ files }) => files.flatMap(({ key }) => /^workspaces\/([a-z0-9-]+)\.json$/u.exec(key)?.[1] ?? []));
  const sizeIn = (files: ReadonlyArray<StoredFile>) => files.reduce((sum, { size }) => sum + size, 0);
  const size = Effect.gen(function* () {
    const top = yield* list("", true);
    // The pages of one list come one after another. Each workspace has a folder of its own, so this takes as long as the largest.
    const sizes = yield* Effect.forEach(top.folders, (folder) => Effect.map(list(folder, false), ({ files }) => sizeIn(files)), { concurrency: 10 });
    return sizes.reduce((sum, one) => sum + one, sizeIn(top.files));
  });
  const files: StoredFiles = {
    all: (folder) => Effect.map(list(folder, false), (found) => found.files),
    top: list("", true),
    // Without a limit: one can have 100 MB, and a connection that stands still ends by itself after five minutes.
    read: Effect.fn("WorkspaceRecords.readFile")(function* (key) {
      const reply = yield* send("GET", key);
      if (reply.status === 200) return new Uint8Array(yield* Effect.mapError(reply.arrayBuffer, silent));
      const text = yield* Effect.orElseSucceed(reply.text, () => "");
      return reply.status === 404 ? undefined : yield* refusal(reply.status, text);
    }),
    write: Effect.fn("WorkspaceRecords.writeFile")(function* (key, bytes, sha256) {
      const reply = yield* send("PUT", key, { body: new Uint8Array(bytes), ...(sha256 === undefined ? {} : { headers: { "x-amz-content-sha256": sha256 } }) });
      const text = yield* Effect.orElseSucceed(reply.text, () => "");
      if (reply.status !== 200 && reply.status !== 204) return yield* refusal(reply.status, text);
    }),
    remove: (key) => Effect.asVoid(request("DELETE", key)),
  };

  const write = Effect.fn("WorkspaceRecords.write")(function* (
    name: string,
    record: WorkspaceRecord,
    etag: string | null,
  ) {
    const body = yield* Effect.orDie(encodeRecord(record));
    return yield* put(recordKey(name), body, etag);
  });

  const verify = Effect.gen(function* () {
    const key = `probe/${yield* Effect.orDie(random.uuidV4())}.json`;
    const refuse = (detail: string) => new StorageUnsafeError({ detail });
    const check = Effect.gen(function* () {
      // Long enough that a service which compresses replies would compress this one.
      const body = (version: number) => JSON.stringify({ version, padding: " ".repeat(4096) });
      if (!(yield* put(key, body(1), null))) return yield* refuse("it refused a new object.");
      if (yield* put(key, body(2), null))
        return yield* refuse("it replaced an object that already existed.");
      const { etag } = yield* request("GET", key);
      if (!etag) return yield* refuse("it returns no ETag.");
      if (!(yield* put(key, body(3), etag))) return yield* refuse("it refused a matching update.");
      if (yield* put(key, body(4), etag)) return yield* refuse("it accepted an outdated update.");
    });
    yield* check.pipe(Effect.ensuring(Effect.ignore(request("DELETE", key))));
  });

  const link = (method: "GET" | "PUT", key: string, seconds: number) =>
    Effect.tryPromise({
      try: async () => {
        // Another machine uses it.
        const url = new URL(`${storage.address ?? storage.endpoint}/${storage.bucket}/${storage.prefix}/${key}`);
        url.searchParams.set("X-Amz-Expires", String(seconds));
        const signer = new AwsV4Signer({
          method,
          url: url.toString(),
          signQuery: true,
          accessKeyId: storage.accessKeyId,
          secretAccessKey: storage.secretAccessKey,
          ...(storage.sessionToken === undefined ? {} : { sessionToken: storage.sessionToken }),
          service: "s3",
          region: storage.region,
        });
        return (await signer.sign()).url.toString();
      },
      catch: (cause) =>
        new StorageUnavailableError({ detail: "request signing failed", rejected: false, cause }),
    });
  const readText = (key: string) =>
    Effect.map(request("GET", key), ({ status, text }) => (status === 200 ? text : undefined));
  const remove = (key: string) => Effect.asVoid(request("DELETE", key));
  const reportKey = (machine: string) => `reports/${machine}.txt`;

  return WorkspaceRecords.of({
    read,
    names,
    size,
    write,
    verify,
    reportLink: (machine, seconds) => link("PUT", reportKey(machine), seconds),
    report: (machine) => readText(reportKey(machine)),
    forgetReport: (machine) => remove(reportKey(machine)),
    objects: {
      link,
      read: readText,
      write: (key, body) =>
        typeof body !== "string"
          ? files.write(key, body)
          : Effect.flatMap(request("PUT", key, { body }), ({ status }) =>
          status === 200 || status === 204
            ? Effect.void
            : Effect.fail(new StorageUnavailableError({ detail: `HTTP ${status}`, rejected: false })),
        ),
      remove,
    },
    files,
    readShared: (key) => get(`${key}.json`),
    writeShared: (key, text, etag) => put(`${key}.json`, text, etag),
  });
});

export const layer = (storage: WorkspaceStorage) => Layer.effect(WorkspaceRecords, make(storage));
