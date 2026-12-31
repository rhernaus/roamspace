/** What roamspace deletes by itself on a machine, what needs a restart, which group its containers are in, and where their logs are. With an engine that only writes down what it is asked. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, beforeEach, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import { makeAsks } from "../src/asks.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import { HELPER_IMAGE, imageForT3, localImage, RECIPE } from "../src/image.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import { Steps } from "../src/steps.ts";
import * as T3 from "../src/t3.ts";

let root = "";
beforeEach(() => void (root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tidy-"))));
afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

/** Runs `what` with an engine that answers with `answer`, or refuses if that is undefined. Gives all commands. */
const use = <A>(
  answer: (args: string) => string | undefined,
  what: (containers: WorkspaceContainers.WorkspaceContainers["Service"]) => Effect.Effect<A, WorkspaceContainers.ContainerError>,
) =>
  Effect.gen(function* () {
    const ran: string[] = [];
    const run: ProcessRunner.ProcessRunner["Service"]["run"] = ({ args, lines }) =>
      Effect.sync(() => {
        // Its events stay out of the journal.
        if (args[0] !== "unshare") assert.strictEqual(args[0], "--events-backend=file");
        const line = args.slice(args[0] === "unshare" ? 0 : 1).join(" ");
        ran.push(line);
        const stdout = answer(line);
        stdout?.split("\n").forEach((one) => lines?.(one));
        return { code: stdout === undefined ? 1 : 0, stdout: stdout ?? "", stderr: "" };
      });
    yield* Effect.flatMap(WorkspaceContainers.WorkspaceContainers, what).pipe(
      Effect.provide(
        WorkspaceContainers.layer({
          ...{ engine: ["podman"], dns: [], loginFile: "", asks: makeAsks(`${root}/asks`), user: "1000:1000" },
          ...{ buildDir: root, helperDir: root, programsDir: `${root}/programs`, root },
        }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, Layer.succeed(ProcessRunner.ProcessRunner, { run, show: () => Effect.succeed(0) })))),
      ),
    );
    return ran;
  });

it.live("images and programs of older versions go, but not what is needed, the version before, or what is of the owner", () =>
  Effect.gen(function* () {
    const [current, older] = [localImage(imageForT3("9.0.0")).tag, localImage(imageForT3("8.0.0")).tag];
    const made = (hash: string) => `localhost/roamspace:8.0.0-${hash.repeat(10)}`;
    const theirs = ["localhost/roamspace:mine", "localhost/my-roamspace:8.0.0-1111111111", "docker.io/library/postgres:17", "<none>:<none>"];
    const helper = (hash: string) => `localhost/roamspace-docker:${hash.repeat(10)}`;
    // The newest first. Another machine uses the one with b.
    const images = [current, made("a"), theirs[0]!, made("b"), made("c"), older, ...theirs.slice(1), helper("d"), helper("e"), HELPER_IMAGE, helper("f")];
    const programs = ["1111111111111111", "2222222222222222", "2222222222222222.half", "notes"];
    for (const name of programs) NodeFS.mkdirSync(`${root}/programs/${name}`, { recursive: true });
    const ran = yield* use(
      (args) => {
        if (args.startsWith("images ")) return images.join("\n");
        if (args === `rmi ${made("b")}`) return undefined;
        if (args.startsWith("ps ")) return "roamspace-one\nroamspace-one-docker\n";
        if (args.startsWith("inspect ")) return `/x/states/1/state\n${root}/programs/1111111111111111\n\n`;
        return "";
      },
      (containers) =>
        // One workspace has an older T3 Code.
        Effect.map(containers.tidy([imageForT3("9.0.0"), imageForT3("8.0.0"), "registry.example.com/mine:1"]), (gone) =>
          assert.deepStrictEqual(gone, [made("c"), helper("f")]),
        ),
    );
    // Without --force, the engine keeps what a container uses.
    assert.deepStrictEqual(ran.filter((line) => line.startsWith("rmi")), [made("b"), made("c"), helper("f")].map((tag) => `rmi ${tag}`));
    assert.deepStrictEqual(ran.filter((line) => line.includes("rm -rf")).map((line) => line.split(" ").at(-1)), [`${root}/programs/2222222222222222`]);
  }),
);

