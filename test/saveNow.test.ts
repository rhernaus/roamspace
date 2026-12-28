import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeSaveNow } from "../src/saveNow.ts";

const NAME = "demo";
const DONE = { until: 1, problem: null };
const inFolder = <A>(use: (saves: ReturnType<typeof makeSaveNow>, folder: string) => Effect.Effect<A, Error>) =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "roamspace-"));
    NodeFS.mkdirSync(NodePath.join(root, NAME));
    NodeFS.writeFileSync(NodePath.join(root, NAME, "lease.json"), "");
    yield* use(makeSaveNow(root), NodePath.join(root, NAME));
    NodeFS.rmSync(root, { recursive: true });
  });

it.effect("a save answers whoever asked before it began, and nobody else", () =>
  inFolder((saves) =>
    Effect.gen(function* () {
      const [one, two] = [yield* saves.ask(NAME), yield* saves.ask(NAME)];
      const asked = yield* saves.pending(NAME);
      assert.sameMembers([...asked], [one, two]);
      const late = yield* saves.ask(NAME);
      yield* saves.answer(NAME, asked, DONE);
      for (const id of [one, two]) assert.deepEqual(yield* saves.hear(NAME, id), DONE);
      assert.isUndefined(yield* saves.hear(NAME, late));
      assert.deepEqual(yield* saves.pending(NAME), [late]);
    }),
  ),
);

it.effect("the note of whoever asked goes to the save, also of two at the same time", () =>
  inFolder((saves) =>
    Effect.gen(function* () {
      const plain = yield* saves.ask(NAME);
      assert.isUndefined(yield* saves.noteOf(NAME, yield* saves.pending(NAME)));
      const one = yield* saves.ask(NAME, "before the upgrade, really");
      assert.strictEqual(yield* saves.noteOf(NAME, [plain, one]), "before the upgrade, really");
      const two = yield* saves.ask(NAME, "é");
      assert.strictEqual(yield* saves.noteOf(NAME, [one, two]), "before the upgrade, really; é");
    }),
  ),
);

it.effect("nobody waits forever, and no question leads to more than one save", () =>
  inFolder((saves, folder) =>
    Effect.gen(function* () {
      const id = yield* saves.ask(NAME);
      // As on a full disk: the answer cannot be written.
      NodeFS.mkdirSync(NodePath.join(folder, "save-now", `${id}.answer.next`));
      yield* saves.answer(NAME, [id], DONE);
      assert.lengthOf(yield* saves.pending(NAME), 0);
      assert.isNotNull((yield* saves.hear(NAME, id))!.problem);

      const other = yield* saves.ask(NAME);
      NodeFS.rmSync(NodePath.join(folder, "lease.json"));
      assert.isNotNull((yield* saves.hear(NAME, other))!.problem, "the workspace was deleted");
    }),
  ),
);
