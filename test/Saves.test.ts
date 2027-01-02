import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as WorkspaceContainers from "../src/Containers.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import * as WorkspaceSaves from "../src/Saves.ts";
import { Steps } from "../src/steps.ts";

const OLD = "a".repeat(64);
const NEW = "b".repeat(64);

/** Restic with these repositories, each with the saves in it. Remembers every call. */
const makeSaves = (repositories: Map<string, Set<string>>, rented = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(`${directory}/key`, "owner\n");
    yield* fs.writeFileString(`${directory}/restic`, "");
    const calls: Array<{ repository: string; password: string; args: ReadonlyArray<string>; asRoot: boolean; env: Readonly<Record<string, string>> }> = [];
    const tags = new Map<string, string[]>();
    /** What the next checks say. */
    const troubles: string[] = [];
    /** What restic says on the way. */
    const onTheWay: string[] = [];
    const run: ProcessRunner.ProcessRunner["Service"]["run"] = ({ command, args: given, env, lines }) =>
      Effect.sync(() => {
        const args = command === "podman" ? given.slice(2) : given;
        const repository = env!.RESTIC_REPOSITORY!.split("/home/")[1]!;
        const plain = args[0] === "--retry-lock" ? args.slice(2) : args;
        calls.push({ repository, password: env!.RESTIC_PASSWORD!, args: plain, asRoot: command === "podman", env: env! });
        const answer = (stdout: string, code = 0) => ({ code, stdout, stderr: "" });
        if (plain[0] === "init") repositories.set(repository, new Set());
        const saves = repositories.get(repository);
        if (saves === undefined) return answer("", 10);
        if (plain[0] === "snapshots")
          return answer(JSON.stringify([...saves].filter((id) => id === plain.at(-1)).map((id) => ({ id, tags: tags.get(id) ?? [], summary: { total_bytes_processed: 1000 } }))));
        const trouble = plain[0] === "check" ? troubles.shift() : undefined;
        if (trouble !== undefined) return { code: 1, stdout: "", stderr: trouble };
        const left = onTheWay.filter((line) => lines?.(line) !== false);
        if (plain[0] !== "backup") return answer(left.join("\n"));
        saves.add(NEW);
        tags.set(NEW, plain[plain.indexOf("--tag") + 1]!.split(","));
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
      primary: (name) =>
        name === "nas"
          ? Effect.succeed({ endpoint: "https://nas.example.com", bucket: "n", prefix: "home", region: "auto", accessKeyId: "nas", secretAccessKey: "other" })
          : Effect.fail({ message: `There is no key of ${name}.` }),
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
          { asRoot: ["podman", "unshare"] as ReadonlyArray<string> } as WorkspaceContainers.WorkspaceContainers["Service"],
        ),
      ),
    );
    const saves = yield* Effect.provide(WorkspaceSaves.WorkspaceSaves, layer);
    return { saves, calls, directory, onTheWay, fail: (...said: string[]) => void troubles.push(...said) };
  });

const input = { name: "demo", of: { workspace: "w1" }, directory: "/", whole: true, at: Date.parse("2026-12-27T12:00:00.250Z") } as const;