/** An engine that has an image with the scripts of an older version, and one workspace. */
const withImage = () => {
  const now = { mounted: "", state: "running", built: 0 };
  const answer = (args: string) => {
    if (args.startsWith("build ")) now.built += 1;
    if (args.startsWith("create ")) return "made";
    if (args.startsWith("cp made:")) {
      const to = args.split(" ").at(-1)!;
      for (const [name, text] of [["bin/away", "old"], ["lib/session", "old"], ["docs/gone.md", "old"], ["t3/t3", "of the image"]] as const) {
        NodeFS.mkdirSync(NodePath.dirname(`${to}/${name}`), { recursive: true });
        NodeFS.writeFileSync(`${to}/${name}`, text);
      }
    }
    if (args.startsWith("ps ")) return `roamspace-one\t${now.state}`;
    if (args.startsWith("inspect ")) return now.mounted;
    return "";
  };
  return { now, answer };
};
const read = (file: string) => NodeFS.readFileSync(file, "utf8");

it.live("a new version of a script reaches running workspaces at once, or waits for a restart if a program there goes on with it", () =>
  Effect.gen(function* () {
    const { now, answer } = withImage();
    const image = imageForT3("9.0.0");
    yield* use(answer, (containers) => containers.prepare(image));
    const [name, ...others] = NodeFS.readdirSync(`${root}/programs`);
    assert.deepStrictEqual(others, []);
    const folder = `${root}/programs/${name}`;
    const isNew = () => [read(`${folder}/bin/away`) === RECIPE["away.mjs"], read(`${folder}/docs/updates.md`) === RECIPE["docs/updates.md"], !NodeFS.existsSync(`${folder}/docs/gone.md`)];
    assert.deepStrictEqual(isNew(), [true, true, true]);
    assert.strictEqual(read(`${folder}/lib/session`), RECIPE["session.sh"]);
    assert.strictEqual(NodeFS.statSync(`${folder}/bin/away`).mode & 0o777, 0o755);
    assert.strictEqual(read(`${folder}/t3/t3`), "of the image");

    // The version before wrote this one, and only differs in what a workspace gets at once. A program that runs keeps its file.
    const older = () => {
      for (const file of ["bin/away", "docs/updates.md", "docs/gone.md", "lib/session", "newest"]) NodeFS.writeFileSync(`${folder}/${file}`, "older");
      return NodeFS.openSync(`${folder}/bin/away`, "r");
    };
    const another = `${root}/programs/1111111111111111`;
    NodeFS.cpSync(folder, another, { recursive: true });
    for (const again of [(containers: WorkspaceContainers.WorkspaceContainers["Service"]) => containers.refresh, (containers: WorkspaceContainers.WorkspaceContainers["Service"]) => containers.prepare(image)]) {
      const running = older();
      NodeFS.writeFileSync(`${another}/bin/away`, "its own");
      yield* use(answer, again);
      assert.deepStrictEqual(isNew(), [true, true, true]);
      assert.strictEqual(NodeFS.readFileSync(running, "utf8"), "older");
      NodeFS.closeSync(running);
      assert.strictEqual(read(`${folder}/lib/session`), "older");
      assert.strictEqual(read(`${another}/bin/away`), "its own");
    }

    const isOutdated = Effect.fnUntraced(function* (mounted: string, state = "running") {
      Object.assign(now, { mounted, state });
      let is: boolean | undefined;
      yield* use(answer, (containers) => Effect.map(containers.isOutdated("one", image), (found) => void (is = found)));
      return is;
    });
    assert.deepStrictEqual([yield* isOutdated(folder), yield* isOutdated(another), yield* isOutdated(another, "exited")], [false, true, false]);
    // An update could not write them all, such as on a full disk. Then nobody hears that it is done, until it is.
    NodeFS.writeFileSync(`${folder}/newest`, "older");
    NodeFS.rmSync(`${folder}/bin/away`);
    NodeFS.mkdirSync(`${folder}/bin/away/full`, { recursive: true });
    yield* use(answer, (containers) => Effect.map(Effect.result(containers.refresh), ({ _tag }) => assert.strictEqual(_tag, "Failure")));
    assert.isTrue(yield* isOutdated(folder));
    NodeFS.rmSync(`${folder}/bin/away`, { recursive: true });
    yield* use(answer, (containers) => containers.refresh);
    assert.isFalse(yield* isOutdated(folder));
    // What is ready for a restart stays, and so does what a container still has.
    now.mounted = another;
    yield* use((args) => (args.startsWith("images ") ? localImage(image).tag : answer(args)), (containers) => containers.tidy([image]));
    assert.deepStrictEqual(NodeFS.readdirSync(`${root}/programs`).sort(), [another, folder].map((one) => NodePath.basename(one)).sort());
  }),
);

