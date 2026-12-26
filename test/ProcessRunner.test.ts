import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ProcessRunner from "../src/ProcessRunner.ts";

const run = (script: string, input: Partial<ProcessRunner.ProcessInput> = {}) =>
  Effect.flatMap(ProcessRunner.ProcessRunner, (runner) =>
    runner.run({ command: "sh", args: ["-c", script], ...input }),
  ).pipe(Effect.provide(ProcessRunner.layer));

it.live("reports exit code, output and input, and only the environment it was given", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* run("cat; echo $HOME-$A; echo no >&2; exit 3", { stdin: "in ", env: { A: "a" } }), {
      code: 3,
      stdout: "in -a\n",
      stderr: "no\n",
    });
    // A command that never reads its input is not an error.
    assert.strictEqual((yield* run("exit 0", { stdin: "x".repeat(1_000_000) })).code, 0);
  }),
);

it.live("a command that hangs is stopped and is an error, not a result", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(run("exec sleep 60", { timeout: "200 millis" }));
    assert.include(error.message, "did not finish");
    const missing = yield* Effect.flip(run("", { command: "/nonexistent" }));
    assert.include(missing.message, "did not start");
  }),
);

it.live("a command that hangs takes along what it started, if it has a group of its own", () =>
  Effect.gen(function* () {
    const file = NodePath.join(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "runner-")), "late");
    // The first one of the pipe does not even listen.
    const script = `(trap '' TERM; sleep 1.5; echo x > ${file}) | (sleep 1.5; echo x > ${file})`;
    yield* Effect.flip(run(script, { timeout: "300 millis", group: true }));
    // Also if the command itself ended, and only what it started holds the output.
    yield* Effect.flip(run(`(sleep 1.5; echo x > ${file}) & exit 0`, { timeout: "300 millis", group: true }));
    yield* Effect.sleep("2 seconds");
    assert.isFalse(NodeFS.existsSync(file));
    NodeFS.rmSync(NodePath.dirname(file), { recursive: true });
    assert.deepInclude(yield* run("echo one | cat; exit 2", { group: true }), { code: 2, stdout: "one\n" });
  }),
);
