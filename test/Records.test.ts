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
    assert.include((yield* Effect.flip(names)).message, "refused this machine's credentials");
  }),
);