it.live("if the options of a container change, workspaces restart for that", () =>
  Effect.gen(function* () {
    for (const file of ["dev/kvm", "dev/dri/renderD128"]) {
      NodeFS.mkdirSync(NodePath.dirname(`${root}/${file}`), { recursive: true });
      NodeFS.writeFileSync(`${root}/${file}`, "");
      NodeFS.chmodSync(`${root}/${file}`, 0o666);
    }
    const spec = { id: "one", name: "one", image: "own:1", directory: `${root}/disk`, tmp: `${root}/tmp`, docker: true, devices: true, timeZone: "Europe/Amsterdam" };
    const runtime = NodePath.join(spec.directory, "state", ...T3.RUNTIME);
    let state = "";
    const ran = yield* use(
      (args) => {
        if (args.startsWith("info ")) return "systemd";
        if (args === "start roamspace-one") {
          NodeFS.mkdirSync(NodePath.dirname(runtime), { recursive: true });
          NodeFS.writeFileSync(runtime, "");
          state = "roamspace-one\trunning";
        }
        return args.startsWith("ps ") ? state : "";
      },
      (containers) => Effect.andThen(containers.launch(spec), containers.attachDocker(spec)),
    );
    const given = ran.filter((line) => /^(create|run -d) /u.test(line)).map((line) => line.replace(/programs\/[0-9a-f]{16}/gu, "programs").replaceAll(root, ""));
    assert.lengthOf(given, 2);
    const files = ["seccomp.json", "passwd", "group", "subuid", "subgid"].map((name) => read(`${root}/${name}`));
    const hash = NodeCrypto.createHash("sha256").update(JSON.stringify([given, files])).digest("hex").slice(0, 10);
    assert.strictEqual(WorkspaceContainers.OPTIONS, hash, `The options of the container changed. In src/Containers.ts, put this there: export const OPTIONS = "${hash}"`);
  }),
);

it.live("all containers have a log of their own, and are in the group with the limit if systemd makes the groups", () =>
  Effect.gen(function* () {
    for (const manager of ["systemd", "cgroupfs"]) {
      const spec = { id: "one", name: "one", image: "own:1", directory: `${root}/${manager}`, tmp: `${root}/tmp`, docker: true };
      const runtime = NodePath.join(spec.directory, "state", ...T3.RUNTIME);
      let state = "";
      const ran = yield* use(
        (args) => {
          if (args.startsWith("info ")) return manager;
          if (args === "start roamspace-one") {
            NodeFS.mkdirSync(NodePath.dirname(runtime), { recursive: true });
            NodeFS.writeFileSync(runtime, "");
            state = "roamspace-one\trunning";
          }
          if (args.startsWith("ps ")) return args.includes("label=roamspace-lent") ? "" : state;
          return args.startsWith("port ") ? "127.0.0.1:2200" : "";
        },
        (containers) =>
          Effect.gen(function* () {
            yield* containers.launch(spec);
            yield* containers.attachDocker(spec);
            yield* containers.lend({ machine: "roamspace-0", host: "h", image: "own:1", address: "127.0.0.1", seconds: 1, idleMinutes: 1, publicKey: "k", memoryBytes: 1 });
          }),
      );
      const started = ran.filter((line) => /^(create|run -d) /u.test(line));
      assert.lengthOf(started, 3);
      // A lent container gets the scripts of this version before it starts.
      assert.deepStrictEqual(ran.filter((line) => /^(cp|start) .*roamspace-0-lent/u.test(line)), [`cp ${root}/programs/scripts/. roamspace-0-lent:/opt/roamspace`, "start roamspace-0-lent"]);
      for (const line of started) {
        assert.strictEqual(line.includes("--cgroup-parent=roamspace.slice"), manager === "systemd", line);
        assert.include(line, "--log-driver=k8s-file --log-opt=max-size=10m");
      }
      // A build in Docker ends before T3 Code does.
      assert.include(started[1], "--oom-score-adj=300");
    }
  }),
);

