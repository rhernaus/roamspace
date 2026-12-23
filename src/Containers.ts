import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { localImage, RECIPE } from "./image.ts";
import * as ProcessRunner from "./ProcessRunner.ts";
import * as T3 from "./t3.ts";

export class ContainerError extends Schema.TaggedError<ContainerError>()("ContainerError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `The container engine could not ${this.operation}: ${this.detail}`;
  }
}

export interface ContainerSpec {
  readonly id: string;
  readonly name: string;
  readonly image: string;
  /** Mounted at /state. */
  readonly directory: string;
}

/** `stopped` still occupies its name. An engine that cannot answer is an error, never `absent`. */
export type ContainerStatus = "absent" | "stopped" | "paused" | "running";

export class WorkspaceContainers extends Context.Service<
  WorkspaceContainers,
  {
    readonly status: (id: string) => Effect.Effect<ContainerStatus, ContainerError>;
    /** Makes an image available here, building or pulling it if it is missing. */
    readonly prepare: (image: string) => Effect.Effect<void, ContainerError>;
    /** Returns once T3 inside serves requests. */
    readonly launch: (spec: ContainerSpec) => Effect.Effect<void, ContainerError>;
    readonly pause: (id: string) => Effect.Effect<void, ContainerError>;
    readonly unpause: (id: string) => Effect.Effect<void, ContainerError>;
    /** Returns only after the engine confirms the container is gone. */
    readonly stop: (id: string) => Effect.Effect<void, ContainerError>;
    readonly exec: (
      id: string,
      args: ReadonlyArray<string>,
      options?: { readonly stdin?: string; readonly show?: boolean },
    ) => Effect.Effect<string, ContainerError>;
    /** Copies one file out of an image. */
    readonly extract: (
      image: string,
      source: string,
      target: string,
    ) => Effect.Effect<void, ContainerError>;
  }
>()("roamspace/WorkspaceContainers") {}

export interface ContainerOptions {
  /** Such as `["podman"]` or `["sudo", "-n", "docker"]`. */
  readonly engine: ReadonlyArray<string>;
  readonly dns: ReadonlyArray<string>;
  /** Provider sign-in for this machine. Never part of a save. */
  readonly loginFile: string;
  /** Where image builds get their files. */
  readonly buildDir: string;
  readonly user: string;
}

const containerName = (id: string) => `roamspace-${id}`;

const parseContainerStatus = (output: string): ContainerStatus | undefined => {
  const states = output.split("\n").filter((line) => line.trim() !== "");
  if (states.length === 0) return "absent";
  if (states.length > 1) return undefined;
  const state = states[0]!.trim().toLowerCase();
  if (state === "paused") return "paused";
  if (["created", "configured", "initialized", "exited", "stopped", "dead"].includes(state))
    return "stopped";
  // Also restarting, stopping and removing: its processes may still write.
  return "running";
};

