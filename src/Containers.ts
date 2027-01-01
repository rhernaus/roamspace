import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../package.json" with { type: "json" };
import { ASKS, type Asks, RESTORED } from "./asks.ts";
import { ALL_PROGRAMS, FOR_AWAY, HELPER_IMAGE, HELPER_RECIPE, localImage, NEWEST, PROGRAMS, programsFor, RECIPE, SCRIPTS } from "./image.ts";
import * as ProcessRunner from "./ProcessRunner.ts";
import { stepOrLog } from "./steps.ts";
import * as T3 from "./t3.ts";
import { staysInside } from "./threads.ts";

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
  /** Its disk: `system` is `/` in the workspace, `state` is `/state`, and `volumes` has those of its Docker. */
  readonly directory: string;
  /** Its `/tmp`, which no save has. */
  readonly tmp: string;
  /** The folder of this machine for its large files, at `LOCAL`. No save has it either. */
  readonly local?: string | undefined;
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

/** Where a workspace has `local`. Not one of the folders in its disk, so a snapshot only has the empty place of it. */
export const LOCAL = "/state/local";
/** In the workspace's `/tmp`, which the helper has at another place. The image's DOCKER_HOST names it too. */
const DOCKER_SOCKET = "docker.sock";
const SHARED = "/shared";
// Ubuntu lets rootlesskit make user namespaces only at this path, and only when a shell starts it.
const ROOTLESSKIT = "exec rootlesskit --net=slirp4netns --mtu=65520 --disable-host-loopback --copy-up=/etc --copy-up=/run";
// In a file, because rootlesskit names the command that failed, and the log then ends with all of the script.
// Tests that start containers give Docker's socket to one of those, by its path in the workspace. So it is there too.
const HELPER = `mkdir -p /tmp/run && grep ^nameserver /etc/resolv.conf > /tmp/dns
ln -s ${SHARED}/${DOCKER_SOCKET} /tmp/${DOCKER_SOCKET}
printf %s "$1" > /tmp/start && ${ROOTLESSKIT} --port-driver=builtin sh /tmp/start`;
/** Where Docker looks for volumes, and where the helper has the ones on the disk of the workspace. */
const [IN_DOCKER, ON_DISK] = ["/images/volumes", "/volumes"];
/**
 * Before 0.20.0, volumes were beside the images, where no save had them. This takes them along to the disk, one by one, before
 * Docker starts. An old one only goes once the disk has its copy, so a stop at any moment loses nothing. If the disk has one with
 * that name already, such as from another machine, the old one stays where it is. Docker's own list has the labels, which Compose
 * looks at. It goes first, because nobody would miss it once the volumes are there.
 */
export const takeAlong = (from: string, to: string) => `at=${from} new=${to}
fail() { rm -rf $new/.next; echo "$1 from before 0.20.0 cannot be copied to the disk of the workspace. Is that full?"; exit 1; }
mkdir -p $at && cd $at && rm -rf $new/.next || exit 1
take() { cp -a "$1" $new/.next && sync -f $new/.next && mv -T $new/.next "$2"; }
[ ! -f metadata.db ] || [ -e $new/metadata.db ] || take metadata.db $new/metadata.db || fail "Docker's list of volumes"
for one in ./*; do
  copy=$new/\${one#./}
  [ -d "$one/_data" ] && [ ! -e "$copy" ] || continue
  take "$one" "$copy" && rm -rf "$one" || fail "The volume \${one#./}"
done`;
// Its own DNS relay only asks the first server, so the workspace's servers come before it.
const DOCKERD = `{ cat /tmp/dns; grep -v ^nameserver /etc/resolv.conf; echo nameserver 10.0.2.3; } > /tmp/resolv
cat /tmp/resolv > /etc/resolv.conf
${takeAlong(IN_DOCKER, ON_DISK)}
mount --bind ${ON_DISK} ${IN_DOCKER} || exit 1
exec dockerd --data-root=/images --exec-root=/tmp/run/docker --pidfile=/tmp/run/docker.pid \\
  --host=unix://${SHARED}/${DOCKER_SOCKET}`;
/** How long until this looks again at what a machine misses for Docker, and at most before one that stopped starts again. */
const LOOK_AGAIN_MS = 5 * 60_000;

/** `stopped` still occupies its name. An engine that cannot answer is an error, never `absent`. */
export type ContainerStatus = "absent" | "stopped" | "paused" | "running";
export type DockerState = "starting" | "ready";

