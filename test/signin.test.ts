import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as WorkspaceContents from "../src/Contents.ts";
import * as WorkspaceMachine from "../src/Machine.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";

const STORAGE = { endpoint: "https://s3.invalid", bucket: "b", prefix: "p", region: "r", accessKeyId: "i", secretAccessKey: "s" };

/** Not every `cp` knows this option, and here it does not matter. */
const runner = Layer.effect(
  ProcessRunner.ProcessRunner,
  Effect.map(ProcessRunner.ProcessRunner, (real) => ({
    ...real,
    run: (input: ProcessRunner.ProcessInput) =>
      real.run({ ...input, args: input.args.filter((arg) => arg !== "--reflink=auto") }),
  })),
).pipe(Layer.provide(ProcessRunner.layer));
const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerFetch, runner);

it.live("the copy that a save is made from never holds an agent's sign-in", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const write = (file: string) =>
      Effect.andThen(
        fs.makeDirectory(`${root}/from/${file}`.replace(/\/[^/]+$/u, ""), { recursive: true }),
        fs.writeFileString(`${root}/from/${file}`, file),
      );
    const kept = ["claude/settings.json", "claude/projects/a.jsonl", "codex/config.toml", "t3/userdata/statev2.sqlite", "home/.x", "workspaces/p/cache/f"];
    const left = ["claude/.credentials.json", "codex/auth.json", "cache/big", "t3/tools/t", "t3/userdata/logs/l"];
    yield* Effect.forEach([...kept, ...left], write);
    const contents = yield* WorkspaceContents.WorkspaceContents;
    yield* contents.copy(`${root}/from`, `${root}/to`);
    for (const file of kept) assert.strictEqual(yield* fs.readFileString(`${root}/to/${file}`), file);
    for (const file of left) assert.isFalse(yield* fs.exists(`${root}/to/${file}`), file);

    // Someone's own layout stays as it is.
    yield* fs.makeDirectory(`${root}/linked/workspaces`, { recursive: true });
    yield* fs.symlink("workspaces/mine", `${root}/linked/codex`);
    yield* fs.writeFileString(`${root}/linked/claude`, "a file");
    yield* contents.copy(`${root}/linked`, `${root}/linked-copy`);
    assert.strictEqual(yield* fs.readFileString(`${root}/linked-copy/claude`), "a file");
    assert.strictEqual(yield* fs.readLink(`${root}/linked-copy/codex`), "workspaces/mine");
  }).pipe(Effect.scoped, Effect.provide(WorkspaceContents.layer.pipe(Layer.provideMerge(platform)))),
);

it.live("setup never replaces a save key that it cannot read", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const file = `${home}/save.key`;
    yield* fs.writeFileString(file, "the only one");
    yield* fs.chmod(file, 0o000);
    const engine = Layer.succeed(ProcessRunner.ProcessRunner, {
      run: () => Effect.succeed({ code: 0, stdout: "", stderr: "" }),
      show: () => Effect.die("not used"),
    });
    const error = yield* WorkspaceMachine.WorkspaceMachine.pipe(
      Effect.flatMap((machine) => machine.setup({ storage: STORAGE, saveKey: null, login: "", dns: [], taken: [] })),
      Effect.flip,
      Effect.provide(WorkspaceMachine.layer({ home }).pipe(Layer.provide(engine))),
    );
    assert.include(error.message, "which opens your saves");
    yield* fs.chmod(file, 0o600);
    assert.strictEqual(yield* fs.readFileString(file), "the only one");
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("setup refuses the token of a Claude subscription", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const setup = (login: string | null) =>
      WorkspaceMachine.WorkspaceMachine.pipe(
        Effect.flatMap((machine) =>
          machine.setup({
            storage: STORAGE,
            saveKey: null,
            login,
            dns: [],
            // Any name is taken, so that nothing else happens.
            taken: [(process.env.HOSTNAME ?? "") || "x"],
          }),
        ),
        Effect.flip,
        Effect.map((error) => error.message),
        Effect.provide(WorkspaceMachine.layer({ home })),
      );
    for (const login of ["CLAUDE_CODE_OAUTH_TOKEN=abc", "A=1\nANTHROPIC_AUTH_TOKEN=sk-ant-oat01-abc", 'X="sk-ant-oat01-abc"'])
      assert.include(yield* setup(login), "Claude subscription", login);
    assert.deepStrictEqual(yield* fs.readDirectory(home), []);

    // One that 0.3.0 still accepted.
    yield* fs.writeFileString(`${home}/login.env`, "CLAUDE_CODE_OAUTH_TOKEN=abc");
    assert.include(yield* setup(null), "Claude subscription");
    const write = (file: string, value: unknown) =>
      fs.writeFileString(`${home}/${file}`, JSON.stringify(value));
    yield* write("machine.json", { name: "m", engine: ["docker"], dns: [] });
    yield* write("storage.json", STORAGE);
    yield* fs.writeFileString(`${home}/save.key`, "k");
    const share = (withLogin: boolean) =>
      WorkspaceMachine.WorkspaceMachine.pipe(
        Effect.flatMap((machine) => machine.invite("other", withLogin)),
        Effect.provide(WorkspaceMachine.layer({ home })),
      );
    assert.include((yield* Effect.flip(share(true))).message, "Claude subscription");
    assert.isNull((yield* share(false)).login);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);
