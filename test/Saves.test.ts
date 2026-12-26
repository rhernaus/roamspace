import { readFileSync } from "node:fs";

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
    /** What each save left out. */
    const excluded: string[] = [];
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
        excluded.push(readFileSync(plain.find((arg) => arg.startsWith("--exclude-file="))!.split("=")[1]!, "utf8"));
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
    return { saves, calls, directory, excluded };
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

it.effect("a save leaves out exactly the files that it was told to, also with another one at the same time", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { saves, calls, directory, excluded } = yield* makeSaves(new Map([["saves-w1", new Set()]]));
      const fs = yield* FileSystem.FileSystem;
      // Restic 0.18.1 was seen to skip these, and none that a wildcard would match too. Only for a name that is not
      // UTF-8, it can be more.
      const files = ["/a$1", "/b*c", "/d?e", "/f[g]h", "/i\\j", "/k ", "/${HOME}", "/n\u0085", "/caf\ufffd", "/l\n$m"];
      yield* Effect.all([saves.backup({ ...input, parents: [], without: files }), saves.backup({ ...input, parents: [] })], { concurrency: 2 });
      assert.deepStrictEqual(excluded.sort(), ["", ["/a$$1", "/b\\*c", "/d\\?e", "/f\\[g]h", "/i\\\\j", "/k[ ]", "/$${HOME}", "/n[\u0085]", "/caf*"].join("\n")]);
      // A line break cannot be in that file.
      assert.lengthOf(calls.filter(({ args }) => args.includes("--exclude=/l\n$m")), 1);
      assert.deepStrictEqual((yield* fs.readDirectory(`${directory}/cache`)).filter((name) => name.startsWith("without-")), []);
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
