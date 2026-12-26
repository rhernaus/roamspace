import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as WorkspaceContainers from "../src/Containers.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import * as WorkspaceSaves from "../src/Saves.ts";

const OLD = "a".repeat(64);
const NEW = "b".repeat(64);

/** Restic with these repositories, each with the saves in it. Remembers every call. */
const makeSaves = (repositories: Map<string, Set<string>>, rented = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(`${directory}/key`, "owner\n");
    yield* fs.writeFileString(`${directory}/restic`, "");
    const calls: Array<{ repository: string; password: string; args: ReadonlyArray<string> }> = [];
    const run: ProcessRunner.ProcessRunner["Service"]["run"] = ({ args, env }) =>
      Effect.sync(() => {
        const repository = env!.RESTIC_REPOSITORY!.split("/home/")[1]!;
        const plain = args[0] === "--retry-lock" ? args.slice(2) : args;
        calls.push({ repository, password: env!.RESTIC_PASSWORD!, args: plain });
        const answer = (stdout: string, code = 0) => ({ code, stdout, stderr: "" });
        if (plain[0] === "init") repositories.set(repository, new Set());
        const saves = repositories.get(repository);
        if (saves === undefined) return answer("", 10);
        if (plain[0] === "snapshots")
          return answer(JSON.stringify([...saves].filter((id) => id === plain.at(-1)).map((id) => ({ id }))));
        if (plain[0] !== "backup") return answer("");
        saves.add(NEW);
        return answer(JSON.stringify({ message_type: "summary", snapshot_id: NEW }));
      });
    const layer = WorkspaceSaves.layer({
      storage: {
        endpoint: "https://s3.example.com",
        bucket: "b",
        prefix: "home",
        region: "auto",
        accessKeyId: "id",
        secretAccessKey: "secret",
      },
      keyFile: `${directory}/key`,
      rented,
      imagesFile: `${directory}/images.json`,
      cacheDir: `${directory}/cache`,
      binary: `${directory}/restic`,
    }).pipe(
      Layer.provide(Layer.succeed(ProcessRunner.ProcessRunner, { run, show: () => Effect.succeed(0) })),
      Layer.provide(
        Layer.succeed(
          WorkspaceContainers.WorkspaceContainers,
          {} as WorkspaceContainers.WorkspaceContainers["Service"],
        ),
      ),
    );
    const saves = yield* Effect.provide(WorkspaceSaves.WorkspaceSaves, layer);
    return { saves, calls, directory };
  });

const input = { name: "demo", workspace: "w1", directory: "/", source: "still" } as const;

it.effect("a workspace of an older version is read from the shared place and saved to its own", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const repositories = new Map([["saves", new Set([OLD])]]);
      const { saves, calls } = yield* makeSaves(repositories);
      yield* saves.restore("w1", OLD, "/target");
      assert.deepInclude(calls.at(-1), { repository: "saves", password: "owner" });

      // Restic fails on an earlier save that is in another repository.
      assert.strictEqual(yield* saves.backup({ ...input, parents: [OLD] }), NEW);
      const first = calls.at(-1)!;
      assert.strictEqual(first.repository, "saves-w1");
      assert.strictEqual(first.password, WorkspaceSaves.workspaceKey("owner", "w1"));
      assert.notInclude(first.args, "--parent");

      yield* saves.backup({ ...input, parents: [OLD, NEW] });
      assert.strictEqual(calls.at(-1)!.args[calls.at(-1)!.args.indexOf("--parent") + 1], NEW);
      yield* saves.restore("w1", NEW, "/target");
      assert.strictEqual(calls.at(-1)!.repository, "saves-w1");
      assert.isFalse(yield* saves.isOwn("w1", OLD));

      calls.length = 0;
      yield* saves.remove("w1");
      assert.deepStrictEqual([...new Set(calls.map(({ repository }) => repository))], [
        "saves-w1",
        "saves",
      ]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a rented machine reads the images with the key it was given", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { saves, calls, directory } = yield* makeSaves(new Map([["images", new Set([NEW])]]), true);
      const fs = yield* FileSystem.FileSystem;
      const storage = {
        endpoint: "https://s3.example.com",
        bucket: "b",
        prefix: "home",
        region: "auto",
        accessKeyId: "id",
        secretAccessKey: "limited",
      };
      yield* fs.writeFileString(`${directory}/images.json`, JSON.stringify({ storage, key: "images-key" }));
      yield* saves.findImage("tag");
      assert.deepInclude(calls.at(-1), { repository: "images", password: "images-key" });
      yield* saves.loadImage(NEW, ["docker", "load"]);
      assert.include(calls.at(-1)!.args.join(" "), "s3.connections=128 ");
      // A machine at home has other work.
      const home = yield* makeSaves(new Map([["images", new Set([NEW])]]));
      yield* home.saves.loadImage(NEW, ["docker", "load"]);
      assert.include(home.calls.at(-1)!.args.join(" "), "s3.connections=32 ");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it("an error names the file and the reason, also with a very long path", () => {
  const file = `/state/${"folder/".repeat(200)}template.yaml`;
  const said = [
    { message_type: "error", error: { message: `${file}: open ${file}: permission denied` }, during: "archival", item: file },
    { message_type: "exit_error", code: 3, message: "Warning: at least one source file could not be read" },
  ];
  const described = WorkspaceSaves.describeErrors(`${said.map((line) => JSON.stringify(line)).join("\n")}\n`);
  assert.isTrue(described.startsWith("/state/folder/"));
  assert.include(described, "template.yaml: permission denied\nWarning: at least one source file");
  assert.strictEqual(WorkspaceSaves.describeErrors("Fatal: no\n"), "Fatal: no");
});

it("leaves out exactly the files that it was given", () => {
  for (const [file, line] of [
    ["/s/fin$1", "/s/fin$$1"],
    ["/s/a*b?c[1]", "/s/a\\*b\\?c\\[1]"],
    ["/s/back\\s", "/s/back\\\\s"],
    ["/s/end ", "/s/end[ ]"],
  ] as const)
    assert.strictEqual(WorkspaceSaves.exactly(file), line);
});
