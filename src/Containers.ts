import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../package.json" with { type: "json" };
import { ASKS, type Asks } from "./asks.ts";
import { staysInside } from "./Contents.ts";
import { HELPER_IMAGE, HELPER_RECIPE, localImage, RECIPE } from "./image.ts";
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

export interface BuiltImage {
  readonly tag: string;
  readonly present: boolean;
  readonly save: ReadonlyArray<string>;
  readonly load: ReadonlyArray<string>;
}

export interface ContainerSpec {
  readonly id: string;
  readonly name: string;
  readonly image: string;
  /** Mounted at /state. */
  readonly directory: string;
  readonly docker: boolean;
  /** Gives it KVM and the GPU, as far as this machine has them. */
  readonly devices?: boolean | undefined;
  readonly timeZone?: string | undefined;
}

export interface Devices {
  /** For the engine, when it makes a container. */
  readonly flags: ReadonlyArray<string>;
  /** Such as `KVM`. */
  readonly found: ReadonlyArray<string>;
  /** What this machine has, but a workspace cannot get, and what its owner can do about that. */
  readonly problems: ReadonlyArray<string>;
}

/** Relative to the workspace's state directory. The image's DOCKER_HOST names it too. */
const DOCKER_SOCKET = ["cache", "docker.sock"] as const;
// Ubuntu lets rootlesskit make user namespaces only at this path, and only when a shell starts it.
const ROOTLESSKIT = "exec rootlesskit --net=slirp4netns --mtu=65520 --disable-host-loopback --copy-up=/etc --copy-up=/run";
// Its own DNS relay only asks the first server, so the workspace's servers come before it.
// Tests that start containers look for them at the bridge's gateway if they find Docker's /.dockerenv. Their ports
// are open on the workspace's own address, so the bridge gets that one. Not in another subnet than the usual one: a
// network that is already in /images could overlap with it, and then Docker does not start.
const DOCKERD = `mkdir -p /tmp/run && grep ^nameserver /etc/resolv.conf > /tmp/dns
[ ! -e /.dockerenv ] || ip -4 -o addr show eth0 | awk '$4 ~ "^172[.]17[.].*/16$" {print "--bip=" $4}' > /tmp/bip
${ROOTLESSKIT} --port-driver=builtin sh -c '
  { cat /tmp/dns; grep -v ^nameserver /etc/resolv.conf; echo nameserver 10.0.2.3; } > /tmp/resolv
  cat /tmp/resolv > /etc/resolv.conf
  exec dockerd $(cat /tmp/bip 2>/dev/null) --data-root=/images --exec-root=/tmp/run/docker --pidfile=/tmp/run/docker.pid \\
    --host=unix:///state/${DOCKER_SOCKET.join("/")}'`;

/** `stopped` still occupies its name. An engine that cannot answer is an error, never `absent`. */
export type ContainerStatus = "absent" | "stopped" | "paused" | "running";