it.live("the last lines of a container that ended by itself are kept, before it is removed", () =>
  Effect.gen(function* () {
    const known = { workspace: "", helper: "" };
    const answer = (args: string) => {
      if (args.startsWith("ps ")) return [["roamspace-one", known.workspace], ["roamspace-one-docker", known.helper]].filter(([, state]) => state !== "").map((one) => one.join("\t")).join("\n");
      if (args.startsWith("logs ")) return `first line\nlast line of ${args.split(" ").at(-1)}`;
      if (args === "start roamspace-one") known.workspace = "exited";
      if (args.startsWith("rm ")) known[args.endsWith("-docker") ? "helper" : "workspace"] = "";
      return "";
    };
    const heard: unknown[] = [];
    const listen = Effect.provide(Logger.layer([Logger.make(({ message }) => void heard.push(message))]));
    const stop = use(answer, (containers) => containers.stop("one")).pipe(listen);

    Object.assign(known, { workspace: "running", helper: "running" });
    assert.isFalse((yield* stop).some((line) => line.startsWith("logs")));
    assert.deepStrictEqual(heard, []);

    Object.assign(known, { workspace: "exited", helper: "exited" });
    const ran = yield* stop;
    assert.deepStrictEqual(heard, ["roamspace-one", "roamspace-one-docker"].map((container) => ["A container had stopped", { container, log: `first line\nlast line of ${container}` }]));
    assert.isBelow(ran.findLastIndex((line) => line.startsWith("logs")), ran.findIndex((line) => line.startsWith("rm")));

    // A start that fails says it in its message. The next try does not say it again.
    heard.length = 0;
    const spec = { id: "one", name: "one", image: "own:1", directory: root, tmp: `${root}/tmp`, docker: true };
    yield* use(answer, (containers) =>
      Effect.gen(function* () {
        const { message } = yield* Effect.flip(containers.launch(spec));
        assert.include(message, "it stopped during startup. first line last line of roamspace-one");
        yield* containers.stop("one");
      }).pipe(Effect.orDie),
    ).pipe(listen);
    assert.deepStrictEqual([known.workspace, heard], ["", []]);
  }),
);

it.live("whoever waits for a new image hears how far it is", () =>
  Effect.gen(function* () {
    const heard: string[] = [];
    // What Podman 5.7 says.
    const says = "STEP 1/4: FROM scratch\nSTEP 2/4: LABEL a=1\n--> 057524a45068\nSTEP 4/4: ENV c=2\nCOMMIT t";
    let isThere = false;
    const answer = (args: string) => {
      if (args.startsWith("image inspect")) return isThere ? "" : undefined;
      if (!args.startsWith("build ")) return "";
      isThere = true;
      return says;
    };
    yield* use(answer, (containers) => Effect.provideService(containers.fetch(imageForT3("9.0.0")), Steps, (line) => void heard.push(line)));
    const text = "Building the workspace image. This takes minutes, once for each new image…";
    assert.deepStrictEqual(heard, [text, `${text} 20%`, `${text} 70%`]);
  }),
);