export class WorkspaceContainers extends Context.Service<
  WorkspaceContainers,
  {
    readonly status: (id: string) => Effect.Effect<ContainerStatus, ContainerError>;
    /** Whether it has to restart for this version. */
    readonly isOutdated: (id: string) => Effect.Effect<boolean, ContainerError>;
    /**
     * For an image that is built here, not pulled: its name in the engine, whether this machine has
     * it, and the commands that write and read it as one file. Null for any other image.
     */
    readonly built: (image: string) => Effect.Effect<BuiltImage | null, ContainerError>;
    /** Call this after `load` has read an image. */
    readonly loaded: (tag: string) => Effect.Effect<void, ContainerError>;
    /** Makes an image available here, building or pulling it if it is missing, with the scripts for a container that is lent or rented. */
    readonly fetch: (image: string) => Effect.Effect<void, ContainerError>;
    /** Whether a workspace could start from this image here already. */
    readonly isPrepared: (image: string) => Effect.Effect<boolean, ContainerError>;
    /** That, and all else that a workspace needs for a start. */
    readonly prepare: (image: string) => Effect.Effect<void, ContainerError>;
    /** Gives running workspaces the scripts and docs of this version. */
    readonly refresh: Effect.Effect<void, ContainerError>;
    /** Gets what Docker in a workspace needs, or tells what this machine misses for it. */
    readonly prepareDocker: Effect.Effect<void, ContainerError>;
    /** Fails if this machine's engine cannot run a workspace. It may still lend. */
    readonly canRun: Effect.Effect<void, ContainerError>;
    /**
     * What to put before a command, so that it runs as the root of this user's containers. That one can read, keep and delete
     * the files of all users in them, and is nobody on this machine. Empty with Docker.
     */
    readonly asRoot: ReadonlyArray<string>;
    /** Copies the system of an image to a new folder `system` in `directory`. */
    readonly furnish: (image: string, name: string, directory: string) => Effect.Effect<void, ContainerError>;
    /** Copies the files of a workspace from before 0.18.0 to a new folder `state`. They share their room on the disk. */
    readonly adopt: (from: string, state: string) => Effect.Effect<void, ContainerError>;
    /** Returns once T3 inside serves requests. Docker comes after that, with `attachDocker`. */
    readonly launch: (spec: ContainerSpec) => Effect.Effect<void, ContainerError>;
    /**
     * Whether T3 Code in it can start again while all else goes on: the same one, or the one of `image` after `prepare`. Not in a
     * container of 0.27.0 or older, which ends with T3 Code, and not if that image has other variables.
     */
    readonly canRestartT3: (id: string, image?: string) => Effect.Effect<boolean, ContainerError>;
    /** Whether T3 Code in it comes from `image`. Not yet if something cut off the switch to it. */
    readonly hasT3Of: (spec: Pick<ContainerSpec, "id" | "name">, image: string) => Effect.Effect<boolean, ContainerError>;
    /** Restarts it, and returns once it serves requests. */
    readonly restartT3: (spec: Pick<ContainerSpec, "id" | "name" | "directory">, image?: string) => Effect.Effect<void, ContainerError>;
    /** What a workspace with `devices` gets on this machine. */
    readonly devices: Effect.Effect<Devices, ContainerError>;
    /** Starts the Docker helper of a running workspace, unless it runs. Never waits for it. Fails with why it stopped. */
    readonly attachDocker: (spec: Pick<ContainerSpec, "id" | "directory" | "tmp" | "local">) => Effect.Effect<DockerState, ContainerError>;
    /** Deletes the images and containers that a workspace's helper kept here. Its volumes are on the disk of the workspace. */
    readonly forgetDocker: (id: string) => Effect.Effect<void, ContainerError>;
    /**
     * Deletes the images that roamspace made for older versions, with its programs of those. What stays: the ones of `images`, what a
     * container uses, and the version before, so that its owner can go back to it. Gives the names of what it deleted.
     */
    readonly tidy: (images: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, ContainerError>;
    /** Deletes a folder, also with files that a container made as another user. */
    readonly erase: (directory: string) => Effect.Effect<void, ContainerError>;
    /** Gives a folder, with all that is in it, to this machine's own user. */
    readonly own: (directory: string) => Effect.Effect<void, ContainerError>;
    /** For one that an older version held still for a save, when it was stopped. */
    readonly unpause: (id: string) => Effect.Effect<void, ContainerError>;
    /** Returns only after the engine confirms the container is gone. */
    readonly stop: (id: string) => Effect.Effect<void, ContainerError>;
    readonly exec: (
      id: string,
      args: ReadonlyArray<string>,
      options?: { readonly stdin?: string; readonly show?: boolean },
    ) => Effect.Effect<string, ContainerError>;
    /** The jobs that a stop would cut short: see `jobsIn`. None if the workspace cannot tell, because then it has to be able to restart. */
    readonly jobs: (id: string) => Effect.Effect<ReadonlyArray<string>>;
    /** Runs a command, and gives each line that it prints, without what a terminal would act on. Gives its exit code. */
    readonly hear: (id: string, args: ReadonlyArray<string>, line: (text: string) => void) => Effect.Effect<number, ContainerError>;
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
  /** Where the programs of roamspace and T3 Code are, for each version. */
  readonly programsDir: string;
  readonly user: string;
  /** Where the devices and NVIDIA's description of its files are. Only tests have another one than `/`. */
  readonly root?: string;
}

const containerName = (id: string) => `roamspace-${id}`;
const helperName = (id: string) => `${containerName(id)}-docker`;
/** Of all that `launch` and `attachDocker` give the engine, so that nobody changes that without a look at `NEEDS`. test/tidy.test.ts says what goes here. */
export const OPTIONS = "96636174ed";
/**
 * What a container has to be made with for this version to work in it. Each has the number that it was made with as a label. One without
 * the label is of 0.27.0 or older. With another number, a workspace has to restart, and keeps its older scripts until then. So only raise it
 * for what a workspace that runs cannot do without: a new option of the container, or something that a script needs from a new image.
 * 1: `start-workspace` keeps T3 Code as its child, and the folder with all programs is there.
 */
export const NEEDS = 1;
const NEEDS_LABEL = "roamspace-needs";
/** In a workspace, its user has this number on each machine. So the numbers in a save mean the same everywhere. */
const INSIDE = "1000:1000";
const AS_INSIDE = "--userns=keep-id:uid=1000,gid=1000";
/**
 * What a container may ask of the kernel: all, for browsers with a sandbox of their own and programs that debug others.
 * But for some things, the kernel does not look at which container asks:
 * - Deleting a btrfs subvolume by its number, also one of another workspace. `protect` in Contents.ts does not stop root.
 * - Making one, which the snapshot for a save would leave out without a word.
 * - Keys, such as that of an encrypted disk. Docker's root shares them with the machine. ENOSYS, because then programs
 *   go on without.
 */
const SYSTEM_CALLS = {
  defaultAction: "SCMP_ACT_ALLOW",
  architectures: ["SCMP_ARCH_X86_64", "SCMP_ARCH_X86", "SCMP_ARCH_X32"],
  syscalls: [
    // BTRFS_IOC_SNAP_DESTROY_V2, and SUBVOL_CREATE and SNAP_CREATE, each also as V2. The kernel only looks at the lower half.
    ...[0x5000943f, 0x5000940e, 0x50009418, 0x50009401, 0x50009417].map((valueTwo) => ({
      names: ["ioctl"],
      action: "SCMP_ACT_ERRNO",
      errnoRet: 1,
      args: [{ index: 1, value: 0xffffffff, valueTwo, op: "SCMP_CMP_MASKED_EQ" }],
    })),
    { names: ["add_key", "keyctl", "request_key"], action: "SCMP_ACT_ERRNO", errnoRet: 38 },
  ],
};
/**
 * How often to look if something is ready, twice or four times a second: for five minutes, because a busy disk can make anything
 * slow. Each place stops at once if the container has ended.
 */
const UNTIL_READY = 1200;
/**
 * The group of systemd that all containers of roamspace on a machine are in. Machine.ts gives it a limit for its memory, so that
 * they cannot take all of it, however many there are. A program ends then, and not its container.
 */
export const SLICE = "roamspace.slice";
/** T3 Code gives this to its agents, and all that they start. When the memory is full, the system ends those first, and not T3 Code. */
const LIKE_AGENTS = "--oom-score-adj=300";
/** What the images are called that are made here. An owner can have others with `roamspace` in their name. */
const MADE_HERE = [/^localhost\/roamspace:.+-[0-9a-f]{10}$/u, /^localhost\/roamspace-docker:[0-9a-f]{10}$/u];
const LENT = "-lent";
const LENT_NETWORK = "roamspace-lent-apart";

/** Not through the one of roamspace: a workspace that was not restarted since an update still has an older one. */
const LIST_JOBS = "XDG_RUNTIME_DIR=/run/user/$(id -u) exec timeout 20 /usr/bin/systemctl --user show --type=service --state=running,start -p Id -p Transient -p Slice -p Restart '*'";
/**
 * The names of what someone started with `systemd-run`, and that ends by itself. A service with a unit of its own starts again with the
 * workspace, and one that always starts again never ends. The programs on an agent's screen are no work without that agent.
 */
export const jobsIn = (text: string): ReadonlyArray<string> =>
  text.split("\n\n").flatMap((unit) => {
    const of = (what: string) => new RegExp(`^${what}=(.*)$`, "mu").exec(unit)?.[1] ?? "";
    // An agent decides what is there, and its owner reads it in a terminal.
    const name = /^([\w:.@\\-]{1,200})\.service$/u.exec(of("Id"))?.[1];
    return name === undefined || of("Transient") !== "yes" || of("Restart") === "always" || of("Slice").startsWith("screen-") ? [] : [name];
  });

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
  const podman = options.engine.at(-1) === "podman";
  // Podman's events, and what a container prints, would else be in the journal, between the lines of the service. Not without any
  // events: `exec` can need them for an exit code.
  const engine = podman ? [...options.engine, "--events-backend=file"] : options.engine;
  const [command, ...prefix] = engine;
  const ownLog = [`--log-driver=${podman ? "k8s-file" : "json-file"}`, "--log-opt=max-size=10m"];

  const call = Effect.fn("WorkspaceContainers.call")(function* (
    operation: string,
    args: ReadonlyArray<string>,
    timeout: "2 minutes" | "30 minutes" = "2 minutes",
    hear?: (line: string) => void,
  ) {
    const result = yield* runner
      .run({ command: command!, args: [...prefix, ...args], timeout, ...(hear === undefined ? {} : { lines: (line: string) => (hear(line), true) }) })
      .pipe(
        Effect.mapError(
          (cause) => new ContainerError({ operation, detail: "it did not answer", cause }),
        ),
      );
    if (result.code !== 0)
      return yield* new ContainerError({ operation, detail: result.stderr.trim().slice(-400) });
    return result.stdout.trim();
  });

  /** Without systemd, Podman refuses a container that asks for a group of it. */
  const inSlice = Effect.suspend(() =>
    podman
      ? Effect.map(call("tell how it divides memory", ["info", "--format", "{{.Host.CgroupManager}}"]), (manager) => (manager === "systemd" ? [`--cgroup-parent=${SLICE}`] : []))
      : Effect.succeed([]),
  );

  /** For use in a container, where another user may read them. */
  const writeFiles = (
    operation: string,
    directory: string,
    files: Readonly<Record<string, string>>,
    modeOf: (name: string) => number = () => 0o644,
  ) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      for (const [name, text] of Object.entries(files)) {
        const file = path.join(directory, name);
        if (path.dirname(name) !== ".") {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.chmod(path.dirname(file), 0o755);
        }
        // A container that runs can have it as one of its own. So nobody ever sees half of it, and one that is right stays.
        if ((yield* Effect.orElseSucceed(fs.readFileString(file), () => undefined)) !== text) {
          const next = `${file}.${NodeCrypto.randomUUID()}`;
          yield* fs.writeFileString(next, text);
          yield* fs.chmod(next, modeOf(name));
          yield* fs.rename(next, file);
        }
        // The owner's umask can be stricter.
        yield* fs.chmod(file, modeOf(name));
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
  /** The number that it was made for, empty for one of 0.27.0 or older, and its folder with programs. */
  const madeWith = Effect.fn("WorkspaceContainers.madeWith")(function* (id: string) {
    // The first word is there because an answer that begins with nothing loses that.
    const format = `needs\t{{index .Config.Labels "${NEEDS_LABEL}"}}\t{{range .Mounts}}{{if eq .Destination "${PROGRAMS}"}}{{.Source}}{{end}}{{end}}`;
    const [, needs = "", programs = ""] = (yield* call("look at the workspace's container", ["inspect", "--format", format, containerName(id)])).split("\t");
    return { needs, programs };
  });
  const isOutdated = Effect.fn("WorkspaceContainers.isOutdated")(function* (id: string) {
    if (!["running", "paused"].includes(yield* status(id))) return false;
    const { needs, programs } = yield* madeWith(id);
    // On a full disk, `refresh` can have failed.
    return needs !== `${NEEDS}` || !(yield* hasNewest(programs));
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
    // With the unnamed volumes that the helper's image makes for each container. The one with its images has a name, and stays.
    const removed = yield* Effect.result(call("remove the container", ["rm", "-f", "-v", name]));
    if ((yield* current) === "absent") return;
    if (removed._tag === "Failure") return yield* removed.failure;
    return yield* new ContainerError({
      operation: "remove the container",
      detail: "it is still listed",
    });
  });
  const stop = Effect.fn("WorkspaceContainers.stop")(function* (id: string) {
    const { workspace, helper } = yield* both(id);
    // Their logs go with them.
    for (const [state, name] of [[workspace, containerName(id)], [helper, helperName(id)]] as const) {
      const log = state === "stopped" ? yield* logOf(name) : "";
      if (log !== "") yield* Effect.logInfo("A container had stopped", { container: name, log });
    }
    // The agents first, so that none asks something while the helper stops. That can take half a minute.
    if (helper !== "absent" && workspace === "running")
      yield* Effect.ignore(call("stop the workspace", ["stop", "-t", "30", containerName(id)]));
    // It uses the workspace's network, so it is removed first.
    if (helper !== "absent") yield* removeOne(id, "helper");
    if (workspace !== "absent") yield* removeOne(id, "workspace");
  });

  /**
   * How the helper runs. Its Docker makes its own namespaces, which the engine's default filters
   * forbid, so it has the one of `rights`. The two capabilities are for mapping users. It is not privileged, and sees nothing of
   * this machine but the workspace's folder. A user in Docker gets the same number in each workspace, on each machine, so the
   * volumes in a save fit everywhere.
   */
  const helperFlags = Effect.gen(function* () {
    // Its user has the same number as the workspace's. Under rootless Podman only 65,536 exist, and it may use all others.
    const others = "docker:1:999\ndocker:1001:64535\n";
    const files = {
      passwd: "root:x:0:0::/root:/bin/sh\ndocker:x:1000:1000::/tmp:/bin/sh\n",
      group: "root:x:0:\ndocker:x:1000:\n",
      subuid: others,
      subgid: others,
    };
    yield* writeFiles("prepare Docker", options.helperDir, files);
    yield* rights;
    return [
      "--pull=never",
      AS_INSIDE,
      `--user=${INSIDE}`,
      "--cap-drop=ALL",
      "--cap-add=SETUID",
      "--cap-add=SETGID",
      `--security-opt=seccomp=${path.join(options.buildDir, "seccomp.json")}`,
      "--security-opt=apparmor=unconfined",
      "--security-opt=label=disable",
      "--security-opt=unmask=ALL",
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

  /** The pauses before a Docker that stopped starts again. They get longer, because each try costs the machine a few seconds of work. */
  const pauses = new Map<string, { readonly count: number; readonly until?: number }>();
  const attachDocker: WorkspaceContainers["Service"]["attachDocker"] = Effect.fn("WorkspaceContainers.attachDocker")(function* ({ id, directory, tmp, local }) {
    const name = helperName(id);
    const socket = path.join(tmp, DOCKER_SOCKET);
    const failed = (detail: string) => new ContainerError({ operation: "start Docker in the workspace", detail });
    const { workspace, helper } = yield* both(id);
    // It is starting, or the supervisor starts it again.
    if (workspace !== "running") return "starting";
    if (helper === "running") {
      if (!(yield* Effect.orElseSucceed(fs.exists(socket), () => false))) return "starting";
      pauses.delete(id);
      return "ready";
    }
    if (helper === "stopped") {
      const now = yield* Clock.currentTimeMillis;
      const { count, until = now + Math.min(LOOK_AGAIN_MS, 10_000 * 2 ** count) } = pauses.get(id) ?? { count: 0 };
      if (now < until) {
        pauses.set(id, { count, until });
        return yield* failed(`it stopped. ${yield* logOf(name)}`);
      }
      pauses.set(id, { count: count + 1 });
    } else pauses.delete(id);
    yield* removeOne(id, "helper");
    yield* Effect.ignore(fs.remove(socket, { force: true }));
    const volumes = path.join(directory, "volumes");
    yield* fs.makeDirectory(volumes, { recursive: true }).pipe(Effect.mapError((cause) => failed(cause.message)));
    const flags = [...(yield* helperFlags), ...(yield* inSlice), LIKE_AGENTS];
    yield* call("start Docker", [
      "run",
      "-d",
      "--name",
      name,
      "--label",
      `roamspace=${id}`,
      "--restart=no",
      ...ownLog,
      "--network",
      `container:${containerName(id)}`,
      ...flags,
      // Not on the workspace's disk: images are large, and Docker can get them again. The engine makes it for the right user.
      "-v",
      `${name}:/images`,
      // Beside `/images`, not in it. There, an agent could put a link in place of the folder.
      "-v",
      `${volumes}:${ON_DISK}`,
      // The same path as in the workspace, so a project can mount its own folders.
      "-v",
      `${path.join(directory, "state")}:/state`,
      ...(local === undefined ? [] : ["-v", `${local}:${LOCAL}`]),
      "-v",
      `${tmp}:${SHARED}`,
      HELPER_IMAGE,
      "sh",
      "-c",
      HELPER,
      "sh",
      DOCKERD,
    ]);
    return "starting";
  });

  const forgetDocker = (id: string) =>
    Effect.asVoid(call("remove Docker's files", ["volume", "rm", "-f", helperName(id)]));

  const asRoot = podman ? [...options.engine, "unshare"] : [];
  const runAsRoot = Effect.fn("WorkspaceContainers.runAsRoot")(function* (operation: string, args: ReadonlyArray<string>) {
    const [first, ...rest] = [...asRoot, ...args];
    const { code, stderr } = yield* runner
      .run({ command: first!, args: rest, timeout: "30 minutes", group: true })
      .pipe(Effect.mapError((cause) => new ContainerError({ operation, detail: "it did not finish", cause })));
    if (code !== 0) return yield* new ContainerError({ operation, detail: stderr.trim().slice(-400) });
  });
  // Tools such as Go leave folders that nobody may change, not even their owner.
  const erase = (directory: string) =>
    runAsRoot("remove files", ["sh", "-c", 'chmod -R u+rwX "$1" 2> /dev/null; rm -rf "$1"', "sh", directory]);
  // There, this machine's user is root.
  const own = (directory: string) => runAsRoot("give files to you", ["chown", "-hR", podman ? "0:0" : options.user, directory]);
  const adopt = (from: string, state: string) =>
    runAsRoot("copy the workspace's files", [
      // With the old cache, which no save had: agents also did their work in there. The list tells as-root.sh that the system is a
      // new one, also if nobody had installed something.
      "sh", "-c", 'mkdir -m 700 "$2" && cd "$1" && find . -mindepth 1 -maxdepth 1 -exec cp -a --reflink=auto -t "$2" {} + && { if [ -f "$2/packages" ]; then mv -n "$2/packages" "$2/.packages-before-0.18.0"; else touch "$2/.packages-before-0.18.0"; fi; }', "sh", from, state,
    ]);

  const canRun = Effect.suspend(() =>
    podman && !options.user.startsWith("0:")
      ? Effect.void
      : Effect.fail(
          new ContainerError({
            operation: "run a workspace",
            detail: "since 0.18.0, workspaces need Podman, for a user who is not root. This machine can still lend. Does it have a workspace? Then run `roamspace release <workspace>`, install podman and crun, run `roamspace setup`, and start it again",
          }),
        ),
  );
  const furnish = Effect.fn("WorkspaceContainers.furnish")(function* (image: string, name: string, directory: string) {
    const system = path.join(directory, "system");
    yield* fs.makeDirectory(system).pipe(
      Effect.mapError((cause) => new ContainerError({ operation: "make a disk", detail: cause.message, cause })),
    );
    // A rented machine writes its own user in these two files, so there they are open. The names of a workspace stay as
    // someone writes them, so not the engine's file.
    const script = `cp -ax /. /mnt/ && chmod 644 /mnt/etc/passwd /mnt/etc/group && rm -rf /mnt${PROGRAMS}/* &&
      printf '127.0.0.1 localhost %s\n::1 localhost ip6-localhost ip6-loopback\n' "$1" > /mnt/etc/hosts`;
    yield* call(
      "make a disk",
      ["run", "--rm", "--pull=never", AS_INSIDE, "--user=0:0", "--network=none", "--security-opt=label=disable",
        "-v", `${system}:/mnt`, "--entrypoint", "/bin/sh", localImage(image).tag, "-c", script, "sh", name],
      "30 minutes",
    );
  });

  /** The programs of roamspace and T3 Code, and what the image sets for all programs. */
  const programsOf = (image: string) => path.join(options.programsDir, programsFor(localImage(image).tag, NEEDS));
  const hasNewest = (folder: string) => fs.readFileString(path.join(folder, "newest")).pipe(Effect.map((text) => text === NEWEST), Effect.orElseSucceed(() => false));
  /** The image can have older ones: it stays the same for as long as the system does. */
  const writeScripts = Effect.fn("WorkspaceContainers.writeScripts")(function* (directory: string) {
    const operation = "write the scripts of roamspace";
    yield* writeFiles(operation, directory, Object.fromEntries(Object.entries(SCRIPTS).map(([name, { text }]) => [name, text])), (name) => SCRIPTS[name]!.mode);
    const docs = path.join(directory, "docs");
    yield* fs.readDirectory(docs).pipe(
      Effect.flatMap(Effect.forEach((name) => (name.endsWith(".md") && SCRIPTS[`docs/${name}`] === undefined ? fs.remove(path.join(docs, name)) : Effect.void), { discard: true })),
      // Last, because this says that all are there.
      Effect.andThen(fs.writeFileString(path.join(directory, "newest"), NEWEST)),
      Effect.mapError((cause) => new ContainerError({ operation, detail: cause.message, cause })),
    );
  });
  const refresh = Effect.gen(function* () {
    for (const entry of yield* Effect.orElseSucceed(fs.readDirectory(options.programsDir), (): Array<string> => [])) {
      const folder = path.join(options.programsDir, entry);
      const tag = yield* Effect.orElseSucceed(fs.readFileString(path.join(folder, "image")), () => "");
      if (programsFor(tag, NEEDS) === entry && !(yield* hasNewest(folder))) yield* writeScripts(folder);
    }
  });
  const preparePrograms = Effect.fn("WorkspaceContainers.preparePrograms")(function* (image: string) {
    const operation = "prepare the programs of roamspace";
    const target = programsOf(image);
    const failed = Effect.mapError((cause: { readonly message: string }) => new ContainerError({ operation, detail: cause.message, cause }));
    if (yield* failed(fs.exists(target))) return yield* writeScripts(target);
    const { tag } = localImage(image);
    const env = yield* call(operation, ["image", "inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", tag]);
    yield* failed(fs.makeDirectory(options.programsDir, { recursive: true, mode: 0o700 }));
    // Two can do this at the same time, and one can be cut off.
    const next = `${target}.${NodeCrypto.randomUUID()}`;
    yield* extract(tag, PROGRAMS, next).pipe(
      Effect.andThen(writeScripts(next)),
      Effect.andThen(failed(fs.writeFileString(path.join(next, "env"), `${env}\n`))),
      // For `refresh`.
      Effect.andThen(failed(fs.writeFileString(path.join(next, "image"), tag))),
      Effect.andThen(Effect.catch(failed(fs.rename(next, target)), (error) => Effect.flatMap(failed(fs.exists(target)), (isThere) => (isThere ? Effect.void : Effect.fail(error))))),
      Effect.ensuring(Effect.ignore(fs.remove(next, { recursive: true, force: true }))),
    );
  });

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
    yield* writeFiles("prepare a container", options.buildDir, { "seccomp.json": JSON.stringify(SYSTEM_CALLS) });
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
    let needsGroups = false;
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
      // Rootless Podman can only hand on the groups that this user has.
      if (!isOpen) {
        const mine = yield* Effect.result(fs.access(path.join(root, device), { readable: true, writable: true }));
        if (mine._tag === "Failure") {
          problems.push(
            `This user may not use ${device}. Run \`sudo usermod -aG ${group} "$USER"\`, restart this machine, and then the workspace.`,
          );
          continue;
        }
      }
      needsGroups ||= !isOpen;
      flags.push(`--device=${device}`);
      found.add(name);
    }
    if (needsGroups) flags.push("--group-add=keep-groups");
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

  /** T3 Code writes it once it is ready. A crash, a restore or the one before leaves an older one, so this deletes it. */
  const forgetRuntime = Effect.fn("WorkspaceContainers.forgetRuntime")(function* (operation: string, directory: string) {
    const state = path.join(directory, "state");
    const runtime = path.join(state, ...T3.RUNTIME);
    if (!staysInside(state, runtime))
      return yield* new ContainerError({ operation, detail: `a link in ${state} leads out of the workspace, where T3 Code keeps its data` });
    yield* fs.remove(runtime, { force: true }).pipe(Effect.mapError((cause) => new ContainerError({ operation, detail: cause.message, cause })));
    return runtime;
  });
  const untilReady = Effect.fn("WorkspaceContainers.untilReady")(function* (operation: string, id: string, runtime: string) {
    for (let attempt = 0; attempt < UNTIL_READY; attempt += 1) {
      if (yield* fs.exists(runtime).pipe(Effect.orElseSucceed(() => false))) return;
      if (attempt % 8 === 7 && (yield* status(id)) !== "running") {
        const log = yield* logOf(containerName(id));
        yield* Effect.ignore(removeOne(id, "workspace"));
        return yield* new ContainerError({ operation, detail: `it stopped during startup. ${log.replaceAll("\n", " ")}` });
      }
      yield* Effect.sleep("250 millis");
    }
    return yield* new ContainerError({ operation, detail: "T3 Code inside it was not ready in time" });
  });

  const canRestartT3 = Effect.fn("WorkspaceContainers.canRestartT3")(function* (id: string, image?: string) {
    const { needs, programs } = yield* madeWith(id);
    if (needs === "" || image === undefined) return needs !== "";
    const env = (folder: string) => Effect.option(fs.readFileString(path.join(folder, "env")));
    const [now, next] = [yield* env(programs), yield* env(programsOf(image))];
    return now._tag === "Some" && next._tag === "Some" && now.value === next.value;
  });
  const hasT3Of = Effect.fn("WorkspaceContainers.hasT3Of")(function* ({ id, name }: Pick<ContainerSpec, "id" | "name">, image: string) {
    const told = yield* Effect.orElseSucceed(fs.readFileString(path.join(options.asks.folders(name).out, "t3")), () => "");
    return (told.trim() || path.basename((yield* madeWith(id)).programs)) === path.basename(programsOf(image));
  });
  const restartT3: WorkspaceContainers["Service"]["restartT3"] = Effect.fn("WorkspaceContainers.restartT3")(function* ({ id, name, directory }, image) {
    const operation = "restart T3 Code";
    const runtime = yield* forgetRuntime(operation, directory);
    if (image !== undefined) yield* options.asks.tell(name, "t3", path.basename(programsOf(image)));
    // See image/start.sh.
    yield* call(operation, ["kill", "--signal=HUP", containerName(id)]);
    yield* untilReady(operation, id, runtime);
  });

  const launch = Effect.fn("WorkspaceContainers.launch")(function* (spec: ContainerSpec) {
    yield* stop(spec.id);
    yield* canRun;
    // Podman makes files in `/dev`. If an agent left a link there, that would be in a folder of this machine.
    yield* runAsRoot("start the workspace: its /dev is not a folder", ["sh", "-c", '[ ! -L "$1" ] && [ -d "$1" ]', "sh", path.join(spec.directory, "system/dev")]);
    const programs = programsOf(spec.image);
    const groups = [...(yield* rights), ...(yield* inSlice)];
    const extra = spec.devices === true ? yield* devices : undefined;
    const state = path.join(spec.directory, "state");
    const runtime = yield* forgetRuntime("start the workspace", spec.directory);
    // All users in the workspace go through it. Nothing in it is secret.
    yield* fs.makeDirectory(options.programsDir, { recursive: true }).pipe(
      Effect.andThen(fs.chmod(options.programsDir, 0o755)),
      Effect.mapError((cause) => new ContainerError({ operation: "start the workspace", detail: cause.message, cause })),
    );
    yield* options.asks.prepare(spec.name);
    yield* options.asks.tell(spec.name, "version", packageJson.version);
    yield* options.asks.tell(spec.name, "docker", spec.docker ? "starting" : "off");
    yield* options.asks.tell(spec.name, "t3", "");
    const asks = options.asks.folders(spec.name);
    yield* erase(path.join(asks.out, RESTORED));
    // Created first: that can take a while, and a created container does not run.
    const run = Effect.fnUntraced(function* (given: ReadonlyArray<string>) {
      yield* call(
        "create the workspace's container",
        [
          "create",
          "--name",
          containerName(spec.id),
          "--hostname",
          spec.name,
          "--label",
          `roamspace=${spec.id}`,
          "--label",
          `${NEEDS_LABEL}=${NEEDS}`,
          // Only the workspace host may start it again, after checking who owns it.
          "--restart=no",
          ...ownLog,
          AS_INSIDE,
          `--user=${INSIDE}`,
          ...options.dns.map((server) => `--dns=${server}`),
          // What someone adds to /etc/hosts is in its disk, and stays.
          "--no-hosts",
          ...groups,
          // It divides its own control group, for screens.
          "--cgroupns=private",
          "--security-opt=unmask=ALL",
          ...given,
          // Browsers and databases need more than the usual 64 MB.
          "--shm-size=1g",
          "--tmpfs=/run:rw,exec,mode=755",
          // A disk has no settings of its own, as an image has.
          `--env-file=${path.join(programs, "env")}`,
          `--env-file=${options.loginFile}`,
          ...(spec.timeZone === undefined ? [] : ["-e", `TZ=${spec.timeZone}`]),
          // It sees that it runs in a container, and would look for its own at another address.
          ...(spec.docker ? ["-e", "TESTCONTAINERS_HOST_OVERRIDE=localhost"] : []),
          ...[
            `${state}:/state`,
            // On the disk of this machine, because agents put large files there.
            `${spec.tmp}:/tmp`,
            ...(spec.local === undefined ? [] : [`${spec.local}:${LOCAL}`]),
            `${programs}:${PROGRAMS}:ro`,
            `${options.programsDir}:${ALL_PROGRAMS}:ro`,
            // `away` asks the service here. It can only read the answers.
            `${asks.in}:${ASKS}/in`,
            `${asks.out}:${ASKS}/out:ro`,
          ].flatMap((mount) => ["-v", mount]),
          "--rootfs",
          path.join(spec.directory, "system"),
          `${PROGRAMS}/bin/tini`,
          "--",
          `${PROGRAMS}/bin/start-workspace`,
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
    yield* untilReady("start the workspace", spec.id, runtime);
  });

  /** Podman copies an image for this user on first use. Not while a workspace waits to start. */
  const mapUsers = Effect.fn("WorkspaceContainers.mapUsers")(function* (tag: string) {
    if (!podman) return;
    const args = ["create", "--pull=never", AS_INSIDE, "--user", INSIDE, tag];
    const id = (yield* call("prepare the image", args, "30 minutes")).split("\n").at(-1)!;
    yield* call("remove a container", ["rm", "-v", id]);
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
      save: [...engine, "save", tag],
      load: [...engine, "load"],
    };
  });
  const loaded = Effect.fn("WorkspaceContainers.loaded")(function* (tag: string) {
    if (!(yield* isPresent(tag)))
      return yield* new ContainerError({ operation: "read the image", detail: "it is not there" });
    yield* mapUsers(tag);
  });

  const prepareHelper = Effect.gen(function* () {
    if (yield* isPresent(HELPER_IMAGE)) return;
    yield* stepOrLog("Getting Docker for the workspaces on this machine. This takes a minute, once per version");
    yield* writeFiles("build the Docker helper", options.helperDir, HELPER_RECIPE);
    yield* call("build the Docker helper", ["build", "-t", HELPER_IMAGE, options.helperDir], "30 minutes");
    yield* mapUsers(HELPER_IMAGE);
  });

  const checkDocker = Effect.gen(function* () {
    const operation = "run Docker in a workspace on this machine";
    // With the runc that Docker brings along, Podman cannot start the helper in the network of a workspace.
    const runtime = yield* call("tell its runtime", ["info", "--format", "{{.Host.OCIRuntime.Name}}"]);
    if (runtime !== "crun")
      return yield* new ContainerError({
        operation,
        detail: `Podman uses ${runtime} here, and needs crun for that. Install it with \`sudo apt-get install crun\``,
      });
    yield* prepareHelper;
    const flags = yield* helperFlags;
    yield* call(operation, ["run", "--rm", "--network=none", ...flags, HELPER_IMAGE, "sh", "-c", `mkdir -p /tmp/run && ${ROOTLESSKIT} true`]).pipe(
      Effect.mapError((error) => new ContainerError({ operation, detail: `see "Docker in a workspace" in the guide for what it needs. ${error.detail}` })),
    );
  });
  // Once for all workspaces: the service asks every ten seconds, for each of them. Someone can have installed what was missing.
  const prepareDocker = yield* Effect.cachedWithTTL(checkDocker, (exit) => (exit._tag === "Success" ? Infinity : LOOK_AGAIN_MS));

  const isPrepared = (image: string) =>
    fs.exists(programsOf(image)).pipe(Effect.mapError((cause) => new ContainerError({ operation: "look for an image", detail: cause.message, cause })));
  const prepare = Effect.fn("WorkspaceContainers.prepare")(function* (image: string) {
    yield* prepareImage(image);
    yield* preparePrograms(image);
  });

  const scripts = path.join(options.programsDir, FOR_AWAY);
  const fetch = Effect.fn("WorkspaceContainers.fetch")(function* (image: string) {
    yield* prepareImage(image);
    yield* writeScripts(scripts);
  });

  const prepareImage = Effect.fn("WorkspaceContainers.prepareImage")(function* (image: string) {
    const { tag, build } = localImage(image);
    if (yield* isPresent(tag)) return;
    if (build === null) {
      yield* stepOrLog(`Getting the image ${tag}`);
      yield* call(`get the image ${tag}`, ["pull", tag], "30 minutes");
      return yield* mapUsers(tag);
    }
    const far = yield* stepOrLog("Building the workspace image. This takes minutes, once for each new image");
    yield* writeFiles("build the image", options.buildDir, RECIPE);
    yield* call("build the image", ["build", ...build, "-t", tag, options.buildDir], "30 minutes", (line) => {
      const [, now, all] = /^STEP (\d+)\/(\d+):/u.exec(line) ?? [];
      if (now !== undefined) far?.((Number(now) - 1) / Number(all));
    });
    yield* mapUsers(tag);
  });

  const tidy = Effect.fn("WorkspaceContainers.tidy")(function* (images: ReadonlyArray<string>) {
    // The newest first.
    const all = (yield* call("list images", ["images", "--format", "{{.Repository}}:{{.Tag}}"])).split("\n");
    const stays = new Set(images.map((image) => localImage(image).tag)).add(HELPER_IMAGE);
    const gone: Array<string> = [];
    for (const name of MADE_HERE) {
      const ours = all.filter((tag) => name.test(tag));
      // This version and the one before. A machine that only lends has no other way to tell what it needs.
      for (const tag of ours.slice(0, 2)) stays.add(tag);
      for (const tag of ours)
        // The engine refuses that for one that a lent container uses. A later look gets it.
        if (!stays.has(tag) && (yield* Effect.result(call("delete an old image", ["rmi", tag], "30 minutes")))._tag === "Success") gone.push(tag);
    }
    // A workspace that was not restarted since an update still has the programs of an older image, and T3 Code can come from another folder.
    const names = (yield* call("list containers", ["ps", "-a", "--filter", "label=roamspace", "--format", "{{.Names}}"])).split("\n").filter((name) => name !== "");
    const mounts = names.length === 0 ? "" : yield* call("look at its containers", ["inspect", "--format", "{{range .Mounts}}{{println .Destination .Source}}{{end}}", ...names]);
    const used = new Set([...stays].map((tag) => programsFor(tag, NEEDS)));
    for (const [, at, source = ""] of mounts.matchAll(/^(\S+) (.+)$/gmu))
      if (at === PROGRAMS) used.add(path.basename(source));
      else if (at === `${ASKS}/out`) used.add((yield* Effect.orElseSucceed(fs.readFileString(path.join(source, "t3")), () => "")).trim());
    for (const entry of yield* Effect.orElseSucceed(fs.readDirectory(options.programsDir), (): Array<string> => []))
      // Another name is of one that is being made.
      if (/^[0-9a-f]{16}$/u.test(entry) && !used.has(entry)) yield* erase(path.join(options.programsDir, entry));
    return gone;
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
      const result = yield* (show
        ? Effect.map(runner.show(input), (code) => ({ code, stdout: "", stderr: "" }))
        : runner.run(input)
      ).pipe(Effect.mapError((cause) => new ContainerError({ operation, detail: "it did not finish", cause })));
      if (result.code === 0) return result.stdout.trim();
      return yield* new ContainerError({ operation, detail: show ? "see above" : ProcessRunner.plain(result.stderr.trim().slice(-400)) });
    },
  );

  const jobs = (id: string) =>
    call("look for jobs", ["exec", containerName(id), "sh", "-c", LIST_JOBS]).pipe(
      Effect.map(jobsIn),
      Effect.orElseSucceed(() => []),
    );

  const hear: WorkspaceContainers["Service"]["hear"] = (id, args, line) =>
    runner.run({ command: command!, args: [...prefix, "exec", containerName(id), ...args], timeout: "10 minutes", lines: (text) => (line(ProcessRunner.plain(text)), false) }).pipe(
      Effect.map(({ code, stderr }) => {
        if (stderr.trim() !== "") line(ProcessRunner.plain(stderr.trim()));
        return code;
      }),
      Effect.mapError((cause) => new ContainerError({ operation: "run a command in the workspace", detail: "it did not finish", cause })),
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
        Effect.map(({ stdout, stderr }) => `${stdout}${stderr}`.split("\n").filter((line) => !line.includes("[rootlesskit:")).join("\n").trim().slice(-600)),
        Effect.map(ProcessRunner.plain),
        Effect.orElseSucceed(() => ""),
      );
  const lend: WorkspaceContainers["Service"]["lend"] = Effect.fn("WorkspaceContainers.lend")(
    function* ({ machine, host, image, address, seconds, idleMinutes, publicKey, memoryBytes }) {
      const operation = "start a container to lend";
      const allowed = [...(yield* rights), ...(yield* inSlice)];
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
        "create",
        "--pull=never",
        "--name",
        name,
        // So that commands can tell where they are.
        "--hostname",
        host,
        "--label",
        "roamspace-lent=yes",
        "--restart=no",
        // As a workspace, so that Podman makes only one copy of the image for its users.
        ...(podman ? [AS_INSIDE] : []),
        ...options.dns.map((server) => `--dns=${server}`),
        "--user",
        podman ? INSIDE : options.user,
        ...allowed,
        ...(podman ? [] : [`--network=${LENT_NETWORK}`]),
        // The owner's own work goes first, also when memory runs out.
        "--cpu-shares=128",
        "--oom-score-adj=500",
        `--memory=${memoryBytes}`,
        `--memory-swap=${memoryBytes}`,
        // What it writes to its log is on this machine's disk too.
        ...ownLog,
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
        `${PROGRAMS}/bin/start-lent`,
      ]);
      // Then both sides of `away` have the version of their own service. Not the whole folder of a workspace: it has 1.2 GB.
      yield* call(operation, ["cp", `${scripts}/.`, `${name}:${PROGRAMS}`]);
      yield* call(operation, ["start", name]);
      for (let attempt = 0; attempt < UNTIL_READY / 2; attempt += 1) {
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
    isOutdated,
    built: builtImage,
    loaded,
    fetch,
    isPrepared,
    prepare,
    refresh,
    prepareDocker,
    launch,
    canRestartT3,
    hasT3Of,
    restartT3,
    devices,
    attachDocker,
    forgetDocker,
    tidy,
    erase,
    own,
    canRun,
    asRoot,
    furnish,
    adopt,
    unpause,
    stop,
    exec,
    jobs,
    hear,
    enter,
    lend,
    lent,
    endLent,
    extract,
  });
});

export const layer = (options: ContainerOptions) =>
  Layer.effect(WorkspaceContainers, make(options));