export class WorkspaceContainers extends Context.Service<
  WorkspaceContainers,
  {
    readonly status: (id: string) => Effect.Effect<ContainerStatus, ContainerError>;
    /**
     * For an image that is built here, not pulled: its name in the engine, whether this machine has
     * it, and the commands that write and read it as one file. Null for any other image.
     */
    readonly built: (image: string) => Effect.Effect<BuiltImage | null, ContainerError>;
    /** Call this after `load` has read an image. */
    readonly loaded: (tag: string) => Effect.Effect<void, ContainerError>;
    /** Makes an image available here, building or pulling it if it is missing. */
    readonly prepare: (image: string, docker: boolean) => Effect.Effect<void, ContainerError>;
    /** Returns once T3 inside serves requests. Without Docker if only that does not start. */
    readonly launch: (spec: ContainerSpec) => Effect.Effect<void, ContainerError>;
    /** What a workspace with `devices` gets on this machine. */
    readonly devices: Effect.Effect<Devices, ContainerError>;
    /** Starts the Docker helper of a running workspace, unless it runs. */
    readonly attachDocker: (spec: ContainerSpec) => Effect.Effect<void, ContainerError>;
    /** Deletes the images, containers and volumes that a workspace's helper kept here. */
    readonly forgetDocker: (id: string) => Effect.Effect<void, ContainerError>;
    /** Removes a directory with files that a container made as another user. */
    readonly erase: (directory: string) => Effect.Effect<void, ContainerError>;
    /**
     * Writes down what changed in the system of a running workspace, so that a save has it. Never fails. Not a part of
     * `stop`, because a copy that lost its workspace has to stop at once.
     */
    readonly keepChanges: (id: string) => Effect.Effect<void>;
    readonly pause: (id: string) => Effect.Effect<void, ContainerError>;
    readonly unpause: (id: string) => Effect.Effect<void, ContainerError>;
    /** Returns only after the engine confirms the container is gone. */
    readonly stop: (id: string) => Effect.Effect<void, ContainerError>;
    readonly exec: (
      id: string,
      args: ReadonlyArray<string>,
      options?: { readonly stdin?: string; readonly show?: boolean },
    ) => Effect.Effect<string, ContainerError>;
    /** Runs a command with this program's own input and output, however long it takes. Gives its exit code. */
    readonly enter: (
      id: string,
      args: ReadonlyArray<string>,
      terminal: boolean,
    ) => Effect.Effect<number, ContainerError>;
    /**
     * Starts an empty container that only the owner of `publicKey` can enter, over SSH. It gets
     * nothing of this machine. Gives its port on `address`, and the key of its SSH server.
     */
    readonly lend: (spec: {
      readonly machine: string;
      readonly host: string;
      readonly image: string;
      readonly address: string;
      readonly seconds: number;
      readonly idleMinutes: number;
      readonly publicKey: string;
      readonly memoryBytes: number;
    }) => Effect.Effect<{ readonly port: number; readonly hostKey: string }, ContainerError>;
    readonly lent: Effect.Effect<
      ReadonlyArray<{ readonly machine: string; readonly running: boolean }>,
      ContainerError
    >;
    readonly endLent: (machine: string) => Effect.Effect<void, ContainerError>;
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
  readonly asks: Asks;
  /** Where image builds get their files. */
  readonly buildDir: string;
  /** Where the Docker helper gets its user and group files. */
  readonly helperDir: string;
  readonly user: string;
  /** Where the devices and NVIDIA's description of its files are. Only tests have another one than `/`. */
  readonly root?: string;
}

const containerName = (id: string) => `roamspace-${id}`;
const helperName = (id: string) => `${containerName(id)}-docker`;
/** An image from before 0.16.0 has nothing to keep. See `image/as-root.sh`. */
const KEEP = '[ ! -e /run/roamspace/began ] || exec sudo -n /usr/local/lib/roamspace/as-root keep';
/**
 * What a container may ask of the kernel: all, for browsers with a sandbox of their own and programs that debug others.
 * But for two things, the kernel does not look at which container asks:
 * - Deleting a btrfs subvolume by its number, also one of another workspace. `protect` in Contents.ts does not stop root.
 * - Keys, such as that of an encrypted disk. Docker's root shares them with the machine. ENOSYS, because then programs
 *   go on without.
 */
const SYSTEM_CALLS = {
  defaultAction: "SCMP_ACT_ALLOW",
  architectures: ["SCMP_ARCH_X86_64", "SCMP_ARCH_X86", "SCMP_ARCH_X32"],
  syscalls: [
    {
      names: ["ioctl"],
      action: "SCMP_ACT_ERRNO",
      errnoRet: 1,
      // BTRFS_IOC_SNAP_DESTROY_V2. The kernel only looks at the lower half.
      args: [{ index: 1, value: 0xffffffff, valueTwo: 0x5000943f, op: "SCMP_CMP_MASKED_EQ" }],
    },
    { names: ["add_key", "keyctl", "request_key"], action: "SCMP_ACT_ERRNO", errnoRet: 38 },
  ],
};
const LENT = "-lent";
const LENT_NETWORK = "roamspace-lent-apart";

