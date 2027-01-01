/** What a workspace prints on the owner's terminal. The engine is a script here. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeAsks } from "../src/asks.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";

it.live("shows what a workspace prints without what a terminal would act on", () =>
  Effect.gen(function* () {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "plain-"));
    yield* Effect.addFinalizer(() => Effect.sync(() => fs.rmSync(root, { recursive: true, force: true })));
    const engine = path.join(root, "engine");
    // It clears the screen, and writes in the clipboard.
    fs.writeFileSync(engine, `#!/bin/bash\nprintf 'ok\\tone é\\n\\e[2J\\e]52;c;eA==\\aFAIL two\\n'; printf '\\e[2Jwrong' >&2; exit 3\n`, { mode: 0o755 });
    const built = yield* Layer.build(
      WorkspaceContainers.layer({
        ...{ engine: [engine], dns: [], loginFile: "", asks: makeAsks(path.join(root, "asks")) },
        ...{ buildDir: root, helperDir: root, programsDir: root, user: "1000:1000", root },
      }),
    );
    const containers = Context.get(built, WorkspaceContainers.WorkspaceContainers);
    const lines: string[] = [];
    assert.strictEqual(yield* containers.hear("one", ["workspace-doctor"], (line) => void lines.push(line)), 3);
    assert.deepStrictEqual(lines, ["ok\tone é", "[2J]52;c;eA==FAIL two", "[2Jwrong"]);
    assert.include((yield* Effect.flip(containers.exec("one", ["true"]))).message, ": [2Jwrong");
  }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(ProcessRunner.layer, NodeServices.layer))),
);
