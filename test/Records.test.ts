import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as WorkspaceRecords from "../src/Records.ts";

const storage = {
  ...{ endpoint: "https://s3.example.com", bucket: "mine", prefix: "team/t3", region: "auto" },
  ...{ accessKeyId: "id", secretAccessKey: "secret" },
};

it.effect("reads the names of all workspaces from the bucket's list, or says why not", () =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const answers = [
      new Response(
        `<?xml version="1.0"?><ListBucketResult><Name>mine</Name><Prefix>team/t3/workspaces/</Prefix>
<Contents><Key>team/t3/workspaces/demo.json</Key></Contents><Contents><Key>team/t3/workspaces/my-site.json</Key></Contents>
<CommonPrefixes><Prefix>team/t3/workspaces/old/</Prefix></CommonPrefixes></ListBucketResult>`,
      ),
      new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }),
    ];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        asked.push(request.url);
        return HttpClientResponse.fromWeb(request, answers.shift()!);
      }),
    );
    const { names } = yield* WorkspaceRecords.WorkspaceRecords.pipe(
      Effect.provide(
        WorkspaceRecords.layer(storage).pipe(
          Layer.provide(Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, http), NodeCrypto.layer)),
        ),
      ),
    );
    assert.deepStrictEqual(yield* names, ["demo", "my-site"]);
    const url = new URL(asked[0]!);
    assert.strictEqual(url.pathname, "/mine");
    assert.strictEqual(url.searchParams.get("prefix"), "team/t3/workspaces/");
    // Such as one that was off when `roamspace machine remove` gave the storage new keys.
    assert.include((yield* Effect.flip(names)).message, "run `roamspace machine add <this machine>` there");
  }),
);

it.effect("reads the names from all pages of the list, and never passes a part for all of it", () =>
  Effect.gen(function* () {
    const page = (names: ReadonlyArray<string>, more = "") =>
      new Response(`<ListBucketResult>${more}${names.map((name) => `<Contents><Key>team/t3/workspaces/${name}.json</Key></Contents>`).join("")}</ListBucketResult>`);
    const asked: URL[] = [];
    const more = "<IsTruncated>true</IsTruncated><NextContinuationToken>a+b/c=&amp;&#x3d;</NextContinuationToken>";
    const answers = [
      page(["one", "two"], more),
      page(["three"], "<IsTruncated>false</IsTruncated>"),
      // It says that there is more, but not how to get that.
      page(["one"], "<IsTruncated>true</IsTruncated>"),
      // It gives the same page again.
      page(["one"], more),
      page(["one"], more),
    ];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        asked.push(new URL(request.url));
        return HttpClientResponse.fromWeb(request, answers.shift()!);
      }),
    );
    const { names } = yield* WorkspaceRecords.WorkspaceRecords.pipe(
      Effect.provide(
        WorkspaceRecords.layer(storage).pipe(
          Layer.provide(Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, http), NodeCrypto.layer)),
        ),
      ),
    );
    assert.deepStrictEqual(yield* names, ["one", "two", "three"]);
    assert.deepStrictEqual(asked.map((url) => url.searchParams.get("continuation-token")), [null, "a+b/c=&="]);
    for (let i = 0; i < 2; i += 1) assert.include((yield* Effect.flip(names)).message, "breaks off");
  }),
);

it.effect("a missing bucket is not taken for another machine that was first", () =>
  Effect.gen(function* () {
    const http = HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 404 }))));
    const records = yield* WorkspaceRecords.WorkspaceRecords.pipe(
      Effect.provide(
        WorkspaceRecords.layer(storage).pipe(
          Layer.provide(Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, http), NodeCrypto.layer)),
        ),
      ),
    );
    assert.include((yield* Effect.flip(records.writeShared("x", "{}", null))).message, "there is no bucket with this name");
    assert.include((yield* Effect.flip(records.verify)).message, "there is no bucket with this name");
    // Here, someone can have removed the object.
    assert.isFalse(yield* records.writeShared("x", "{}", "etag"));
  }),
);

it.effect("adds up the size of all that the bucket has, one folder at a time", () =>
  Effect.gen(function* () {
    const sizes = (...all: number[]) => all.map((size) => `<Contents><Key>team/t3/x</Key><Size>${size}</Size></Contents>`).join("");
    const pages: Record<string, string> = {
      "team/t3/ /": `<Prefix>team/t3/</Prefix>${sizes(1)}<CommonPrefixes><Prefix>team/t3/saves-a/</Prefix></CommonPrefixes><CommonPrefixes><Prefix>team/t3/images/</Prefix></CommonPrefixes>`,
      "team/t3/saves-a/ ": `<IsTruncated>true</IsTruncated><NextContinuationToken>next</NextContinuationToken>${sizes(10, 20)}`,
      "team/t3/saves-a/ next": sizes(300),
      "team/t3/images/ ": sizes(4_000_000_000),
    };
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const { searchParams: asked } = new URL(request.url);
        const page = pages[`${asked.get("prefix")} ${asked.get("delimiter") ?? asked.get("continuation-token") ?? ""}`];
        return HttpClientResponse.fromWeb(request, new Response(page, { status: page === undefined ? 500 : 200 }));
      }),
    );
    const { size } = yield* WorkspaceRecords.WorkspaceRecords.pipe(
      Effect.provide(
        WorkspaceRecords.layer(storage).pipe(
          Layer.provide(Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, http), NodeCrypto.layer)),
        ),
      ),
    );
    assert.strictEqual(yield* size, 4_000_000_331);
  }),
);
