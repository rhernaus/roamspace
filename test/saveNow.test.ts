import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeSaveNow } from "../src/saveNow.ts";

it.effect("only a save that began after the question answers it", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "roamspace-"));
    NodeFS.mkdirSync(NodePath.join(root, "demo"));
    const saves = makeSaveNow(root);
    // Nobody waits, so nothing is written.
    yield* saves.tell("demo", { startedAt: 50, problem: null });
    assert.lengthOf(NodeFS.readdirSync(NodePath.join(root, "demo")), 0);

    yield* saves.ask("demo", 100);
    yield* saves.tell("demo", { startedAt: 99, problem: null });
    assert.isUndefined(yield* saves.answer("demo", 100));
    assert.isTrue(yield* saves.isAsked("demo"));

    yield* saves.tell("demo", { startedAt: 100, problem: "The disk is full." });
    assert.strictEqual((yield* saves.answer("demo", 100))?.problem, "The disk is full.");
    assert.isFalse(yield* saves.isAsked("demo"));

    // Someone asked again while a save was under way.
    yield* saves.ask("demo", 200);
    yield* saves.tell("demo", { startedAt: 150, problem: null });
    assert.isTrue(yield* saves.isAsked("demo"));
    yield* saves.tell("demo", { startedAt: 201, problem: null });
    assert.deepEqual(yield* saves.answer("demo", 200), { startedAt: 201, problem: null });
    NodeFS.rmSync(root, { recursive: true });
  }),
);
