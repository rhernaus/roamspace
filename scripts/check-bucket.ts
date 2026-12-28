// Tries on a real bucket what `roamspace storage copy` and `move` need from a provider. Run this before a release that changes
// how files get in the storage. Usage: node scripts/check-bucket.ts <file>          The file is as for `setup --storage`.
// It only uses a new prefix of its own, and deletes that afterwards.
import * as NodeAssert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { layer, WorkspaceRecords } from "../src/Records.ts";

const [file] = process.argv.slice(2);
if (file === undefined) throw new Error("Usage: node scripts/check-bucket.ts <file>");
const prefix = `roamspace-check-${randomUUID()}`;
const storage = { ...JSON.parse(readFileSync(file, "utf8")), prefix };
// More than one page of a list, and than two.
const MANY = 2_100;
const AT_ONCE = { concurrency: 30, discard: true } as const;

const check = Effect.gen(function* () {
  const { files, verify } = yield* WorkspaceRecords;
  const passed = (what: string) => Effect.sync(() => console.log(`✓ ${what}`));
  const tries = Effect.gen(function* () {
    yield* verify;
    yield* passed("Of two writes at the same time, one wins.");

    // As large as the largest files of restic mostly are.
    const good = randomBytes(20_000_000);
    const name = createHash("sha256").update(good).digest("hex");
    const bad = Buffer.from(good);
    bad[7]! ^= 1;
    const key = `saves-check/data/${name.slice(0, 2)}/${name}`;
    const refused = (what: string) =>
      Effect.flatMap(Effect.result(files.write(key, bad, name)), (done) => {
        NodeAssert.equal(done._tag, "Failure", `A damaged file was not refused: ${what}`);
        return done._tag === "Failure" ? passed(`A damaged file is refused, ${what} (${done.failure.detail}).`) : Effect.void;
      });
    yield* refused("where there was none");
    NodeAssert.equal(yield* files.read(key), undefined, "Something of the damaged file stayed.");
    yield* files.write(key, good, name);
    yield* refused("where there is a good one");
    NodeAssert.ok(good.equals((yield* files.read(key)) ?? new Uint8Array()), "The good file did not stay.");
    yield* passed("The good one stays, and comes back as it was.");

    const names = Array.from({ length: MANY }, (_, i) => `saves-check/index/${createHash("sha256").update(String(i)).digest("hex")}`);
    yield* Effect.forEach(names, (one) => files.write(one, new TextEncoder().encode("{}")), AT_ONCE);
    const listed = yield* files.all("saves-check/index/");
    NodeAssert.deepEqual(listed.map((one) => one.key).sort(), names.sort(), `A list of ${MANY} files is not complete.`);
    NodeAssert.ok(listed.every(({ size }) => size === 2), "A list has wrong sizes.");
    NodeAssert.deepEqual((yield* files.top).folders, ["saves-check/"], "The folders at the top are wrong.");
    yield* passed(`A list of ${MANY} files is complete.`);
  });
  const clean = Effect.gen(function* () {
    yield* Effect.forEach(yield* files.all(""), ({ key }) => files.remove(key), AT_ONCE);
    NodeAssert.deepEqual(yield* files.all(""), []);
    yield* passed(`Nothing is left in ${prefix}/.`);
  }).pipe(Effect.tapError(() => Effect.sync(() => console.log(`✗ Delete ${prefix}/ in the bucket yourself.`))));
  yield* Effect.ensuring(tries, Effect.orDie(clean));
});

await Effect.runPromise(check.pipe(Effect.provide(layer(storage).pipe(Layer.provide(Layer.mergeAll(NodeCrypto.layer, NodeHttpClient.layerUndici))))));