const parseContainerStatus = (states: ReadonlyArray<string>): ContainerStatus | undefined => {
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

  /** For use in a container, where another user may read them. */
  const writeFiles = (
    operation: string,
    directory: string,
    files: Readonly<Record<string, string>>,
  ) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      for (const [name, text] of Object.entries(files)) {
        const file = path.join(directory, name);
        yield* fs.writeFileString(file, text);
        // The owner's umask can be stricter.
        yield* fs.chmod(file, 0o644);
      }
    }).pipe(
      Effect.mapError(
        (cause) => new ContainerError({ operation, detail: cause.message, cause }),
      ),
    );

  /** The workspace's own container and its Docker helper. */
  const both = Effect.fn("WorkspaceContainers.both")(function* (id: string) {
    const output = yield* call("list containers", [
      "ps",
      "-a",
      "--filter",
      `label=roamspace=${id}`,
      "--format",
      "{{.Names}}\t{{.State}}",
    ]);
    const found = output.split("\n").flatMap((line) => {
      const [name, state] = line.trim().split("\t");
      return state === undefined ? [] : [{ helper: name === helperName(id), state }];
    });
    const of = (helper: boolean) =>
      parseContainerStatus(found.filter((one) => one.helper === helper).map(({ state }) => state));
    const [workspace, helper] = [of(false), of(true)];
    if (workspace === undefined || helper === undefined)
      return yield* new ContainerError({
        operation: "list containers",
        detail: `more than one container belongs to workspace ${id}`,
      });
    return { workspace, helper };
  });
  const status = (id: string) => Effect.map(both(id), ({ workspace }) => workspace);

  // A frozen workspace always has a frozen helper or none, so its containers cannot write either.
  // Unfreezing goes the other way, so a workspace that runs never has a frozen one.
  const pause = Effect.fn("WorkspaceContainers.pause")(function* (id: string) {
    const { helper } = yield* both(id);
    yield* call("pause the workspace", ["pause", containerName(id)]);
    if (helper === "running")
      yield* call("pause the workspace's Docker", ["pause", helperName(id)]).pipe(
        Effect.tapError(() => Effect.ignore(unpause(id))),
      );
  });
  const unpause = Effect.fn("WorkspaceContainers.unpause")(function* (id: string) {
    const { helper } = yield* both(id);
    if (helper === "paused")
      yield* call("unpause the workspace's Docker", ["unpause", helperName(id)]);
    yield* call("unpause the workspace", ["unpause", containerName(id)]);
  });

  /** Returns only after the engine confirms that `which` is gone. */
  const removeOne = Effect.fn("WorkspaceContainers.removeOne")(function* (
    id: string,
    which: "workspace" | "helper",
  ) {
    const name = which === "workspace" ? containerName(id) : helperName(id);
    const current = Effect.map(both(id), (found) => found[which]);
    const before = yield* current;
    if (before === "absent") return;
    if (before === "paused") yield* call("unpause a container", ["unpause", name]);
    if (before !== "stopped") yield* call("stop the workspace", ["stop", "-t", "30", name]);
    // Podman can report a dead container as stopping, and a removal can commit before it fails.
    const removed = yield* Effect.result(call("remove the container", ["rm", "-f", name]));
    if ((yield* current) === "absent") return;
    if (removed._tag === "Failure") return yield* removed.failure;
    return yield* new ContainerError({
      operation: "remove the container",
      detail: "it is still listed",
    });
  });
  // A workspace that cannot do this, such as when its disk is full, must still be able to stop, save and move.
  const keepChanges = (id: string) =>
    execute(id, [], ["sh", "-c", KEEP]).pipe(
      Effect.asVoid,
      Effect.catch((error) =>
        Effect.logWarning(`The last changes to the system of this workspace are not kept. ${error.detail}`, { id }),
      ),
    );
  const stop = Effect.fn("WorkspaceContainers.stop")(function* (id: string) {
    const { workspace, helper } = yield* both(id);
    // The agents first, so that none asks something while the helper stops. That can take half a minute.
    if (helper !== "absent" && workspace === "running")
      yield* Effect.ignore(call("stop the workspace", ["stop", "-t", "30", containerName(id)]));
    // It uses the workspace's network, so it is removed first.
    if (helper !== "absent") yield* removeOne(id, "helper");
    if (workspace !== "absent") yield* removeOne(id, "workspace");
  });

  const keepUser = podman ? ["--userns=keep-id"] : [];
  const asRoot = (operation: string, args: ReadonlyArray<string>, script: string) =>
    Effect.asVoid(
      call(
        operation,
        ["run", "--rm", "--pull=never", ...keepUser, "--user=0:0", "--network=none",
          "--security-opt=label=disable", ...args, HELPER_IMAGE, "sh", "-c", script],
        "30 minutes",
      ),
    );

  /**
   * How the helper runs. Its Docker makes its own namespaces, which the engine's default filters
   * forbid, so it has the one of `rights`. The two capabilities are for mapping users. It is not privileged, and sees nothing of
   * this machine but the workspace's folder.
   */
  const helperFlags = Effect.gen(function* () {
    const [uid, gid] = options.user.split(":").map(Number) as [number, number];
    // Under rootless Podman only 65,536 IDs exist. Docker has them all, so these are nobody's.
    const others = (own: number) =>
      podman
        ? `docker:1:${own - 1}\ndocker:${own + 1}:${65_535 - own}\n`
        : "docker:100000:65536\n";
    const files = {
      passwd: `root:x:0:0::/root:/bin/sh\ndocker:x:${uid}:${gid}::/tmp:/bin/sh\n`,
      group: `root:x:0:\ndocker:x:${gid}:\n`,
      subuid: others(uid),
      subgid: others(gid),
    };
    yield* writeFiles("prepare Docker", options.helperDir, files);
    yield* rights;
    return [
      "--pull=never",
      ...keepUser,
      `--user=${options.user}`,
      "--cap-drop=ALL",
      "--cap-add=SETUID",
      "--cap-add=SETGID",
      `--security-opt=seccomp=${path.join(options.buildDir, "seccomp.json")}`,
      "--security-opt=apparmor=unconfined",
      "--security-opt=label=disable",
      `--security-opt=${podman ? "unmask=ALL" : "systempaths=unconfined"}`,
      "--device=/dev/net/tun",
      "--env=HOME=/tmp",
      "--env=XDG_RUNTIME_DIR=/tmp/run",
      "--tmpfs=/tmp:rw,exec,mode=1777",
      ...Object.keys(files).flatMap((name) => [
        "-v",
        `${path.join(options.helperDir, name)}:/etc/${name}:ro`,
      ]),
    ];
  });

  const attachDocker = Effect.fn("WorkspaceContainers.attachDocker")(function* (
    spec: ContainerSpec,
  ) {
    const { helper } = yield* both(spec.id);
    if (helper === "running") return;
    yield* removeOne(spec.id, "helper");
    const socket = path.join(spec.directory, ...DOCKER_SOCKET);
    if (staysInside(spec.directory, socket)) yield* Effect.ignore(fs.remove(socket, { force: true }));
    const name = helperName(spec.id);
    const flags = yield* helperFlags;
    // Not in the workspace's folder: it holds files of other users, which no save could read.
    yield* call("prepare Docker", ["volume", "create", name]);
    yield* asRoot("prepare Docker", ["-v", `${name}:/images`], `chown ${options.user} /images`);
    yield* call("start Docker", [
      "run",
      "-d",
      "--name",
      name,
      "--label",
      `roamspace=${spec.id}`,
      "--restart=no",
      "--network",
      `container:${containerName(spec.id)}`,
      ...flags,
      "-v",
      `${name}:/images`,
      // The same path as in the workspace, so a project can mount its own folders.
      "-v",
      `${spec.directory}:/state`,
      HELPER_IMAGE,
      "sh",
      "-c",
      DOCKERD,
    ]);
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (yield* fs.exists(socket).pipe(Effect.orElseSucceed(() => false))) return;
      if (attempt % 8 === 7 && (yield* both(spec.id)).helper !== "running") break;
      yield* Effect.sleep("250 millis");
    }
    return yield* new ContainerError({
      operation: "start Docker",
      detail: `it did not get ready. See the log of container ${name}`,
    });
  });

  const forgetDocker = (id: string) =>
    Effect.asVoid(call("remove Docker's files", ["volume", "rm", "-f", helperName(id)]));

  const erase = (directory: string) =>
    Effect.suspend(() => prepareHelper).pipe(Effect.andThen(asRoot("remove files", ["-v", `${directory}:/erase`], "find /erase -mindepth 1 -delete")),
      Effect.andThen(
        Effect.mapError(
          fs.remove(directory, { recursive: true, force: true }),
          (cause) => new ContainerError({ operation: "remove files", detail: cause.message, cause }),
        ),
      ),
    );

  /**
   * Agents are root in their container, and may do there what they want. These rights are only for the container itself:
   * - With rootless Podman, its root is nobody on this machine.
   * - With Docker, it is root in what it sees, which is nothing of this machine but the workspace's folder.
   * Never SYS_ADMIN, which --privileged and --cap-add=ALL include. With it, an agent makes `asks.out` writable, puts a
   * link there, and the service then writes to any file of this machine's user. And never run anything from the image
   * with more rights than these: an agent can have changed it.
   */
  const rights = Effect.gen(function* () {
    const file = path.join(options.buildDir, "seccomp.json");
    // Under another name first, because another container can be starting with it.
    const next = `seccomp-${NodeCrypto.randomUUID()}.json`;
    yield* writeFiles("prepare a container", options.buildDir, { [next]: JSON.stringify(SYSTEM_CALLS) });
    yield* fs.rename(path.join(options.buildDir, next), file).pipe(
      Effect.mapError((cause) => new ContainerError({ operation: "prepare a container", detail: cause.message, cause })),
    );
    return [
      ...(podman && !options.user.startsWith("0:")
        ? ["--cap-add=NET_ADMIN", "--cap-add=NET_RAW", "--cap-add=SYS_PTRACE"]
        : // All containers share a network there. With NET_RAW, one can pretend to be another.
          ["--cap-add=SYS_PTRACE", "--cap-drop=MKNOD", "--cap-drop=NET_RAW"]),
      `--security-opt=seccomp=${file}`,
      // Podman stops at 2,048, which several agents with browsers can reach.
      "--pids-limit=16384",
    ];
  });

  /** Lets the workspace divide its own control group, for screens. Docker can do that since version 28. */
  const ownGroups = podman
    ? Effect.succeed(["--cgroupns=private", "--security-opt=unmask=ALL"])
    : Effect.map(call("tell its version", ["version", "-f", "{{.Server.Version}}"]), (version) =>
        Number.parseInt(version, 10) >= 28 ? ["--cgroupns=private", "--security-opt=writable-cgroups=true"] : [],
      );
  /**
   * Looked up for each start, because a workspace moves between machines. Only what computes and draws: the device that
   * controls the monitors of this machine (`card0`) stays out.
   */
  const devices = Effect.gen(function* () {
    const root = options.root ?? "/";
    const list = (directory: string) =>
      Effect.orElseSucceed(fs.readDirectory(path.join(root, directory)), (): Array<string> => []);
    const flags: Array<string> = [];
    const found = new Set<string>();
    const problems: Array<string> = [];
    const groups = new Set<number>();
    const wanted = [
      { device: "/dev/kvm", name: "KVM", group: "kvm" },
      ...(yield* list("dev/dri"))
        .filter((name) => /^renderD\d+$/u.test(name))
        .sort()
        .map((name) => ({ device: `/dev/dri/${name}`, name: "GPU", group: "render" })),
    ];
    for (const { device, name, group } of wanted) {
      const info = yield* Effect.orElseSucceed(fs.stat(path.join(root, device)), () => undefined);
      if (info === undefined) continue;
      const isOpen = (info.mode & 0o006) === 0o006;
      // Rootless Podman can only hand on the groups that this user has. Docker can add any.
      if (podman && !isOpen) {
        const mine = yield* Effect.result(fs.access(path.join(root, device), { readable: true, writable: true }));
        if (mine._tag === "Failure") {
          problems.push(
            `This user may not use ${device}. Run \`sudo usermod -aG ${group} "$USER"\`, restart this machine, and then the workspace.`,
          );
          continue;
        }
      }
      if (!isOpen) groups.add(Option.getOrElse(info.gid, () => 0));
      flags.push(`--device=${device}`);
      found.add(name);
    }
    if (groups.size > 0)
      flags.push(...(podman ? ["--group-add=keep-groups"] : [...groups].map((group) => `--group-add=${group}`)));
    // Programs also need the files of NVIDIA's driver, in exactly its version. Its own tool describes them for engines.
    if ((yield* list("dev")).includes("nvidiactl")) {
      let isDescribed = false;
      for (const directory of ["etc/cdi", "var/run/cdi"])
        for (const name of yield* list(directory))
          isDescribed ||= (yield* Effect.orElseSucceed(
            fs.readFileString(path.join(root, directory, name)),
            () => "",
          )).includes("nvidia.com/gpu");
      if (isDescribed) {
        flags.push("--device=nvidia.com/gpu=all");
        found.add("NVIDIA");
      } else
        problems.push(
          "For its NVIDIA GPU, install NVIDIA's container toolkit, run `sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml`, and restart the workspace.",
        );
    }
    return { flags, found: [...found], problems };
  });

  const launch = Effect.fn("WorkspaceContainers.launch")(function* (spec: ContainerSpec) {
    yield* stop(spec.id);
    const groups = [...(yield* rights), ...(yield* ownGroups)];
    const extra = spec.devices === true ? yield* devices : undefined;
    // Written again once this start is ready. A crash or a restore leaves an older one.
    const runtime = path.join(spec.directory, ...T3.RUNTIME);
    if (!staysInside(spec.directory, runtime))
      return yield* new ContainerError({
        operation: "start the workspace",
        detail: `a link in ${spec.directory} leads out of the workspace, where T3 Code keeps its data`,
      });
    yield* fs
      .remove(runtime, { force: true })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ContainerError({ operation: "start the workspace", detail: cause.message, cause }),
        ),
      );
    yield* options.asks.prepare(spec.name);
    yield* options.asks.tell(spec.name, "version", packageJson.version);
    const asks = options.asks.folders(spec.name);
    // Created first: that can take a while, and a created container does not run.
    const run = Effect.fnUntraced(function* (given: ReadonlyArray<string>) {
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
          ...groups,
          ...given,
          // /tmp is on the disk, because agents put large files there. Browsers and databases need more than the usual 64 MB.
          "--shm-size=1g",
          "--env-file",
          options.loginFile,
          ...(spec.timeZone === undefined ? [] : ["-e", `TZ=${spec.timeZone}`]),
          // It sees that it runs in a container, and would look for its own at another address.
          ...(spec.docker ? ["-e", "TESTCONTAINERS_HOST_OVERRIDE=localhost"] : []),
          "-v",
          `${spec.directory}:/state`,
          // `away` asks the service here. It can only read the answers.
          "-v",
          `${asks.in}:${ASKS}/in`,
          "-v",
          `${asks.out}:${ASKS}/out:ro`,
          localImage(spec.image).tag,
        ],
        "2 minutes",
      );
      yield* call("start the workspace", ["start", containerName(spec.id)]);
    });
    yield* extra === undefined || extra.flags.length === 0
      ? run([])
      : run(extra.flags).pipe(
          // Such as when NVIDIA's description is of an older driver. The workspace is worth more than its GPU.
          Effect.catch((error) =>
            Effect.logWarning(`It starts without devices. ${error.detail}`, { name: spec.name }).pipe(
              Effect.andThen(removeOne(spec.id, "workspace")),
              Effect.andThen(run([])),
            ),
          ),
        );
    // First it puts the changes back, which can be large: at least 10 MB in a second.
    const kept = yield* Effect.orElseSucceed(
      Effect.map(fs.stat(path.join(spec.directory, "system.tar")), ({ size }) => Number(size)),
      () => 0,
    );
    for (let attempt = 0; attempt < 480 + kept / 2_500_000; attempt += 1) {
      if (yield* fs.exists(runtime).pipe(Effect.orElseSucceed(() => false))) {
        if (spec.docker)
          // The supervisor tries again and reports it. Work goes on without.
          yield* attachDocker(spec).pipe(
            Effect.catch((error) => Effect.logWarning(error.message, { name: spec.name })),
          );
        return;
      }
      if (attempt % 8 === 7 && (yield* status(spec.id)) !== "running")
        return yield* new ContainerError({
          operation: "start the workspace",
          detail: `it stopped during startup. See the log of container ${containerName(spec.id)}`,
        });
      yield* Effect.sleep("250 millis");
    }
    return yield* new ContainerError({
      operation: "start the workspace",
      detail: "T3 Code inside it was not ready in time",
    });
  });

  /** Podman copies an image for this user on first use. Not while a workspace waits to start. */
  const mapUsers = Effect.fn("WorkspaceContainers.mapUsers")(function* (tag: string) {
    if (!podman) return;
    const args = ["create", "--pull=never", "--userns=keep-id", "--user", options.user, tag];
    const id = (yield* call("prepare the image", args, "30 minutes")).split("\n").at(-1)!;
    yield* call("remove a container", ["rm", id]);
  });

  const isPresent = (tag: string) =>
    Effect.map(
      Effect.result(call("look for an image", ["image", "inspect", tag])),
      ({ _tag }) => _tag === "Success",
    );

  const builtImage = Effect.fn("WorkspaceContainers.built")(function* (image: string) {
    const { tag, build } = localImage(image);
    if (build === null) return null;
    return {
      tag,
      present: yield* isPresent(tag),
      save: [...options.engine, "save", tag],
      load: [...options.engine, "load"],
    };
  });
  const loaded = Effect.fn("WorkspaceContainers.loaded")(function* (tag: string) {
    if (!(yield* isPresent(tag)))
      return yield* new ContainerError({ operation: "read the image", detail: "it is not there" });
    yield* mapUsers(tag);
  });

  const prepareHelper = Effect.gen(function* () {
    if (yield* isPresent(HELPER_IMAGE)) return;
    yield* writeFiles("build the Docker helper", options.helperDir, HELPER_RECIPE);
    yield* call("build the Docker helper", ["build", "-t", HELPER_IMAGE, options.helperDir], "30 minutes");
    yield* mapUsers(HELPER_IMAGE);
  });

  /** Finds out before a workspace moves here whether this machine allows the helper. */
  const prepareDocker = Effect.gen(function* () {
    yield* prepareHelper;
    const flags = yield* helperFlags;
    yield* call("run containers in a workspace on this machine", [
      "run", "--rm", "--network=none", ...flags, HELPER_IMAGE, "sh", "-c", `mkdir -p /tmp/run && ${ROOTLESSKIT} true`,
    ]);
  });

  const prepare = Effect.fn("WorkspaceContainers.prepare")(function* (
    image: string,
    docker: boolean,
  ) {
    yield* prepareImage(image);
    if (docker) yield* prepareDocker;
  });

  const prepareImage = Effect.fn("WorkspaceContainers.prepareImage")(function* (image: string) {
    const { tag, build } = localImage(image);
    if (yield* isPresent(tag)) return;
    if (build === null) {
      yield* call(`get the image ${tag}`, ["pull", tag], "30 minutes");
      return yield* mapUsers(tag);
    }
    yield* Effect.logInfo("Building the workspace image. This takes a few minutes, once per version.");
    yield* writeFiles("build the image", options.buildDir, RECIPE);
    yield* call("build the image", ["build", ...build, "-t", tag, options.buildDir], "30 minutes");
    yield* mapUsers(tag);
  });

  const exec: WorkspaceContainers["Service"]["exec"] = (id, args, options) => execute(id, [], args, options);
  const execute = Effect.fn("WorkspaceContainers.exec")(
    function* (
      id: string,
      flags: ReadonlyArray<string>,
      args: ReadonlyArray<string>,
      { stdin, show = false }: {
        readonly stdin?: string;
        readonly show?: boolean;
      } = {},
    ) {
      const operation = "run a command in the workspace";
      const input = {
        command: command!,
        args: [
          ...prefix,
          "exec",
          ...(stdin === undefined ? [] : ["-i"]),
          ...flags,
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

  const enter: WorkspaceContainers["Service"]["enter"] = (id, args, terminal) =>
    runner
      .show({
        command: command!,
        args: [...prefix, "exec", terminal ? "-it" : "-i", containerName(id), ...args],
        timeout: Duration.infinity,
        stdin: { caller: true },
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ContainerError({
              operation: "run a command in the workspace",
              detail: "it did not finish",
              cause,
            }),
        ),
      );

  const lent = Effect.gen(function* () {
    const args = ["ps", "-a", "--filter", "label=roamspace-lent", "--format", "{{.Names}}\t{{.State}}"];
    return (yield* call("list containers", args)).split("\n").flatMap((line) => {
      const [name, state] = line.trim().split("\t");
      return name === undefined || state === undefined || !name.endsWith(LENT)
        ? []
        : [{ machine: name.slice(0, -LENT.length), running: parseContainerStatus([state]) === "running" }];
    });
  });
  const endLent = Effect.fn("WorkspaceContainers.endLent")(function* (machine: string) {
    const found = (yield* lent).find((one) => one.machine === machine);
    if (found === undefined) return;
    const name = `${machine}${LENT}`;
    // Such as that the disk was full. Afterwards nobody can tell.
    if (!found.running)
      yield* Effect.logInfo("A lent container ended", { machine, log: yield* logOf(name) });
    yield* call("delete a lent container", ["rm", "-f", "-v", name]);
  });
  const logOf = (name: string) =>
    runner
      .run({ command: command!, args: [...prefix, "logs", "--tail=5", name], timeout: "20 seconds" })
      .pipe(
        Effect.map(({ stdout, stderr }) => `${stdout}${stderr}`.trim().slice(-300)),
        Effect.orElseSucceed(() => ""),
      );
  const lend: WorkspaceContainers["Service"]["lend"] = Effect.fn("WorkspaceContainers.lend")(
    function* ({ machine, host, image, address, seconds, idleMinutes, publicKey, memoryBytes }) {
      const operation = "start a container to lend";
      const allowed = yield* rights;
      yield* endLent(machine);
      // Without this, it could reach the other containers here, also those for other workspaces. With Podman,
      // each is alone already.
      if (!podman && (yield* Effect.result(call(operation, ["network", "inspect", LENT_NETWORK])))._tag === "Failure") {
        const apart = "com.docker.network.bridge.enable_icc=false";
        // Two can be started at the same time.
        yield* Effect.ignore(call(operation, ["network", "create", "--opt", apart, LENT_NETWORK]));
      }
      const name = `${machine}${LENT}`;
      yield* call(operation, [
        "run",
        "-d",
        "--pull=never",
        "--name",
        name,
        // So that commands can tell where they are.
        "--hostname",
        host,
        "--label",
        "roamspace-lent=yes",
        "--restart=no",
        ...(podman ? ["--userns=keep-id"] : []),
        ...options.dns.map((server) => `--dns=${server}`),
        "--user",
        options.user,
        ...allowed,
        ...(podman ? [] : [`--network=${LENT_NETWORK}`]),
        // The owner's own work goes first, also when memory runs out.
        "--cpu-shares=128",
        "--oom-score-adj=500",
        `--memory=${memoryBytes}`,
        `--memory-swap=${memoryBytes}`,
        // What it writes to its log is on this machine's disk too.
        `--log-driver=${podman ? "k8s-file" : "json-file"}`,
        "--log-opt=max-size=10m",
        "--shm-size=1g",
        "-e",
        `LENT_TO=${publicKey}`,
        "-e",
        `LENT_SECONDS=${seconds}`,
        "-e",
        `LENT_IDLE_SECONDS=${Math.ceil(idleMinutes * 60)}`,
        "-p",
        `${address}::2222`,
        "--entrypoint",
        "/usr/bin/tini",
        localImage(image).tag,
        "--",
        "/usr/local/bin/start-lent",
      ]);
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const script = ": < /dev/tcp/127.0.0.1/2222 && cut -d' ' -f1,2 /state/ssh/host.pub";
        const answer = yield* Effect.result(call(operation, ["exec", name, "bash", "-c", script]));
        if (answer._tag === "Success") {
          const port = /:(\d+)$/mu.exec(yield* call(operation, ["port", name, "2222"]))?.[1];
          if (port !== undefined) return { port: Number(port), hostKey: answer.success };
        }
        if (!(yield* lent).some((one) => one.machine === machine && one.running)) break;
        yield* Effect.sleep("500 millis");
      }
      const log = yield* logOf(name);
      return yield* new ContainerError({ operation, detail: `it does not answer. ${log}` });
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

  return WorkspaceContainers.of({
    status,
    built: builtImage,
    loaded,
    prepare,
    launch,
    devices,
    attachDocker,
    forgetDocker,
    erase,
    keepChanges,
    pause,
    unpause,
    stop,
    exec,
    enter,
    lend,
    lent,
    endLent,
    extract,
  });
});

export const layer = (options: ContainerOptions) =>
  Layer.effect(WorkspaceContainers, make(options));
