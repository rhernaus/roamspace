/** The parts of Docker in a workspace that need no container. With a real one, it is in disk.test.ts. */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { makeAsks } from "../src/asks.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import { HELPER_RECIPE } from "../src/image.ts";
import { placeIn } from "../src/Saves.ts";
import dockerfile from "../image/Dockerfile" with { type: "text" };

const root = fs.mkdtempSync(path.join(os.tmpdir(), "helper-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

it("takes the volumes from before 0.20.0 along to the disk, and deletes none that has no copy there", () => {
  const [from, to] = [path.join(root, "images/volumes"), path.join(root, "disk")];
  const add = (where: string, volume: string, text: string) => {
    fs.mkdirSync(path.join(where, volume, "_data"), { recursive: true });
    fs.writeFileSync(path.join(where, volume, "_data/file"), text);
  };
  const run = (first = "") => {
    const { status, stdout } = spawnSync("sh", ["-c", `sync() { true; }\n${first}\n${WorkspaceContainers.takeAlong(from, to)}`], { encoding: "utf8" });
    return `${status} ${stdout}`.trim();
  };
  add(from, "db", "a database");
  add(from, "same", "older");
  add(to, "same", "newer");
  // Of a copy that stopped halfway.
  add(to, ".next", "half");
  fs.writeFileSync(path.join(from, "metadata.db"), "labels");
  assert.strictEqual(run('cp() { case "$*" in *db/*|*./db*) command cp "$@"; return 1 ;; esac; command cp "$@"; }'), "1 The volume db from before 0.20.0 cannot be copied to the disk of the workspace. Is that full?");
  assert.deepStrictEqual([fs.readdirSync(from), fs.readdirSync(to)], [["db", "metadata.db", "same"], ["metadata.db", "same"]]);
  assert.strictEqual(run(), "0");
  assert.deepStrictEqual([fs.readdirSync(from), fs.readdirSync(to)], [["metadata.db", "same"], ["db", "metadata.db", "same"]]);
  assert.strictEqual(fs.readFileSync(path.join(to, "db/_data/file"), "utf8"), "a database");
  assert.strictEqual(fs.readFileSync(path.join(to, "same/_data/file"), "utf8"), "newer");
  assert.strictEqual(fs.readFileSync(path.join(to, "metadata.db"), "utf8"), "labels");
});

it.effect("counts what systemd-run started as a job, and not what never ends, an agent's screen, or a name that can hide something", () =>
  Effect.gen(function* () {
    const unit = (id: string, { transient = "yes", restart = "no", slice = "app.slice" } = {}) => `Id=${id}\nTransient=${transient}\nRestart=${restart}\nSlice=${slice}\n`;
    const units = [
      ...[unit("convert.service"), unit("away-1a2b3c4d.service", { restart: "on-failure" }), unit("server.service", { restart: "always" })],
      ...[unit("mine.service", { transient: "no" }), unit("screen-1-ab.service", { slice: "screen-1.slice" }), unit("x\u001b[2J.service")],
    ].join("\n");
    const jobs = (code: number) =>
      Effect.gen(function* () {
        return yield* (yield* WorkspaceContainers.WorkspaceContainers).jobs("one");
      }).pipe(
        Effect.provide(
          WorkspaceContainers.layer({
            ...{ engine: ["podman"], dns: [], loginFile: "", asks: makeAsks(root), buildDir: root, helperDir: root, programsDir: root, user: "1000:1000" },
          }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, Layer.succeed(ProcessRunner.ProcessRunner, { run: () => Effect.succeed({ code, stdout: units, stderr: "" }), show: () => Effect.succeed(0) })))),
        ),
      );
    assert.deepStrictEqual(yield* jobs(0), ["convert", "away-1a2b3c4d"]);
    // Such as after an agent broke its system. A restart can be what helps.
    assert.deepStrictEqual(yield* jobs(127), []);
  }),
);