const make = Effect.fn("WorkspaceContainers.make")(function* (options: ContainerOptions) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [command, ...prefix] = options.engine;
  const podman = options.engine.at(-1) === "podman";

  const call = Effect.fn("WorkspaceContainers.call")(function* (
    operation: string,
    args: ReadonlyArray<string>,
    timeout: "2 minutes" | "30 minutes" = "2 minutes",
  ) {
    const result = yield* runner
      .run({ command: command!, args: [...prefix, ...args], timeout })
      .pipe(
        Effect.mapError(
          (cause) => new ContainerError({ operation, detail: "it did not answer", cause }),
        ),
      );
    if (result.code !== 0)
      return yield* new ContainerError({ operation, detail: result.stderr.trim().slice(-400) });
    return result.stdout.trim();
  });

  const status = Effect.fn("WorkspaceContainers.status")(function* (id: string) {
    const output = yield* call("list containers", [
      "ps",
      "-a",
      "--filter",
      `label=roamspace=${id}`,
      "--format",
      "{{.State}}",
    ]);
    const parsed = parseContainerStatus(output);
    if (parsed === undefined)
      return yield* new ContainerError({
        operation: "list containers",
        detail: `more than one container belongs to workspace ${id}`,
      });
    return parsed;
  });

  const pause = (id: string) =>
    Effect.asVoid(call("pause the workspace", ["pause", containerName(id)]));
  const unpause = (id: string) =>
    Effect.asVoid(call("unpause the workspace", ["unpause", containerName(id)]));

  const stop = Effect.fn("WorkspaceContainers.stop")(function* (id: string) {
    const before = yield* status(id);
    if (before === "absent") return;
    if (before === "paused") yield* unpause(id);
    if (before !== "stopped")
      yield* call("stop the workspace", ["stop", "-t", "30", containerName(id)]);
    // Podman can report a dead container as stopping, and a removal can commit before it fails.
    const removed = yield* Effect.result(
      call("remove the container", ["rm", "-f", containerName(id)]),
    );
    if ((yield* status(id)) === "absent") return;
    if (removed._tag === "Failure") return yield* removed.failure;
    return yield* new ContainerError({
      operation: "remove the container",
      detail: "it is still listed",
    });
  });

  const launch = Effect.fn("WorkspaceContainers.launch")(function* (spec: ContainerSpec) {
    yield* stop(spec.id);
    // Written again once this start is ready. A crash or a restore leaves an older one.
    const runtime = path.join(spec.directory, ...T3.RUNTIME);
    yield* fs
      .remove(runtime, { force: true })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ContainerError({ operation: "start the workspace", detail: cause.message, cause }),
        ),
      );
    // Created first: that can take a while, and a created container does not run.
    yield* call(
      "create the workspace's container",
      [
        "create",
        "--pull=never",
        "--name",
        containerName(spec.id),
        "--hostname",
        spec.name,
        "--label",
        `roamspace=${spec.id}`,
        // Only the workspace host may start it again, after checking who owns it.
        "--restart=no",
        ...(podman ? ["--userns=keep-id"] : []),
        ...options.dns.map((server) => `--dns=${server}`),
        "--user",
        options.user,
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        // Browsers and databases need more than the usual 64 MB.
        "--shm-size=1g",
        "--tmpfs",
        "/tmp:rw,exec,mode=1777",
        "--env-file",
        options.loginFile,
        "-v",
        `${spec.directory}:/state`,
        localImage(spec.image).tag,
      ],
      "2 minutes",
    );
    yield* call("start the workspace", ["start", containerName(spec.id)]);
    for (let attempt = 0; attempt < 480; attempt += 1) {
      if (yield* fs.exists(runtime).pipe(Effect.orElseSucceed(() => false))) return;
      if (attempt % 8 === 7 && (yield* status(spec.id)) !== "running")
        return yield* new ContainerError({
          operation: "start the workspace",
          detail: `it stopped during startup. See the log of container ${containerName(spec.id)}`,
        });
      yield* Effect.sleep("250 millis");
    }
    return yield* new ContainerError({
      operation: "start the workspace",
      detail: "T3 Code inside it was not ready after two minutes",
    });
  });

  /** Podman copies an image for this user on first use. Not while a workspace waits to start. */
  const mapUsers = Effect.fn("WorkspaceContainers.mapUsers")(function* (tag: string) {
    if (!podman) return;
    const args = ["create", "--pull=never", "--userns=keep-id", "--user", options.user, tag];
    const id = (yield* call("prepare the image", args, "30 minutes")).split("\n").at(-1)!;
    yield* call("remove a container", ["rm", id]);
  });

  const prepare = Effect.fn("WorkspaceContainers.prepare")(function* (image: string) {
    const { tag, build } = localImage(image);
    const present = yield* Effect.result(call("look for an image", ["image", "inspect", tag]));
    if (present._tag === "Success") return;
    if (build === null) {
      yield* call(`get the image ${tag}`, ["pull", tag], "30 minutes");
      return yield* mapUsers(tag);
    }
    yield* Effect.logInfo("Building the workspace image. This takes a few minutes, once per version.");
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(options.buildDir, { recursive: true, mode: 0o700 });
      for (const [name, text] of Object.entries(RECIPE))
        yield* fs.writeFileString(path.join(options.buildDir, name), text);
    }).pipe(
      Effect.mapError(
        (cause) => new ContainerError({ operation: "build the image", detail: cause.message, cause }),
      ),
    );
    yield* call("build the image", ["build", ...build, "-t", tag, options.buildDir], "30 minutes");
    yield* mapUsers(tag);
  });

  const exec: WorkspaceContainers["Service"]["exec"] = Effect.fn("WorkspaceContainers.exec")(
    function* (id, args, { stdin, show = false } = {}) {
      const operation = "run a command in the workspace";
      const input = {
        command: command!,
        args: [
          ...prefix,
          "exec",
          ...(stdin === undefined ? [] : ["-i"]),
          containerName(id),
          ...args,
        ],
        timeout: "10 minutes",
        ...(stdin === undefined ? {} : { stdin }),
      } as const;
      // The engine refuses while a save freezes the workspace, and the command never ran.
      for (let attempt = 0; attempt < 120; attempt += 1) {
        if ((yield* status(id)) === "paused") {
          yield* Effect.sleep("500 millis");
          continue;
        }
        const result = yield* (show
          ? Effect.map(runner.show(input), (code) => ({ code, stdout: "", stderr: "" }))
          : runner.run(input)
        ).pipe(
          Effect.mapError(
            (cause) => new ContainerError({ operation, detail: "it did not finish", cause }),
          ),
        );
        if (result.code === 0) return result.stdout.trim();
        if (!/is paused|exec sessions on running containers/u.test(result.stderr))
          return yield* new ContainerError({
            operation,
            detail: show ? "see above" : result.stderr.trim().slice(-400),
          });
      }
      return yield* new ContainerError({ operation, detail: "it stayed frozen for a save" });
    },
  );

  const extract = Effect.fn("WorkspaceContainers.extract")(function* (
    image: string,
    source: string,
    target: string,
  ) {
    const id = (yield* call("fetch an image", ["create", image], "30 minutes")).split("\n").at(-1)!;
    yield* call("copy a tool", ["cp", `${id}:${source}`, target]).pipe(
      Effect.ensuring(Effect.ignore(call("remove a container", ["rm", id]))),
    );
  });

  return WorkspaceContainers.of({ status, prepare, launch, pause, unpause, stop, exec, extract });
});

export const layer = (options: ContainerOptions) =>
  Layer.effect(WorkspaceContainers, make(options));