it.effect("a workspace has its saves in a place of its own, and one from before 0.3.0 says what to do", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const repositories = new Map([["saves", new Set([OLD])]]);
      const { saves, calls } = yield* makeSaves(repositories);
      // The first ones were all in one place.
      assert.include((yield* Effect.flip(saves.restore({ workspace: "w1" }, OLD, "/target"))).message, "save aaaaaaaa was not found in the storage. Try again. If it is from before roamspace 0.3.0, first start the workspace with 0.21.0");
      assert.isFalse(calls.some(({ args }) => args[0] === "restore"));

      // Restic fails on an earlier save that is not there, such as after the owner set damaged saves aside.
      assert.strictEqual(yield* saves.backup({ ...input, parent: OLD }), NEW);
      const first = calls.at(-1)!;
      // The time of the snapshot, in the time zone of restic, and not that of the upload.
      assert.strictEqual(first.args[first.args.indexOf("--time") + 1], "2026-12-27 12:00:00.250");
      assert.strictEqual(first.env.TZ, "UTC");
      assert.strictEqual(first.repository, "saves-w1");
      assert.strictEqual(first.password, WorkspaceSaves.workspaceKey("owner", "w1"));
      assert.notInclude(first.args, "--parent");

      yield* saves.backup({ ...input, parent: NEW });
      assert.strictEqual(calls.at(-1)!.args[calls.at(-1)!.args.indexOf("--parent") + 1], NEW);
      assert.isTrue(yield* saves.restore({ workspace: "w1" }, NEW, "/target"));
      assert.deepInclude(calls.at(-1), { repository: "saves-w1", asRoot: true });

      calls.length = 0;
      yield* saves.remove({ workspace: "w1" });
      assert.deepStrictEqual([...new Set(calls.map(({ repository }) => repository))], [
        "saves-w1",
        "saves",
      ]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a workspace with another place has its saves there, with the key of that place, and none of them passes for one in the storage of all", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { saves, calls } = yield* makeSaves(new Map([["saves-w1", new Set<string>()]]));
      const of = { workspace: "w1", storage: "nas" };
      yield* saves.backup({ ...input, of, parent: null });
      assert.deepInclude(calls.at(-1)!.env, { RESTIC_REPOSITORY: "s3:https://nas.example.com/n/home/saves-w1", AWS_ACCESS_KEY_ID: "nas", AWS_SECRET_ACCESS_KEY: "other", RESTIC_PASSWORD: WorkspaceSaves.workspaceKey("owner", "w1") });
      calls.length = 0;
      yield* saves.backup({ ...input, parent: null });
      // It looks there too if there are saves, and does not take the other ones for these.
      assert.deepStrictEqual(calls.map(({ args }) => args[0]), ["cat", "backup"]);
      for (const { env } of calls) assert.strictEqual(env.RESTIC_REPOSITORY, "s3:https://s3.example.com/b/home/saves-w1");
      assert.include((yield* Effect.flip(saves.all({ workspace: "w1", storage: "usb" }))).message, "There is no key of usb.");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("the settings that someone has for saves of their own do not get in the way", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const own = { RESTIC_PASSWORD_FILE: "/mine", RESTIC_REPOSITORY_FILE: "/mine", AWS_SESSION_TOKEN: "mine", OF_THE_ENGINE: "yes" };
      Object.assign(process.env, own);
      yield* Effect.addFinalizer(() => Effect.sync(() => { for (const name of Object.keys(own)) delete process.env[name]; }));
      const { saves, calls } = yield* makeSaves(new Map([["saves-w1", new Set()]]));
      yield* saves.backup({ ...input, parent: null });
      const { env, asRoot } = calls.at(-1)!;
      assert.deepStrictEqual([asRoot, ...Object.keys(own).map((name) => env[name])], [true, undefined, undefined, undefined, "yes"]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a save leaves nothing out, but for the cache of a workspace that still runs as before 0.18.0", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { saves, calls } = yield* makeSaves(new Map([["saves-w1", new Set()]]));
      const excluded = () => calls.at(-1)!.args.filter((one) => one.startsWith("--exclude"));
      yield* saves.backup({ ...input, directory: "/w", parent: null });
      assert.deepStrictEqual([excluded(), calls.at(-1)!.asRoot], [[], true]);
      yield* saves.backup({ ...input, directory: "/w", parent: null, whole: false });
      assert.deepStrictEqual(excluded(), ["--exclude=/w/cache"]);
      assert.isFalse(yield* saves.restore({ workspace: "w1" }, NEW, "/target"));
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

it.effect("a check takes no lock, reads one part, and tells damage from a check that did not finish", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { saves, calls, fail } = yield* makeSaves(new Map([["saves-w1", new Set([OLD])]]));
      assert.isNull(yield* saves.check({ workspace: "w1" }, 25));
      assert.deepStrictEqual([calls.at(-1)!.args, calls.at(-1)!.repository], [["check", "--no-lock", "--quiet", "--read-data-subset=26/26"], "saves-w1"]);
      const damage = "pack 12: does not exist\n\nThe repository is damaged\nFatal: repository contains errors\n";
      const offline = "Fatal: unable to open repository: connection refused\n";
      fail(damage, damage);
      assert.strictEqual(yield* saves.check({ workspace: "w1" }, 0), "pack 12: does not exist");
      fail(offline);
      assert.include((yield* Effect.flip(saves.check({ workspace: "w1" }, 0))).message, "connection refused");
      // The connection was lost halfway, and is still gone, or came back.
      fail(damage, offline);
      assert.include((yield* Effect.flip(saves.check({ workspace: "w1" }, 0))).message, "connection refused");
      fail(damage);
      assert.isNull(yield* saves.check({ workspace: "w1" }, 0));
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

it.effect("whoever waits hears how far a save and its way back are, and the service does not", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { saves, calls, onTheWay } = yield* makeSaves(new Map([["saves-w1", new Set([OLD])]]));
      const heard: string[] = [];
      const listen = Effect.provideService(Steps, (line: string) => void heard.push(line));
      // What restic 0.18.1 says. A save does not know how much there is, so the one before it tells. This one has grown since.
      onTheWay.push(...[109, 350, 390, 1200].map((bytes) => `{"message_type":"status","percent_done":0,"bytes_done":${bytes},"current_files":["/a"]}`));
      yield* listen(saves.backup({ ...input, parent: OLD }));
      assert.deepStrictEqual(heard.splice(0), ["Saving demo…", "Saving demo… 10%", "Saving demo… 30%", "Saving demo… 90%"]);
      assert.strictEqual(calls.at(-1)!.env.RESTIC_PROGRESS_FPS, "1");
      onTheWay.splice(0, 4, '{"message_type":"status","percent_done":0.5329,"total_files":4,"total_bytes":419430400,"bytes_restored":223525174}');
      yield* listen(saves.restore({ workspace: "w1" }, OLD, "/target"));
      assert.deepStrictEqual(heard.splice(0), ["Getting the save…", "Getting the save… 50%"]);

      yield* saves.backup({ ...input, parent: OLD });
      assert.deepStrictEqual([heard, calls.at(-1)!.env.RESTIC_PROGRESS_FPS], [[], "0.01"]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