it.effect("says what a machine misses for Docker, and why one stopped, and tries again later", () =>
  Effect.gen(function* () {
    const file = (...names: string[]) => path.join(root, "machine", ...names);
    fs.mkdirSync(file("tmp"), { recursive: true });
    const asked: string[] = [];
    const known = { runtime: "runc", image: false, helper: "absent" };
    const runner = Layer.succeed(ProcessRunner.ProcessRunner, {
      run: ({ args }: ProcessRunner.ProcessInput) =>
        Effect.sync(() => {
          const line = args.filter((one) => !one.startsWith("--events-backend=")).join(" ");
          asked.push(line);
          const answer = (stdout: string, code = 0) => ({ code, stdout, stderr: "" });
          if (line.startsWith("info")) return answer(known.runtime);
          if (line.startsWith("ps")) return answer(`roamspace-x\trunning\n${known.helper === "absent" ? "" : `roamspace-x-docker\t${known.helper}`}`);
          if (line.startsWith("logs")) return answer("no room\n[rootlesskit:parent] error: child exited: exit status 1");
          if (line.startsWith("image inspect")) return answer("", known.image ? 0 : 1);
          if (line.startsWith("build")) known.image = true;
          if (line.startsWith("rm")) known.helper = "absent";
          if (line.startsWith("run -d")) known.helper = "running";
          return answer("");
        }),
    } as unknown as ProcessRunner.ProcessRunner["Service"]);
    const count = (what: string) => asked.filter((line) => line.startsWith(what)).length;
    yield* Effect.gen(function* () {
      const containers = yield* WorkspaceContainers.WorkspaceContainers;
      // Several workspaces, every ten seconds.
      for (const _ of [1, 2]) assert.include((yield* Effect.flip(containers.prepareDocker)).message, "sudo apt-get install crun");
      assert.strictEqual(count("info"), 1);
      known.runtime = "crun";
      yield* TestClock.adjust("5 minutes");
      yield* Effect.all([containers.prepareDocker, containers.prepareDocker], { concurrency: 2 });
      assert.strictEqual(count("build"), 1);

      const attach = Effect.match(containers.attachDocker({ id: "x", directory: file("disk"), tmp: file("tmp") }), { onSuccess: (how) => how, onFailure: ({ message }) => message });
      assert.deepStrictEqual([yield* attach, yield* attach, count("run -d")], ["starting", "starting", 1]);
      // Whoever has one of these mounted keeps it.
      const { ino } = fs.statSync(file("docker/passwd"));
      for (let step = 0; step < 60; step += 1, yield* TestClock.adjust("10 seconds")) {
        known.helper = "exited";
        const how = yield* attach;
        if (step === 0) assert.match(how, /it stopped\. no room$/u);
      }
      assert.isAtLeast(count("run -d"), 4);
      assert.isAtMost(count("run -d"), 7);
      assert.strictEqual(fs.statSync(file("docker/passwd")).ino, ino);
      known.helper = "running";
      const server = net.createServer();
      yield* Effect.promise(() => new Promise<void>((resolve) => void server.listen(file("tmp/docker.sock"), resolve)));
      assert.strictEqual(yield* attach, "ready");
      server.close();
    }).pipe(
      Effect.provide(
        WorkspaceContainers.layer({
          ...{ engine: ["podman"], dns: [], loginFile: "", asks: makeAsks(file("asks")), user: "1000:1000", root: file() },
          ...{ buildDir: file("image"), helperDir: file("docker"), programsDir: file() },
        }).pipe(Layer.provide(runner)),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("`docker` in a workspace waits for the engine, or says what is wrong", () => {
  const at = (name: string) => path.join(root, name);
  const script = fs.readFileSync("image/docker.sh", "utf8").replace("/opt/roamspace/docker/docker", at("real")).replace("/tmp/docker.sock", at("docker.sock")).replace("/run/away/out/docker", at("state"));
  fs.writeFileSync(at("docker"), script, { mode: 0o755 });
  // Only `ps` needs the engine.
  fs.writeFileSync(at("real"), '#!/bin/sh\necho "real $*"\ncase "$*" in *ps*) exit 1 ;; esac\n', { mode: 0o755 });
  const run = (state: string, command: string, engine = `unix://${at("docker.sock")}`) => {
    fs.writeFileSync(at("state"), `${state}\n`);
    const { stdout, stderr, status } = spawnSync(at("docker"), command.split(" "), { encoding: "utf8", timeout: 10_000, env: { ...process.env, DOCKER_HOST: engine } });
    return `${status} ${stdout}${stderr}`.trim();
  };
  const broken = "Docker does not work in this workspace. It needs crun.";
  assert.strictEqual(run(broken, "ps"), `1 real ps\n${broken}`);
  assert.strictEqual(run(broken, "compose config"), "0 real compose config");
  assert.match(run("off", "ps"), /^1 real ps\nDocker is off in this workspace\./u);
  assert.strictEqual(run("starting", "ps", "ssh://elsewhere"), "1 real ps");
  // It becomes ready while it waits.
  const later = spawnSync("bash", ["-c", `echo starting > "$1"; (sleep 1; python3 -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$2") & "$3" ps; wait`, "sh", at("state"), at("docker.sock"), at("docker")], { encoding: "utf8", env: { ...process.env, DOCKER_HOST: `unix://${at("docker.sock")}` } });
  assert.strictEqual(`${later.stdout}${later.stderr}`, "real ps\n");
});

it("has the same version of Docker inside and beside a workspace", () => {
  const [inside, beside] = [dockerfile, HELPER_RECIPE.Dockerfile].map((text) => /docker:([\d.]+)-/u.exec(text)?.[1]);
  assert.isDefined(inside);
  assert.strictEqual(inside, beside);
});

it("finds the files of a volume in a save, under the name that Docker gives them", () => {
  assert.strictEqual(placeIn({ whole: true }, "/images/volumes/db/_data/x"), "/volumes/db/_data/x");
  assert.isUndefined(placeIn({ whole: false }, "/images/volumes/db"));
});
